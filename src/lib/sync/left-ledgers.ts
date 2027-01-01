// 本地「已退出账本」黑名单：退出只在本机生效（不删云端数据、不影响对方），
// 但云同步 pull 会把账本行拉回来、merge 还会给本机补 member 记录，导致退出后又出现。
// 因此退出时把账本 cloud_ledger_id 记入 settings 黑名单，merge 时整账本跳过；
// 重新用邀请码加入时清除。按本机用户 id 分开存，同一设备多账号互不影响。

import { db } from '$lib/db';

function settingsKey(userId: number): string {
  return `left_ledger_cloud_ids:${userId}`;
}

// 当前登录的本机用户 id（merge 补成员时用的同一来源）；无 session 返回 0
export function currentSessionUserId(): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    const raw = localStorage.getItem('xiaoliuji_session');
    const userId = raw ? JSON.parse(raw).userId : 0;
    return typeof userId === 'number' ? userId : 0;
  } catch {
    return 0;
  }
}

export async function getLeftLedgerCloudIds(userId: number): Promise<Set<string>> {
  if (!userId) return new Set();
  try {
    const row = await db.settings.get(settingsKey(userId));
    if (!row?.value) return new Set();
    const parsed = JSON.parse(row.value);
    return new Set(Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

async function saveLeftLedgerCloudIds(userId: number, ids: Set<string>): Promise<void> {
  await db.settings.put({ key: settingsKey(userId), value: JSON.stringify([...ids]) });
}

export async function addLeftLedger(userId: number, cloudLedgerId: string | undefined): Promise<void> {
  if (!userId || !cloudLedgerId) return;
  const ids = await getLeftLedgerCloudIds(userId);
  if (ids.has(cloudLedgerId)) return;
  ids.add(cloudLedgerId);
  await saveLeftLedgerCloudIds(userId, ids);
}

export async function removeLeftLedger(userId: number, cloudLedgerId: string | undefined): Promise<void> {
  if (!userId || !cloudLedgerId) return;
  const ids = await getLeftLedgerCloudIds(userId);
  if (!ids.delete(cloudLedgerId)) return;
  await saveLeftLedgerCloudIds(userId, ids);
}
