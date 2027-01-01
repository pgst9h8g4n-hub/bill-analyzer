import { db, seedDefaultCategories } from '$lib/db';
import { afterLocalWrite, clearSyncTs, recordTombstone } from '$lib/sync/sync';
import { addLeftLedger, removeLeftLedger } from '$lib/sync/left-ledgers';
import type { Budget, Ledger, LedgerMember } from '$lib/db';

export async function createLedger(userId: number, name: string): Promise<Ledger> {
  const code = await generateUniqueCode();
  const cloudLedgerId = crypto.randomUUID();
  const id = await db.ledgers.add({
    name,
    created_by: userId,
    code,
    created_at: new Date().toISOString(),
    cloud_ledger_id: cloudLedgerId
  });
  // 创建者自动成为管理员
  await db.members.add({
    ledger_id: id,
    user_id: userId,
    role: 'admin',
    joined_at: new Date().toISOString()
  });
  // 新账本必有默认分类（否则手动录入无分类可选、保存静默失败）
  await seedDefaultCategories(id);
  return { id, name, created_by: userId, code, created_at: new Date().toISOString(), cloud_ledger_id: cloudLedgerId };
}

async function generateUniqueCode(): Promise<string> {
  const { generateInviteCode } = await import('$lib/db');
  for (let i = 0; i < 10; i++) {
    const code = generateInviteCode();
    const exists = await db.ledgers.where('code').equals(code).first();
    if (!exists) return code;
  }
  return generateInviteCode();
}

export async function joinLedger(userId: number, code: string): Promise<{ success: boolean; error?: string }> {
  const ledger = await db.ledgers.where('code').equals(code.toUpperCase()).first();
  if (!ledger) return { success: false, error: '邀请码无效' };
  const already = await db.members.where({ ledger_id: ledger.id, user_id: userId }).first();
  if (already) return { success: false, error: '你已在这个账本中' };
  await db.members.add({
    ledger_id: ledger.id,
    user_id: userId,
    role: 'member',
    joined_at: new Date().toISOString()
  });
  // 曾退出过该账本时清除黑名单，之后云同步才能正常拉取更新
  await removeLeftLedger(userId, ledger.cloud_ledger_id);
  return { success: true };
}

export async function getLedger(code: string): Promise<Ledger | undefined> {
  return db.ledgers.where('code').equals(code.toUpperCase()).first();
}

export async function getLedgerMembers(ledgerId: number): Promise<(LedgerMember & { user?: { id: number; username: string } })[]> {
  const members = await db.members.where('ledger_id').equals(ledgerId).toArray();
  const result = [];
  for (const m of members) {
    const user = await db.users.get(m.user_id);
    result.push({ ...m, user: user ? { id: user.id, username: user.username } : undefined });
  }
  return result;
}

export async function getUserLedgers(userId: number): Promise<Ledger[]> {
  const memberList = await db.members.where('user_id').equals(userId).toArray();
  const ledgers: Ledger[] = [];
  for (const m of memberList) {
    const ledger = await db.ledgers.get(m.ledger_id);
    if (ledger) ledgers.push(ledger);
  }
  return ledgers;
}

export async function getUserRole(userId: number, ledgerId: number): Promise<'admin' | 'member' | null> {
  const member = await db.members.where({ ledger_id: ledgerId, user_id: userId }).first();
  return member?.role ?? null;
}

// 真正的退出：只移除自己的成员关系，本地列表不再显示；
// 不删账本/账单数据、不写墓碑，不影响对方和云端。admin 退出自己的账本同样只退自己。
// 同时记入本地黑名单，防止云同步 pull 把账本拉回来（见 left-ledgers.ts）。
export async function leaveLedger(userId: number, ledgerId: number): Promise<void> {
  const ledger = await db.ledgers.get(ledgerId);
  await db.members.where({ ledger_id: ledgerId, user_id: userId }).delete();
  await addLeftLedger(userId, ledger?.cloud_ledger_id);
}

export async function deleteLedger(ledgerId: number, userId: number): Promise<void> {
  const member = await db.members.where({ ledger_id: ledgerId, user_id: userId }).first();
  if (!member || member.role !== 'admin') throw new Error('只有创建者可以删除账本');
  // 已上云的行先写墓碑，删除才能同步到另一台手机
  const ledgerRow = await db.ledgers.get(ledgerId);
  for (const e of await db.expenses.where('ledger_id').equals(ledgerId).toArray()) await recordTombstone('expense', e);
  for (const b of await db.budgets.where('ledger_id').equals(ledgerId).toArray()) await recordTombstone('budget', b);
  for (const c of await db.categories.where('ledger_id').equals(ledgerId).toArray()) await recordTombstone('category', c);
  await recordTombstone('ledger', ledgerRow);
  await db.transaction('rw', db.expenses, db.budgets, db.categories, db.members, db.ledgers, async () => {
    await db.expenses.where('ledger_id').equals(ledgerId).delete();
    await db.budgets.where('ledger_id').equals(ledgerId).delete();
    await db.categories.where('ledger_id').equals(ledgerId).delete();
    await db.members.where('ledger_id').equals(ledgerId).delete();
    await db.ledgers.delete(ledgerId);
  });
  afterLocalWrite();
}

export const LEDGER_NAME_MAX_LENGTH = 20;

export async function updateLedgerName(ledgerId: number, userId: number, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('账本名称不能为空');
  if (trimmed.length > LEDGER_NAME_MAX_LENGTH) throw new Error(`账本名称最多 ${LEDGER_NAME_MAX_LENGTH} 个字`);
  // 同账号成员即可改名：同步过来的账本本机身份是 member，要求 admin 会导致改不了名
  const member = await db.members.where({ ledger_id: ledgerId, user_id: userId }).first();
  if (!member) throw new Error('你不在这个账本中，无法重命名');
  await db.ledgers.update(ledgerId, { name: trimmed });
  await clearSyncTs('ledgers', ledgerId); // 标脏上云，另一台 pull 后更新
  afterLocalWrite();
}

export async function getLedgerById(id: number): Promise<Ledger | undefined> {
  return db.ledgers.get(id);
}

export async function copyLedgerCode(code: string): Promise<void> {
  const text = code.toUpperCase();
  await navigator.clipboard.writeText(text);
}
