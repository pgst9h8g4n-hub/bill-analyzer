// 本地优先合并：只把"本地没有、或本地这条更旧"的云端行写进本地 IndexedDB。
// 核心规则——绝不覆盖本地已有更新数据：
//   - 本地有同一笔（按 cloud_pk 反查）且 本地 cloud_updated_at >= 云端 updated_at → 跳过（本地优先）
//   - 本地没有，或本地更旧 → put 进来（补），同时写入 cloud_pk + cloud_updated_at
//   - 删除：云端标记 deleted 且 本地 cloud_updated_at 更旧才删；本地更新的保留（本地优先）
// 跨设备外键重映射：body 里的本地自增 id/ledger_id/category_id 是对方设备的，
// 入库前按 cloud_ledger_id / category_cloud_pk 换成本机对应行的 id；
// 本机主键被别的行占用时去掉 id 由 Dexie 重新分配，杜绝串数据。

import { db } from '$lib/db';
import type { CloudRow, RowType } from './types';
import { cloudToRow, localSyncTs, cloudTs } from './row';
import { currentSessionUserId, getLeftLedgerCloudIds } from './left-ledgers';

export interface PullResult {
  added: number;
  updated: number;
  deleted: number;
  skipped: number; // 本地优先 / 单行失败 / 账本未到达
}

// 先账本、分类，再成员/预算/消费，保证外键重映射时引用行已在本机
const TYPE_ORDER: Record<RowType, number> = {
  ledger: 0, category: 1, member: 2, budget: 3, expense: 4, user: 5
};

const tableOf = {
  expense: db.expenses,
  budget: db.budgets,
  category: db.categories,
  member: db.members,
  ledger: db.ledgers,
  user: db.users
} as const;

export async function mergeCloudRows(rows: CloudRow[], userId: number = currentSessionUserId()): Promise<PullResult> {
  const res: PullResult = { added: 0, updated: 0, deleted: 0, skipped: 0 };
  // 已退出的账本整账本跳过（账本行本身 + 其分类/成员/预算/消费），防止 pull 把退出账本拉回来
  const leftLedgerIds = await getLeftLedgerCloudIds(userId);
  const sorted = [...rows].sort((a, b) => (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9));
  for (const r of sorted) {
    if (r.ledger_cloud_id && leftLedgerIds.has(r.ledger_cloud_id)) { res.skipped++; continue; }
    try {
      await mergeOne(r, res);
    } catch {
      res.skipped++; // 单行坏数据不阻塞整批，下次再拉
    }
  }
  return res;
}

async function findLocal(r: CloudRow): Promise<Record<string, unknown> | undefined> {
  const table = tableOf[r.type] as any;
  if (!table) return undefined;
  const byPk = await table.where('cloud_pk').equals(r.pk).first();
  if (byPk) return byPk;
  // 账本行：本机已有同一 cloud_ledger_id 的账本（自己建的被共享回来）视为同一条
  if (r.type === 'ledger' && r.ledger_cloud_id) {
    return db.ledgers.where('cloud_ledger_id').equals(r.ledger_cloud_id).first() as Promise<Record<string, unknown> | undefined>;
  }
  return undefined;
}


// 云端账本在本机可见靠 members 表；对方设备的 user_id 与本机不同，
// 拉到账本时给本机当前登录用户补一条成员记录，否则账本列表里看不见。
async function ensureLocalMembership(ledgerLocalId: number): Promise<void> {
  try {
    const userId = currentSessionUserId();
    if (!userId) return;
    const exists = await db.members.where({ ledger_id: ledgerLocalId, user_id: userId }).first();
    if (!exists) {
      await db.members.put({ ledger_id: ledgerLocalId, user_id: userId, role: 'member', joined_at: new Date().toISOString() } as any);
    }
  } catch { /* 补成员失败不阻塞合并 */ }
}

async function mergeOne(r: CloudRow, res: PullResult): Promise<void> {
  const table = tableOf[r.type] as any;
  if (!table) { res.skipped++; return; }
  const local = await findLocal(r);
  const cloudIsNewer = cloudTs(r) > localSyncTs(local as any);

  if (r.deleted) {
    if (local && cloudIsNewer) {
      await table.where('cloud_pk').equals(r.pk).delete();
      res.deleted++;
    } else {
      res.skipped++;
    }
    return;
  }

  if (local && !cloudIsNewer) {
    if (r.type === 'ledger' && typeof local.id === 'number') await ensureLocalMembership(local.id);
    res.skipped++; return;
  }

  const body = cloudToRow(r);

  // 所属账本重映射（旧版行没有 ledger_cloud_id 时保持原 ledger_id，兼容存量测试/数据）
  if (r.type !== 'ledger' && r.ledger_cloud_id) {
    const localLedger = await db.ledgers.where('cloud_ledger_id').equals(r.ledger_cloud_id).first();
    if (!localLedger) { res.skipped++; return; } // 账本行还没到，下次全量拉再补
    body.ledger_id = localLedger.id;
    if (!local && (r.type === 'expense' || r.type === 'budget')) {
      // 对方设备的 user_id 在本机无意义，归到账本创建者名下
      body.user_id = localLedger.created_by;
    }
  }

  // 分类引用重映射
  const categoryCloudPk = body.category_cloud_pk as string | undefined;
  if (categoryCloudPk && (r.type === 'expense' || r.type === 'budget')) {
    const localCat = await db.categories.where('cloud_pk').equals(categoryCloudPk).first();
    if (localCat) body.category_id = localCat.id;
  }
  delete body.category_cloud_pk;

  // 本机主键：已有行沿用本机 id；新行 id 被占用则去掉由 Dexie 重新分配
  if (local && typeof local.id === 'number') {
    body.id = local.id;
    if (typeof local.user_id === 'number' && 'user_id' in body) body.user_id = local.user_id;
    if (r.type === 'ledger' && typeof local.created_by === 'number') body.created_by = local.created_by;
  } else if (typeof body.id === 'number' && r.type !== 'member') {
    const occupied = await table.get(body.id);
    if (occupied) delete body.id;
  }

  const putId = await table.put(body);
  if (r.type === 'ledger') {
    const lid = typeof body.id === 'number' ? body.id : (typeof putId === 'number' ? putId : undefined);
    if (lid != null) await ensureLocalMembership(lid);
  }
  if (local) res.updated++; else res.added++;
}
