import { db } from '$lib/db';
import { expenseSigned, isConsumptionScope, isIncome, isNeutral, isRefund, subTypeLabel } from '$lib/db/expense-math';
import type { Expense } from '$lib/db';

// CSV 字段转义：含逗号/引号/换行的字段用双引号包裹，内部引号双写
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// paid_at 可能是 'YYYY-MM-DD'、'YYYY-MM-DDTHH:mm' 或带时区的 ISO；
// 导出用本地日期时间，避免 UTC 转换差 8 小时把凌晨消费记到前一天。
function localDateTime(paidAt: string): { date: string; time: string } {
  const m = paidAt.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/);
  if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(paidAt)) {
    return { date: m[1], time: m[2] ?? '' };
  }
  const d = new Date(paidAt);
  if (Number.isNaN(d.getTime())) return { date: paidAt.slice(0, 10), time: '' };
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}`
  };
}

export async function exportCSV(ledgerId: number, expenses: Expense[]): Promise<string> {
  const categories = await db.categories.where('ledger_id').equals(ledgerId).toArray();
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const header = '日期,时间,金额(元),方向,子类型,分类,商户,备注,支付账户,记账人\n';
  const rows = expenses.map((e) => {
    const { date, time } = localDateTime(e.paid_at);
    // 金额不丢失：收入记正、消费记负、退款冲抵记正、中性交易记原始金额（方向列已注明）
    const cents = isIncome(e)
      ? e.amount_cents
      : isConsumptionScope(e)
        ? expenseSigned(e)
        : e.amount_cents;
    const amount = (cents / 100).toFixed(2);
    const dir = isRefund(e) ? '退款' : isIncome(e) ? '收入' : isNeutral(e) ? '中性' : '支出';
    const sub = subTypeLabel(e);
    return [date, time, amount, dir, sub, catName.get(e.category_id) ?? '', e.merchant ?? '', e.remark ?? '', e.payment_account ?? '', e.created_by_name ?? '']
      .map(csvField)
      .join(',');
  });
  return '﻿' + header + rows.join('\n');
}

export async function exportJSON(ledgerId: number, expenses: Expense[]): Promise<string> {
  return JSON.stringify(expenses, null, 2);
}

export async function getExpensesForExport(ledgerId: number): Promise<Expense[]> {
  return db.expenses.where('ledger_id').equals(ledgerId).toArray();
}
