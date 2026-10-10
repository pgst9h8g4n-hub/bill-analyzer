// 本地行 ↔ 云端 CloudRow 的转换。
// 规则：
//  - 上云（localToCloud）：把本地行序列化成 CloudRow，并记下 cloud_pk（云端主键）。
//  - 拉取（cloudToLocal）：把 CloudRow 还原成本地行；本地行带上 cloud_pk + cloud_updated_at（合并基准）。
//  - 各表字段名一致（本地 Postgres 同构），所以 body 直接存本地行 JSON 即可；
//    跨设备的 id 对齐靠 cloud_pk（首次上云分配，后续两台拉到同一 cloud_pk）。

import type { Expense, Budget, Category, LedgerMember, Ledger, User } from '$lib/db';
import type { CloudRow, RowType } from './types';
import { makePk } from './types';

type AnyRow = Expense | Budget | Category | LedgerMember | Ledger | User;

// 统一分配/沿用 cloud_pk：本地行已有则用，没有则按业务键生成。
export function ensurePk(type: RowType, row: AnyRow): string {
  const existing = (row as any).cloud_pk;
  if (typeof existing === 'string' && existing) return existing;
  const id = (row as any).id as number;
  const ledgerId = (row as any).ledger_id as number | undefined;
  const bizKey = `${id}${ledgerId != null ? `:l${ledgerId}` : ''}`;
  return makePk(type, bizKey);
}

export function localToCloud(type: RowType, row: AnyRow, updatedAt: string): CloudRow {
  const pk = ensurePk(type, row);
  const body: Record<string, unknown> = { ...(row as any) };
  body.cloud_pk = pk;
  body.cloud_updated_at = updatedAt;
  return {
    pk,
    type,
    biz_key: pk.split(':')[1] ?? '',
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
  return body;
}

// 便捷：各表分别转换（类型收窄，给页面/测试用）
export const rowToExpense = (r: CloudRow): Expense => cloudToRow(r) as unknown as Expense;
export const rowToBudget = (r: CloudRow): Budget => cloudToRow(r) as unknown as Budget;
export const rowToCategory = (r: CloudRow): Category => cloudToRow(r) as unknown as Category;
export const rowToMember = (r: CloudRow): LedgerMember => cloudToRow(r) as unknown as LedgerMember;
export const rowToLedger = (r: CloudRow): Ledger => cloudToRow(r) as unknown as Ledger;
export const rowToUser = (r: CloudRow): User => cloudToRow(r) as unknown as User;

// 本地行的"已同步时间戳"（没有=从未上云，视为最新，本地优先保留）
export function localSyncTs(row: AnyRow | undefined): number {
  if (!row) return 0;
  const t = (row as any).cloud_updated_at ? Date.parse((row as any).cloud_updated_at) : 0;
  return Number.isNaN(t) ? 0 : t;
}

export function cloudTs(r: CloudRow): number {
  const raw = r.updated_at;
  // Oracle 经转发服务返回的 updated_at 可能是带 toISOString 方法的对象（OracleJSDate），
  // Date.parse(对象) 会拿到 [object Object] → NaN，所有云端行被误判"未更新"、永远 merge 不进去。
  const str = typeof raw === 'object' && raw && 'toISOString' in (raw as object)
    ? (raw as { toISOString(): string }).toISOString()
    : String(raw);
  const t = Date.parse(str);
  return Number.isNaN(t) ? 0 : t;
}
