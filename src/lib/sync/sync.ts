// 云同步统一入口（分人版 · 手机侧）。
// - 写操作：本地写入后由 afterLocalWrite() 触发异步上云（本地优先，立即生效）。
// - 上云：pushLocal() 把本地未同步的行推给云端端点，成功后按本地 id 回写 cloud_pk + cloud_updated_at。
// - 拉取：pullNow() 拉比本地新的云端行，本地优先合并（未配置 → no-op）。
// - 生命周期：beginLoop()/endLoop() 管理 30 秒前台循环 + 切后台暂停/回前台恢复。

import { db } from '$lib/db';
import { PullLoop, type SyncStatus } from './pull';
import type { CloudRow, RowType } from './types';
import { localToCloud } from './row';
import { isUuid, isUuidPk } from './types';

export type { SyncStatus };

// 云函数/边缘服务端点配置（未配置时所有云操作 no-op，纯本地照常工作）
export interface CloudConfig {
  // 推/拉端点。推：POST { rows, cloudLedgerIds } → 云端校验账本权限后 upsert；
  // 拉：GET ?since= → CloudRow[]（云端按登录身份的账本权限过滤）
  pushUrl?: string;
  pullUrl?: string;
  // 登录端点：POST { phone, password } → { personId, token }（手机号+密码分人）
  loginUrl?: string;
  // 共享端点：POST { ledgerCloudId, targetPhone } → { ok: true }
  shareUrl?: string;
  // 分人标识：我的云用户 id + 共享账本 id 列表（云端据此过滤）
  myPersonId?: string;
  sharedLedgerIds?: number[]; // 兼容旧调用，云端权限以 cloud_ledger_id 为准，不再据此授权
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
  localId?: number;
  tombstoneId?: number;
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

// 将指定账本共享给另一台手机（对方需先用该手机号登录过云同步）。
// 共享的是账本全局 UUID；账本还没上云（云端无权限记录）时先提示同步一次。
export async function shareLedger(
  cfg: CloudConfig,
  ledgerId: number,
  targetPhone: string
): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.shareUrl) return { ok: false, error: '未配置共享端点' };
  if (!cfg.token) return { ok: false, error: '请先登录云同步' };
  const ledger = await db.ledgers.get(ledgerId);
  if (!ledger?.cloud_ledger_id || !ledger.cloud_updated_at) {
    return { ok: false, error: '账本尚未同步到云端，请先点一次同步再共享' };
  }
  try {
    const resp = await fetch(cfg.shareUrl, {
      method: 'POST',
      headers: buildHeaders(cfg),
      body: JSON.stringify({ ledgerCloudId: ledger.cloud_ledger_id, targetPhone })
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

// 确保每个本地账本都有全局 UUID，返回 本地账本id → cloud_ledger_id 映射
async function ensureLedgerCloudIds(): Promise<Map<number, string>> {
  const ledgers = await db.ledgers.toArray();
  const map = new Map<number, string>();
  for (const ledger of ledgers) {
    let cloudId = ledger.cloud_ledger_id;
    if (!isUuid(cloudId)) {
      cloudId = crypto.randomUUID();
      await db.ledgers.update(ledger.id, { cloud_ledger_id: cloudId });
    }
    map.set(ledger.id, cloudId);
  }
  return map;
}

// 收集本地脏行（cloud_updated_at 为空 = 从未上云或本地改过待推）
async function collectDirty(
  type: SyncableRowType,
  ledgerCloudIds: Map<number, string>
): Promise<DirtyItem[]> {
  const table = tableOf[type];
  if (!table) return [];
  const rows = await table.toArray();
  const out: DirtyItem[] = [];
  const now = new Date().toISOString();
  for (const r of rows) {
    if ((r as any).cloud_updated_at) continue;
    const ledgerCloudId =
      type === 'ledger'
        ? ledgerCloudIds.get((r as any).id)
        : ledgerCloudIds.get((r as any).ledger_id);
    if (!ledgerCloudId) continue; // 所属账本已不存在的孤儿行不上云
    let categoryCloudPk: string | undefined;
    if ((type === 'expense' || type === 'budget') && (r as any).category_id) {
      const cat = await db.categories.get((r as any).category_id);
      if (isUuidPk(cat?.cloud_pk)) categoryCloudPk = cat!.cloud_pk;
    }
    const cloudRow = localToCloud(type, r as any, now, ledgerCloudId, categoryCloudPk);
    // 新生成的 cloud_pk 立刻回写本地，保证重试/跨设备引用的是同一个 UUID
    if ((r as any).cloud_pk !== cloudRow.pk) {
      if ((r as any).id != null) {
        await table.update((r as any).id, { cloud_pk: cloudRow.pk });
      } else {
        await table
          .where({ ledger_id: (r as any).ledger_id, user_id: (r as any).user_id })
          .modify({ cloud_pk: cloudRow.pk });
      }
    }
    out.push({ localId: (r as any).id as number | undefined, row: cloudRow });
  }
  return out;
}

// 收集待推送的删除墓碑
async function collectTombstones(): Promise<DirtyItem[]> {
  const stones = await db.tombstones.toArray();
  return stones.map((t) => ({
    tombstoneId: t.id,
    row: {
      pk: t.cloud_pk,
      type: t.type as RowType,
      biz_key: t.cloud_pk.split(':').slice(1).join(':'),
      ledger_cloud_id: t.ledger_cloud_id,
      body: t.body,
      updated_at: t.updated_at,
      deleted: true
    }
  }));
}

// 本地改行后清已同步时间戳，标脏待推（修改同步的关键一步）
export async function clearSyncTs(
  table: 'expenses' | 'budgets' | 'categories' | 'ledgers' | 'members',
  id: number
): Promise<void> {
  await (db as any)[table].where('id').equals(id).modify((row: Record<string, unknown>) => {
    delete row.cloud_updated_at;
  });
}

// 本地删行前写墓碑：只有已上云（有 UUID cloud_pk）的行才需要同步删除
export async function recordTombstone(
  type: SyncableRowType,
  row: { cloud_pk?: string; ledger_id?: number; id?: number } | undefined
): Promise<void> {
  if (!row || !isUuidPk(row.cloud_pk)) return;
  const ledgerLocalId = type === 'ledger' ? row.id : row.ledger_id;
  if (ledgerLocalId == null) return;
  const ledger = await db.ledgers.get(ledgerLocalId);
  const ledgerCloudId = ledger?.cloud_ledger_id;
  if (!isUuid(ledgerCloudId)) return;
  await db.tombstones.where('cloud_pk').equals(row.cloud_pk!).delete();
  await db.tombstones.add({
    cloud_pk: row.cloud_pk!,
    type,
    ledger_cloud_id: ledgerCloudId,
    body: JSON.stringify({ cloud_pk: row.cloud_pk, cloud_ledger_id: ledgerCloudId }),
    updated_at: new Date().toISOString()
  });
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
  let pushTimer: ReturnType<typeof setInterval> | null = null;
  const loop = new PullLoop({
    fetcher: async (): Promise<CloudRow[]> => {
      if (!cfg.pullUrl) return [];
      const since = cfg.lastPullTs ?? '';
      const qs = new URLSearchParams({ since });
      if (cfg.myPersonId) qs.set('personId', cfg.myPersonId);
      const resp = await fetch(`${cfg.pullUrl}?${qs.toString()}`, {
        headers: buildHeaders(cfg)
      });
      if (resp.status === 401) throw new Error('登录已过期，请重新登录');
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
    // 先账本（云端建账本认领权限）、分类，再成员/预算/消费，最后删除墓碑
    const types: SyncableRowType[] = ['ledger', 'category', 'member', 'budget', 'expense'];
    const ledgerCloudIds = await ensureLedgerCloudIds();
    let n = 0;
    let hadDirty = false;
    let hadRejected = false;

    const batches: Array<{ type: SyncableRowType | 'tombstone'; dirty: DirtyItem[] }> = [];
    for (const t of types) batches.push({ type: t, dirty: await collectDirty(t, ledgerCloudIds) });
    batches.push({ type: 'tombstone', dirty: await collectTombstones() });

    for (const { type: t, dirty } of batches) {
      if (!dirty.length) continue;
      if (!hadDirty) {
        hadDirty = true;
        cfg.onStatusChange?.('syncing');
      }
      try {
        const resp = await fetch(cfg.pushUrl, {
          method: 'POST',
          headers: buildHeaders(cfg),
          body: JSON.stringify({
            rows: dirty.map((d) => d.row),
            cloudLedgerIds: [...ledgerCloudIds.values()]
          })
        });
        if (!resp.ok) {
          cfg.onStatusChange?.('error', resp.status === 401 ? '登录已过期，请重新登录' : `push ${resp.status}`);
          return n; // 断网/未就绪：停在这批，本地保留，下次再推
        }
        const data = (await resp.json().catch(() => ({}))) as {
          acceptedPks?: string[];
          rejectedPks?: string[];
        };
        // 只回写云端接受的行；被拒（无权限/旧时间戳）的保持脏，下次再试并提示
        const accepted = data.acceptedPks ? new Set(data.acceptedPks) : null;
        if (data.rejectedPks?.length) hadRejected = true;
        for (const item of dirty) {
          if (accepted && !accepted.has(item.row.pk)) continue;
          n++;
          if (item.tombstoneId != null) {
            await db.tombstones.delete(item.tombstoneId);
          } else if (t !== 'tombstone') {
            const table = tableOf[t as SyncableRowType];
            if (item.localId != null) {
              await table.update(item.localId, {
                cloud_pk: item.row.pk,
                cloud_updated_at: item.row.updated_at
              });
            } else {
              // members 表复合主键无 id，按 cloud_pk 回写
              await table.where('cloud_pk').equals(item.row.pk).modify({
                cloud_updated_at: item.row.updated_at
              });
            }
          }
        }
      } catch (e) {
        cfg.onStatusChange?.('error', e instanceof Error ? e.message : '推送失败');
        return n;
      }
    }
    if (hadDirty) {
      if (hadRejected) cfg.onStatusChange?.('error', '部分数据无权同步或已被云端更新版本覆盖');
      else if (n > 0) cfg.onStatusChange?.('ok');
    }
    return n;
  }

  return {
    markLocalWritten() { /* 占位：本地改动由 db 层直接完成；脏标记靠 cloud_updated_at 为空体现 */ },
    pushLocal: () => push(),
    pullNow: async () => { await push(); await loop.pullNow(); },
    beginLoop: () => {
      // 登录/启动后先把本地已有数据推上云（此前只拉不推，旧账本永远上不了云）
      void push();
      loop.start();
      if (pushTimer) clearInterval(pushTimer);
      pushTimer = setInterval(() => { void push(); }, 30_000);
    },
    endLoop: () => { loop.stop(); if (pushTimer) { clearInterval(pushTimer); pushTimer = null; } },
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
