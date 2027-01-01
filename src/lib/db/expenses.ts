import { db } from '$lib/db';
import { expenseSigned, isConsumptionScope } from '$lib/db/expense-math';
import { afterLocalWrite, clearSyncTs, recordTombstone } from '$lib/sync/sync';
import { learnMerchantCategory } from '$lib/parse/merchant-memory';
import { getCreatorName, UNLABELED_CREATOR_FILTER } from '$lib/db/creator-name';
import type { Expense, Category } from '$lib/db';

export interface ExpenseFormData {
  amount: string;
  date: string;
  categoryId: number;
  merchant?: string;
  remark?: string;
  payment_account?: string;
  // 一般不传：createExpense 自动盖本机昵称；显式传值仅供测试/特殊路径
  created_by_name?: string;
  isRefund: boolean;
  direction?: 'expense' | 'income' | 'neutral';
  subType?: 'consumption' | 'transfer' | 'repay' | 'refund' | 'redpacket' | 'fund_return';
}

export interface ExpenseFilters {
  startDate?: string;
  endDate?: string;
  categoryId?: number;
  // 记账人昵称；UNLABELED_CREATOR_FILTER 表示只看无昵称的旧记录
  createdByName?: string;
}

// 消费净额（含退款冲抵）：只有消费口径内的笔（expense + refund）参与，income/中性(转账/还款/理财)为 0
function netReduce(s: number, e: Expense): number {
  return s + (isConsumptionScope(e) ? expenseSigned(e) : 0);
}

export async function getExpenses(ledgerId: number, filters?: ExpenseFilters): Promise<Expense[]> {
  try {
    if (!filters?.startDate && !filters?.endDate && !filters?.categoryId && !filters?.createdByName) {
      return db.expenses.where('ledger_id').equals(ledgerId).reverse().toArray();
    }

    const base = db.expenses.where('ledger_id').equals(ledgerId);
    // paid_at 可能带时间（2027-01-01T19:22），日期筛选按日期部分比较，
    // 否则结束日当天的记录会被 <= '2027-01-01' 排除（近7天查不到今天）。
    // 分类与日期可组合筛选。
    return base
      .and((e) => {
        const day = e.paid_at.slice(0, 10);
        if (filters?.startDate && day < filters.startDate) return false;
        if (filters?.endDate && day > filters.endDate) return false;
        if (filters?.categoryId && e.category_id !== filters.categoryId) return false;
        if (filters?.createdByName) {
          const name = e.created_by_name?.trim() ?? '';
          if (filters.createdByName === UNLABELED_CREATOR_FILTER ? name !== '' : name !== filters.createdByName) return false;
        }
        return true;
      })
      .toArray();
  } catch {
    return [];
  }
}

export async function createExpense(ledgerId: number, data: ExpenseFormData & { userId: number }): Promise<void> {
  const isRefund = data.isRefund;
  // 盖记账人章：手动/快速/OCR 等所有新建路径都走这里，统一盖本机昵称
  const createdByName = data.created_by_name?.trim() || (await getCreatorName()) || undefined;
  const direction = data.direction ?? 'expense';
  const subType = data.subType ?? (isRefund ? 'refund' : 'consumption');
  await db.expenses.add({
    user_id: data.userId,
    ledger_id: ledgerId,
    amount_cents: Math.round(parseFloat(data.amount) * 100),
    category_id: data.categoryId,
    merchant: data.merchant,
    remark: data.remark,
    payment_account: data.payment_account?.trim() || undefined,
    created_by_name: createdByName,
    is_refund: isRefund,
    paid_at: data.date,
    created_at: new Date().toISOString(),
    direction,
    subType
  });
  if (data.merchant?.trim() && data.categoryId) {
    const cat = await db.categories.get(data.categoryId).catch(() => undefined);
    if (cat?.name) void learnMerchantCategory(data.merchant, cat.name);
  }
  afterLocalWrite();
}

// 账单导入：一次性批量写入多条（含方向/子类型/分类/来源），返回写入条数
export interface ImportRecord {
  paid_at: string;
  amount_cents: number;
  category_id: number;
  merchant?: string;
  remark?: string;
  direction: 'expense' | 'income' | 'neutral';
  subType: 'consumption' | 'transfer' | 'repay' | 'refund' | 'redpacket' | 'fund_return';
}
// 导入去重指纹：解析器未保留交易订单号，用 时间+金额+商户+方向 判重
export function importDedupeKey(r: { paid_at: string; amount_cents: number; merchant?: string; direction: string }): string {
  return `${r.paid_at}|${r.amount_cents}|${(r.merchant ?? '').trim()}|${r.direction}`;
}

export interface ImportResult { written: number; skipped: number }

export async function importExpenses(ledgerId: number, userId: number, records: ImportRecord[]): Promise<ImportResult> {
  if (records.length === 0) return { written: 0, skipped: 0 };
  // 已有记录指纹（老数据没存 dedupe_key 的现场计算，保证重复导入旧文件也能判重）
  const existing = await db.expenses.where('ledger_id').equals(ledgerId).toArray();
  const seen = new Set(existing.map(e => e.dedupe_key ?? importDedupeKey({
    paid_at: e.paid_at, amount_cents: e.amount_cents, merchant: e.merchant,
    direction: e.direction ?? 'expense'
  })));
  const now = new Date().toISOString();
  const createdByName = (await getCreatorName()) || undefined; // 导入的账单盖本机昵称
  const rows = [];
  let skipped = 0;
  for (const r of records) {
    const key = importDedupeKey(r);
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key); // 同一批次内重复也跳过
    rows.push({
      user_id: userId,
      ledger_id: ledgerId,
      amount_cents: r.amount_cents,
      category_id: r.category_id,
      merchant: r.merchant || undefined,
      remark: r.remark || undefined,
      created_by_name: createdByName,
      is_refund: r.subType === 'refund',
      paid_at: r.paid_at,
      created_at: now,
      direction: r.direction,
      subType: r.subType,
      dedupe_key: key
    });
  }
  if (rows.length > 0) {
    await db.expenses.bulkAdd(rows);
    afterLocalWrite();
  }
  return { written: rows.length, skipped };
}

export async function updateExpense(id: number, data: Partial<ExpenseFormData>): Promise<void> {
  try {
    const expense = await db.expenses.get(id);
    if (!expense) return;

    const updates: Partial<Expense> = {};
    if (data.amount !== undefined) updates.amount_cents = Math.round(parseFloat(data.amount) * 100);
    if (data.date !== undefined) updates.paid_at = data.date;
    if (data.categoryId !== undefined) updates.category_id = data.categoryId;
    if (data.merchant !== undefined) updates.merchant = data.merchant;
    if (data.remark !== undefined) updates.remark = data.remark;
    if (data.payment_account !== undefined) updates.payment_account = data.payment_account.trim() || undefined;
    // 记账人补录：显式传入才改（可改可清空，空串=清回未标注）；不传则保留原记账人，
    // 避免其他编辑路径（只改金额等）误清。新建仍由 createExpense 自动盖本机昵称。
    if (data.created_by_name !== undefined) {
      updates.created_by_name = data.created_by_name.trim().slice(0, 12) || undefined;
    }
    if (data.isRefund !== undefined) {
      updates.is_refund = data.isRefund;
      // 手动勾选退款同步 subType；取消勾选恢复 consumption（仅当原 subType 为 refund/consumption 时）
      if (data.isRefund) {
        updates.subType = 'refund';
      } else if (expense.subType === 'refund' || !expense.subType) {
        updates.subType = 'consumption';
      }
    }

    await db.expenses.update(id, updates);
    const finalMerchant = (updates.merchant ?? expense.merchant ?? '').trim();
    const finalCatId = updates.category_id ?? expense.category_id;
    if (finalMerchant && finalCatId) {
      const cat = await db.categories.get(finalCatId).catch(() => undefined);
      if (cat?.name) void learnMerchantCategory(finalMerchant, cat.name);
    }
    await clearSyncTs('expenses', id); // 标脏：修改也要上云
    afterLocalWrite();
  } catch {
    throw new Error('更新失败，请重试');
  }
}

export async function deleteExpense(id: number): Promise<void> {
  try {
    const row = await db.expenses.get(id);
    await recordTombstone('expense', row); // 先写墓碑，删除才能同步到另一台手机
    await db.expenses.delete(id);
    afterLocalWrite();
  } catch {
    throw new Error('删除失败，请重试');
  }
}

export async function getTotalByMonth(ledgerId: number, month: string): Promise<number> {
  try {
    const prefix = month + '-';
    const expenses = await db.expenses
      .where('ledger_id').equals(ledgerId)
      .and((e) => e.paid_at.startsWith(prefix))
      .toArray();
    return expenses.reduce(netReduce, 0);
  } catch {
    return 0;
  }
}

export async function getExpensesByCategory(ledgerId: number, month: string): Promise<Array<{ category: Category; total: number }>> {
  try {
    const prefix = month + '-';
    const expenses = await db.expenses
      .where('ledger_id').equals(ledgerId)
      .and((e) => e.paid_at.startsWith(prefix))
      .toArray();

    const byCat = new Map<number, number>();
    for (const e of expenses) {
      const val = isConsumptionScope(e) ? expenseSigned(e) : 0;
      byCat.set(e.category_id, (byCat.get(e.category_id) ?? 0) + val);
    }

    const categories = await db.categories.where('ledger_id').equals(ledgerId).toArray();
    return Array.from(byCat.entries())
      .map(([catId, total]) => ({
        category: categories.find(c => c.id === catId)!,
        total
      }))
      .filter(Boolean)
      .sort((a, b) => b.total - a.total);
  } catch {
    return [];
  }
}

export async function getDailySpending(ledgerId: number, days: number): Promise<Array<{ date: string; total: number }>> {
  try {
    const now = new Date();
    const result: Array<{ date: string; total: number }> = [];

    for (let i = 0; i < days; i++) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);
      const nextDate = new Date(d);
      nextDate.setDate(nextDate.getDate() + 1);
      const nextDateStr = nextDate.toISOString().slice(0, 10);

      const expenses = await db.expenses
        .where('ledger_id').equals(ledgerId)
        .and((e) => e.paid_at >= dateStr && e.paid_at < nextDateStr)
        .toArray();

      const total = expenses.reduce(netReduce, 0);
      result.unshift({ date: dateStr, total });
    }
    return result;
  } catch {
    return [];
  }
}

// 支付账户输入建议：本账本历史用过的（最近用过的在前，去重）+ 常用项，供 datalist 下拉点选
export const COMMON_PAYMENT_ACCOUNTS = ['微信支付', '支付宝', '现金'];

export async function getPaymentAccountSuggestions(ledgerId: number): Promise<string[]> {
  const seen = new Set<string>();
  const result: string[] = [];
  try {
    const rows = await db.expenses.where('ledger_id').equals(ledgerId).reverse().toArray();
    for (const e of rows) {
      const v = e.payment_account?.trim();
      if (v && !seen.has(v)) {
        seen.add(v);
        result.push(v);
      }
    }
  } catch { /* 查询失败只给常用项，不阻塞记账 */ }
  for (const v of COMMON_PAYMENT_ACCOUNTS) {
    if (!seen.has(v)) result.push(v);
  }
  return result;
}

// 本账本出现过的记账人（去重、按最近出现排序）+ 无昵称旧记录笔数，供明细筛选下拉/批量补录入口
export async function getCreatorNames(ledgerId: number): Promise<{ names: string[]; hasUnlabeled: boolean; unlabeledCount: number }> {
  const names: string[] = [];
  const seen = new Set<string>();
  let unlabeledCount = 0;
  try {
    const rows = await db.expenses.where('ledger_id').equals(ledgerId).reverse().toArray();
    for (const e of rows) {
      const name = e.created_by_name?.trim();
      if (!name) { unlabeledCount++; continue; }
      if (!seen.has(name)) { seen.add(name); names.push(name); }
    }
  } catch { /* 查询失败给空选项，不阻塞明细 */ }
  return { names, hasUnlabeled: unlabeledCount > 0, unlabeledCount };
}

// 批量补录：给当前账本所有「未标注」记录赋记账人，已有记账人的记录不动。
// 逐条 clearSyncTs 标脏上云，返回实际补录笔数；昵称为空不做任何事。
export async function assignCreatorToUnlabeled(ledgerId: number, name: string): Promise<number> {
  const trimmed = name.trim().slice(0, 12);
  if (!trimmed) return 0;
  const rows = await db.expenses.where('ledger_id').equals(ledgerId).toArray();
  const targets = rows.filter((e) => !e.created_by_name?.trim());
  for (const e of targets) {
    await db.expenses.update(e.id, { created_by_name: trimmed });
    await clearSyncTs('expenses', e.id); // 标脏：补录也要同步到另一台手机
  }
  if (targets.length > 0) afterLocalWrite();
  return targets.length;
}
