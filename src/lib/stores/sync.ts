// 云同步状态 store：把 CloudConfig（端点 + 登录 token + personId）存 localStorage，
// 登录后 initSyncApi 起 30s 前台循环。未配置/未登录 → 纯本地，sync.ts 全程 no-op。
// 两台手机各存各自的 baseUrl + 手机号密码登录结果，共用同一组账本（云端按 person 隔离）。

import { writable, get } from 'svelte/store';
import { initSyncApi, login as syncLogin, getSyncApi, type CloudConfig } from '$lib/sync/sync';

const LS_KEY = 'xiaoliuji_sync';

export interface SyncState {
  baseUrl: string;      // 转发服务根地址（如 http://1.2.3.4:8080），空=未配置
  phone: string;        // 已登录手机号
  personId: string;     // 登录后拿到的云端 person id
  token: string;        // 登录 token（push/pull 的 x-token 鉴权）
  loggedIn: boolean;
}

const initialState: SyncState = { baseUrl: '', phone: '', personId: '', token: '', loggedIn: false };

export const syncState = writable<SyncState>(loadState());

function loadState(): SyncState {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return { ...initialState, ...JSON.parse(raw) };
  } catch { /* 无则用初始 */ }
  return { ...initialState };
}
function persist() {
  localStorage.setItem(LS_KEY, JSON.stringify(get(syncState)));
}

// 配置服务器地址（两台手机都填同一个转发服务 baseUrl）
export function setBaseUrl(url: string): void {
  syncState.update((s) => ({ ...s, baseUrl: url.replace(/\/+$/, '') }));
  persist();
}

// 手机号+密码登录：成功则存 token/personId 并 initSyncApi + 起前台循环。
export async function syncLoginAndStart(phone: string, password: string): Promise<{ ok: boolean; error?: string }> {
  const st = get(syncState);
  const cfg: CloudConfig = {
    loginUrl: `${st.baseUrl}/login`,
    pushUrl: `${st.baseUrl}/push`,
    pullUrl: `${st.baseUrl}/pull`,
  };
  const r = await syncLogin(cfg, phone, password);
  if (!r.ok || !r.personId || !r.token) {
    return { ok: false, error: r.error ?? '登录失败' };
  }
  syncState.update((s) => ({
    ...s, phone, personId: r.personId!, token: r.token!, loggedIn: true
  }));
  persist();
  // 起同步循环（带 personId + token + 共享账本占空）
  const fullCfg: CloudConfig = { ...cfg, myPersonId: r.personId, token: r.token, sharedLedgerIds: [] };
  initSyncApi(fullCfg);
  initSyncApi(fullCfg).beginLoop();
  return { ok: true };
}

// 退出云同步（停循环、清登录态；本地数据保留）
export function syncLogout(): void {
  getSyncApi()?.endLoop();
  syncState.update((s) => ({ ...s, token: '', personId: '', loggedIn: false }));
  persist();
}
