// 云同步统一入口（分人版 · 手机侧）。
// - 写操作：本地写入后由 afterLocalWrite() 触发异步上云（本地优先，立即生效）。
// - 上云：pushLocal() 把本地未同步的行推给云端端点，成功后按本地 id 回写 cloud_pk + cloud_updated_at。
// - 拉取：pullNow() 拉比本地新的云端行，本地优先合并（未配置 → no-op）。
// - 生命周期：beginLoop()/endLoop() 管理 30 秒前台循环 + 切后台暂停/回前台恢复。

import { db } from '$lib/db';
import { PullLoop, type SyncStatus } from './pull';
import type { CloudRow, RowType } from './types';
import { localToCloud } from './row';

export type { SyncStatus };

// 云函数/边缘服务端点配置（未配置时所有云操作 no-op，纯本地照常工作）
export interface CloudConfig {
  // 推/拉端点。推：POST { rows, personId, ledgerIds } → 云端 upsert；拉：GET ?since=&personId= → CloudRow[]
  pushUrl?: string;
  pullUrl?: string;
  // 登录端点：POST { phone, password } → { personId, token }（手机号+密码分人）
  loginUrl?: string;
  // 共享端点：POST { ledgerId, targetPhone } → { ok: true }
  shareUrl?: string;
  // 分人标识：我的云用户 id + 共享账本 id 列表（云端据此过滤）
  myPersonId?: string;
  sharedLedgerIds?: number[];
  // 鉴权（登录拿到的 token；端点用它做 x-token / Bearer 校验）
  token?: string;
  // 增量拉取：上次拉到的最大 updated_at，下次 ?since= 带上（仅内存，刷新页面重置为全量，本地优先合并兜底）
  lastPullTs?: string;
  // 同步状态回调（供 UI 展示同步指示灯）
  onStatusChange?: (status: SyncStatus, error?: string) => void;
}

type SyncableRowType = Exclude<RowType, 'user'>;

// 显式映射单数 RowType → Dexie 复数表，避免 (db as any)[type] 取到 undefined
const tableOf: Record<SyncableRowType, any> = {
  expense: db.expenses,
  budget: db.budgets,
  category: db.categories,
  member: db.members,
  ledger: db.ledgers
};

interface DirtyItem {
  localId: number;
  row: CloudRow;
}

// 手机号+密码登录：调 /login，回 { personId, token }。未配置 loginUrl → no-op。
export async function login(cfg: CloudConfig, phone: string, password: string): Promise<{ ok: boolean; personId?: string; token?: string; error?: string }> {
  if (!cfg.loginUrl) return { ok: false, error: '未配置登录端点' };
  try {
    const resp = await fetch(cfg.loginUrl, {
      method: 'POST',
      headers: buildHeaders(cfg),
      body: JSON.stringify({ phone, password })
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error ?? `登录失败 ${resp.status}` };
    return { ok: true, personId: data.personId, token: data.token };
  } catch {
    return { ok: false, error: '登录网络错误' };
  }
}

// 将指定账本共享给另一台手机（对方需先用该手机号登录过云同步）
export async function shareLedger(
  cfg: CloudConfig,
  ledgerId: number,
  targetPhone: string
): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.shareUrl) return { ok: false, error: '未配置共享端点' };
  if (!cfg.token) return { ok: false, error: '请先登录云同步' };
  try {
    const resp = await fetch(cfg.shareUrl, {
      method: 'POST',
      headers: buildHeaders(cfg),
      body: JSON.stringify({ ledgerId, targetPhone })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return { ok: false, error: (data as any).error ?? `共享失败 ${resp.status}` };
    return { ok: true };
  } catch {
    return { ok: false, error: '网络错误，请检查同步服务器地址' };
  }
}

// 全局单例：写账后入队/手动刷新都走它。重新初始化前先停止旧实例，防止定时器泄漏。
let _api: SyncApi | null = null;
export function initSyncApi(cfg: CloudConfig): SyncApi {
  _api?.endLoop();
  _api = createSyncApi(cfg);
  return _api;
}
export function clearSyncApi(): void {
  _api?.endLoop();
  _api = null;
}
export function getSyncApi(): SyncApi | null {
  return _api;
}
// 写本地后调用（页面记一笔/改/删后）：异步上云，失败静默（本地优先）。
export function afterLocalWrite(): void {
  void _api?.pushLocal();
}
// 手动刷新/进页面：拉一次。
export function manualPull(): Promise<void> {
  return _api?.pullNow() ?? Promise.resolve();
}

export const cloudConfigured = (c: CloudConfig): boolean =>
  !!(c.pushUrl && c.pullUrl);

// 收集本地脏行（cloud_updated_at 为空 = 从未上云或本地改过待推）
async function collectDirty(type: SyncableRowType): Promise<DirtyItem[]> {
  const table = tableOf[type];
  if (!table) return [];
  const rows = await table.toArray();
  const out: DirtyItem[] = [];
  const now = new Date().toISOString();
  for (const r of rows) {
    if ((r as any).cloud_updated_at) continue;
    const localId = (r as any).id as number | undefined;
    if (localId == null) continue;
    out.push({
      localId,
      row: localToCloud(type, r as any, now)
    });
  }
  return out;
}

export interface SyncApi {
  // 写本地后调用（页面记一笔后）：标脏。不上云。
  markLocalWritten(): void;
  // 推本地脏行到云。未配置/失败 → 静默（本地不受影响，下次再推）。
  pushLocal(): Promise<number>;
  // 拉云端新行并本地优先合并。未配置 → 返回空。
  pullNow(): Promise<void>;
  // 起/停前台 30s 循环。
  beginLoop(): void;
  endLoop(): void;
  configured: boolean;
}

export function createSyncApi(cfg: CloudConfig): SyncApi {
  const loop = new PullLoop({
    fetcher: async (): Promise<CloudRow[]> => {
      if (!cfg.pullUrl) return [];
      const since = cfg.lastPullTs ?? '';
      const qs = new URLSearchParams({ since });
      if (cfg.myPersonId) qs.set('personId', cfg.myPersonId);
      const resp = await fetch(`${cfg.pullUrl}?${qs.toString()}`, {
        headers: buildHeaders(cfg)
      });
      if (!resp.ok) throw new Error(`pull ${resp.status}`);
      const data = await resp.json();
      const rows = (data.rows ?? []) as CloudRow[];
      // 记增量时间戳，下次 ?since= 用（本地优先合并仍靠 merge.ts 的 cloud_updated_at）
      for (const r of rows) if (r.updated_at > since) (cfg as any).lastPullTs = r.updated_at;
      return rows;
    },
    intervalMs: 30_000,
    onStatusChange: cfg.onStatusChange
  });

  async function push(): Promise<number> {
    if (!cfg.pushUrl) return 0;
    const types: SyncableRowType[] = ['expense', 'budget', 'category', 'member', 'ledger'];
    let n = 0;
    let hadDirty = false;
    for (const t of types) {
      try {
        const dirty = await collectDirty(t);
        if (!dirty.length) continue;
        if (!hadDirty) {
          hadDirty = true;
          cfg.onStatusChange?.('syncing');
        }
        const resp = await fetch(cfg.pushUrl, {
          method: 'POST',
          headers: buildHeaders(cfg),
          body: JSON.stringify({
            rows: dirty.map((d) => d.row),
            personId: cfg.myPersonId,
            ledgerIds: cfg.sharedLedgerIds ?? []
          })
        });
        if (!resp.ok) {
          cfg.onStatusChange?.('error', `push ${resp.status}`);
          break; // 断网/未就绪：停在这批，本地保留，下次再推
        }
        n += dirty.length;
        // 推成功后按本地主键 id 同时回写 cloud_pk + cloud_updated_at，避免下次重复推送
        const table = tableOf[t];
        for (const item of dirty) {
          await table.update(item.localId, {
            cloud_pk: item.row.pk,
            cloud_updated_at: item.row.updated_at
          });
        }
      } catch (e) {
        cfg.onStatusChange?.('error', e instanceof Error ? e.message : '推送失败');
        break;
      }
    }
    if (hadDirty && n > 0) {
      cfg.onStatusChange?.('ok');
    }
    return n;
  }

  return {
    markLocalWritten() { /* 占位：本地改动由 db 层直接完成；脏标记靠 cloud_updated_at 为空体现 */ },
    pushLocal: () => push(),
    pullNow: () => loop.pullNow(),
    beginLoop: () => loop.start(),
    endLoop: () => loop.stop(),
    get configured() { return cloudConfigured(cfg); }
  };
}

function buildHeaders(cfg: CloudConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.token) {
    h.Authorization = `Bearer ${cfg.token}`;
    h['x-token'] = cfg.token;
  }
  return h;
}
