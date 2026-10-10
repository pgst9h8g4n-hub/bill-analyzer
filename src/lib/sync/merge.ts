// 本地优先合并：只把"本地没有、或本地这条更旧"的云端行写进本地 IndexedDB。
// 核心规则——绝不覆盖本地已有更新数据：
//   - 本地有同一笔（按 cloud_pk 反查）且 本地 cloud_updated_at >= 云端 updated_at → 跳过（本地优先）
//   - 本地没有，或本地更旧 → put 进来（补），同时写入 cloud_pk + cloud_updated_at
//   - 删除：云端标记 deleted 且 本地 cloud_updated_at 更旧才删；本地更新的保留（本地优先）
// 这样两台手机各自没上云的本地改动永远不会被对方的云端旧数据冲掉。

import { db } from '$lib/db';
import type { CloudRow } from './types';
import { rowToExpense, rowToBudget, rowToCategory, rowToMember, rowToLedger, rowToUser, localSyncTs, cloudTs } from './row';

export interface PullResult {
  added: number;
  updated: number;
  deleted: number;
  skipped: number; // 本地优先 / 单行失败
}

// 各表"按 cloud_pk 查本地同一条"的句柄（cloud_pk 已在 Dexie v9 schema 声明为索引）
const byPk = {
  expense: { find: (pk: string) => db.expenses.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.expenses.put(rowToExpense(r) as any), del: (pk: string) => db.expenses.where('cloud_pk').equals(pk).delete() },
  budget: { find: (pk: string) => db.budgets.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.budgets.put(rowToBudget(r) as any), del: (pk: string) => db.budgets.where('cloud_pk').equals(pk).delete() },
  category: { find: (pk: string) => db.categories.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.categories.put(rowToCategory(r) as any), del: (pk: string) => db.categories.where('cloud_pk').equals(pk).delete() },
  member: { find: (pk: string) => db.members.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.members.put(rowToMember(r) as any), del: (pk: string) => db.members.where('cloud_pk').equals(pk).delete() },
  ledger: { find: (pk: string) => db.ledgers.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.ledgers.put(rowToLedger(r) as any), del: (pk: string) => db.ledgers.where('cloud_pk').equals(pk).delete() },
  user: { find: (pk: string) => db.users.where('cloud_pk').equals(pk).first(), put: (r: CloudRow) => db.users.put(rowToUser(r) as any), del: (pk: string) => db.users.where('cloud_pk').equals(pk).delete() }
};

export async function mergeCloudRows(rows: CloudRow[]): Promise<PullResult> {
  const res: PullResult = { added: 0, updated: 0, deleted: 0, skipped: 0 };
  for (const r of rows) {
    try {
      await mergeOne(r, res);
    } catch {
      res.skipped++; // 单行坏数据不阻塞整批，下次再拉
    }
  }
  return res;
}

async function mergeOne(r: CloudRow, res: PullResult): Promise<void> {
  const h = byPk[r.type];
  if (!h) { res.skipped++; return; }
  const local = await h.find(r.pk);
  const cloudIsNewer = cloudTs(r) > localSyncTs(local);

  if (r.deleted) {
    // 删除：本地更新（或本地没有的删除标记）都不动；只有本地更旧才删
    if (local && cloudIsNewer) {
      await h.del(r.pk);
      res.deleted++;
    } else {
      res.skipped++;
    }
    return;
  }

  if (!local) {
    await h.put(r);
    res.added++;
    return;
  }

  // 本地有：本地更新/相同 → 跳过（本地优先）；本地更旧 → 补上
  if (cloudIsNewer) {
    await h.put(r);
    res.updated++;
  } else {
    res.skipped++;
  }
}
