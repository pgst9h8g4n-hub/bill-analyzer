// 云同步状态 store：把 CloudConfig（端点 + 登录 token + personId）存 localStorage，
// 启动时由 restoreSyncOnBoot() 自动恢复 30s 前台循环。未配置/未登录 → 纯本地，sync.ts 全程 no-op。
// 两台手机各存各自的 baseUrl + 手机号密码登录结果，共用同一组账本（云端按 person 隔离）。

import { writable, get } from 'svelte/store';
import {
  initSyncApi,
  clearSyncApi,
  login as syncLogin,
  shareLedger as syncShareLedgerApi,
  getSyncApi,
  type CloudConfig,
  type SyncStatus
} from '$lib/sync/sync';

const LS_KEY = 'xiaoliuji_sync';

// 默认同步服务地址（用户可在设置页修改）
export const DEFAULT_SYNC_BASE_URL = 'https://sync.chdev.dpdns.org';

interface PersistedSyncState {
  baseUrl: string;      // 同步服务根地址（如 https://sync.example.com），空=未配置
  phone: string;        // 已登录手机号
  personId: string;     // 登录后拿到的云端 person id
  token: string;        // 登录 token（push/pull 的鉴权）
  loggedIn: boolean;
}

export interface SyncState extends PersistedSyncState {
  status: SyncStatus;   // 运行态（不持久化）：idle / syncing / ok / error
  lastSyncAt: string;   // 最近一次成功同步时间（ISO）
  lastError: string;    // 最近一次同步错误信息
}

const initialState: SyncState = {
  baseUrl: DEFAULT_SYNC_BASE_URL,
  phone: '',
  personId: '',
  token: '',
  loggedIn: false,
  status: 'idle',
  lastSyncAt: '',
  lastError: ''
};

export const syncState = writable<SyncState>(loadState());

function loadState(): SyncState {
  if (typeof localStorage === 'undefined') return { ...initialState };
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedSyncState>;
      return {
        ...initialState,
        baseUrl: parsed.baseUrl || DEFAULT_SYNC_BASE_URL,
        phone: parsed.phone ?? '',
        personId: parsed.personId ?? '',
        token: parsed.token ?? '',
        loggedIn: Boolean(parsed.loggedIn)
      };
    }
  } catch { /* 无则用初始 */ }
  return { ...initialState };
}

function persist(): void {
  if (typeof localStorage === 'undefined') return;
  const st = get(syncState);
  const toSave: PersistedSyncState = {
    baseUrl: st.baseUrl,
    phone: st.phone,
    personId: st.personId,
    token: st.token,
    loggedIn: st.loggedIn
  };
  localStorage.setItem(LS_KEY, JSON.stringify(toSave));
}

function buildRuntimeConfig(st: SyncState, ledgerIds: number[] = []): CloudConfig {
  return {
    loginUrl: `${st.baseUrl}/login`,
    pushUrl: `${st.baseUrl}/push`,
    pullUrl: `${st.baseUrl}/pull`,
    shareUrl: `${st.baseUrl}/share`,
    myPersonId: st.personId,
    token: st.token,
    sharedLedgerIds: ledgerIds,
    onStatusChange: (status, error) => {
      syncState.update((s) => ({
        ...s,
        status,
        lastSyncAt: status === 'ok' ? new Date().toISOString() : s.lastSyncAt,
        lastError: status === 'error' ? (error ?? '同步失败') : status === 'ok' ? '' : s.lastError
      }));
    }
  };
}

// 配置服务器地址（两台手机都填同一个同步服务 baseUrl）
export function setBaseUrl(url: string): void {
  syncState.update((s) => ({ ...s, baseUrl: url.trim().replace(/\/+$/, '') }));
  persist();
}

// 应用启动时调用（幂等）：若已登录云同步，自动初始化并拉起 30s 前台同步循环。
export function restoreSyncOnBoot(ledgerIds: number[] = []): boolean {
  const st = get(syncState);
  if (!st.loggedIn || !st.baseUrl || !st.token) return false;
  if (getSyncApi()?.configured) return true;
  const api = initSyncApi(buildRuntimeConfig(st, ledgerIds));
  api.beginLoop();
  return true;
}

// 手机号+密码登录：成功则存 token/personId 并 initSyncApi + 起前台循环。
export async function syncLoginAndStart(
  phone: string,
  password: string,
  ledgerIds: number[] = []
): Promise<{ ok: boolean; error?: string }> {
  const st = get(syncState);
  const cfg: CloudConfig = {
    loginUrl: `${st.baseUrl}/login`,
    pushUrl: `${st.baseUrl}/push`,
    pullUrl: `${st.baseUrl}/pull`
  };
  const r = await syncLogin(cfg, phone, password);
  if (!r.ok || !r.personId || !r.token) {
    return { ok: false, error: r.error ?? '登录失败' };
  }
  syncState.update((s) => ({
    ...s,
    phone,
    personId: r.personId!,
    token: r.token!,
    loggedIn: true,
    status: 'idle',
    lastError: ''
  }));
  persist();
  const nextState = get(syncState);
  const api = initSyncApi(buildRuntimeConfig(nextState, ledgerIds));
  api.beginLoop();
  // OCR 配置随账号同步：登录后与云端对账（失败静默，不阻塞登录）
  void import('$lib/ocr/cloud').then((m) => m.syncOCRConfigWithCloud()).catch(() => {});
  return { ok: true };
}

// 退出云同步（停循环、清登录态；本地数据保留）
export function syncLogout(): void {
  clearSyncApi();
  syncState.update((s) => ({
    ...s,
    token: '',
    personId: '',
    loggedIn: false,
    status: 'idle',
    lastSyncAt: '',
    lastError: ''
  }));
  persist();
}

// 把当前账本共享给另一台手机（按手机号绑定）
export async function syncShareLedger(
  ledgerId: number,
  targetPhone: string
): Promise<{ ok: boolean; error?: string }> {
  const st = get(syncState);
  if (!st.loggedIn || !st.baseUrl || !st.token) {
    return { ok: false, error: '请先登录云同步' };
  }
  const phone = targetPhone.trim();
  if (!phone) return { ok: false, error: '请输入对方手机号' };
  if (!ledgerId) return { ok: false, error: '未找到当前账本' };
  return syncShareLedgerApi(
    {
      shareUrl: `${st.baseUrl}/share`,
      token: st.token
    },
    ledgerId,
    phone
  );
}
