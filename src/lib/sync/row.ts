// 本地行 ↔ 云端 CloudRow 的转换。
// 规则：
//  - cloud_pk 为 `${type}:${uuid}` 全局唯一，首次上云生成并回写本地；
//    旧版确定性小整数键（expense:5:l1）一律换新 UUID，避免跨用户碰撞。
//  - body 内带 cloud_ledger_id（所属账本 UUID）与 category_cloud_pk（分类 UUID 引用），
//    拉取端据此把本地自增外键重映射到本机对应行。
import type { Expense, Budget, Category, LedgerMember, Ledger, User } from '$lib/db';
import type { CloudRow, RowType } from './types';
import { isUuidPk, newCloudPk } from './types';

type AnyRow = Expense | Budget | Category | LedgerMember | Ledger | User;

// 沿用已有 UUID cloud_pk；没有或旧格式则生成新 UUID
export function ensurePk(type: RowType, row: AnyRow): string {
  const existing = (row as { cloud_pk?: string }).cloud_pk;
  if (isUuidPk(existing)) return existing as string;
  return newCloudPk(type);
}

export function localToCloud(
  type: RowType,
  row: AnyRow,
  updatedAt: string,
  ledgerCloudId: string,
  categoryCloudPk?: string
): CloudRow {
  const pk = ensurePk(type, row);
  const body: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>) };
  body.cloud_pk = pk;
  body.cloud_updated_at = updatedAt;
  body.cloud_ledger_id = ledgerCloudId;
  if (categoryCloudPk) body.category_cloud_pk = categoryCloudPk;
  return {
    pk,
    type,
    biz_key: pk.split(':').slice(1).join(':'),
    ledger_cloud_id: ledgerCloudId,
    body: JSON.stringify(body),
    updated_at: updatedAt,
    deleted: false
  };
}

// 拉取端：CloudRow → 本地行（含 cloud_pk / cloud_updated_at）
export function cloudToRow(r: CloudRow): Record<string, unknown> {
  const body = JSON.parse(r.body || '{}') as Record<string, unknown>;
  body.cloud_pk = r.pk;
  body.cloud_updated_at = r.updated_at;
  if (r.ledger_cloud_id && !body.cloud_ledger_id) body.cloud_ledger_id = r.ledger_cloud_id;
  return body;
}

// 便捷：各表分别转换（类型收窄，给页面/测试用）
export const rowToExpense = (r: CloudRow): Expense => cloudToRow(r) as unknown as Expense;
export const rowToBudget = (r: CloudRow): Budget => cloudToRow(r) as unknown as Budget;
export const rowToCategory = (r: CloudRow): Category => cloudToRow(r) as unknown as Category;
export const rowToMember = (r: CloudRow): LedgerMember => cloudToRow(r) as unknown as LedgerMember;
export const rowToLedger = (r: CloudRow): Ledger => cloudToRow(r) as unknown as Ledger;
export const rowToUser = (r: CloudRow): User => cloudToRow(r) as unknown as User;

// 本地行的"已同步时间戳"（没有=从未上云或本地改过待推）
export function localSyncTs(row: AnyRow | undefined): number {
  if (!row) return 0;
  const t = (row as { cloud_updated_at?: string }).cloud_updated_at
    ? Date.parse((row as { cloud_updated_at?: string }).cloud_updated_at!)
    : 0;
  return Number.isNaN(t) ? 0 : t;
}

export function cloudTs(r: CloudRow): number {
  const raw = r.updated_at;
  const str = typeof raw === 'object' && raw && 'toISOString' in (raw as object)
    ? (raw as { toISOString(): string }).toISOString()
    : String(raw);
  const t = Date.parse(str);
  return Number.isNaN(t) ? 0 : t;
}
