// 常用固定支出模板（含周期性每月固定账单提醒）：持久化在 db.settings，零 schema 变更。

import { db } from '$lib/db';

const TEMPLATES_KEY = 'expense_templates';
const MAX_TEMPLATES = 20;

export interface ExpenseTemplate {
  id: string;
  title: string;
  amount: string;
  categoryName: string;
  merchant: string;
  remark: string;
  // 可选：每月固定扣款日（1~28），设置后到日自动在首页提醒一键入账
  dayOfMonth?: number;
  // 记录最近一次已入账或已跳过的月份（YYYY-MM），防止同月重复提醒
  lastRecordedMonth?: string;
}

export function formatYearMonth(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export async function getTemplates(): Promise<ExpenseTemplate[]> {
  try {
    const rec = await db.settings.get(TEMPLATES_KEY);
    if (!rec?.value) return [];
    const parsed = JSON.parse(rec.value);
    return Array.isArray(parsed) ? (parsed as ExpenseTemplate[]) : [];
  } catch {
    return [];
  }
}

export async function saveTemplate(
  input: Omit<ExpenseTemplate, 'id'>
): Promise<ExpenseTemplate> {
  const list = await getTemplates();
  const title = input.title.trim() || input.merchant.trim() || input.categoryName || '常用支出';
  const day =
    input.dayOfMonth && Number.isInteger(input.dayOfMonth) && input.dayOfMonth >= 1 && input.dayOfMonth <= 28
      ? input.dayOfMonth
      : undefined;
  const item: ExpenseTemplate = {
    id: `tpl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    amount: input.amount.trim(),
    categoryName: input.categoryName.trim(),
    merchant: input.merchant.trim(),
    remark: input.remark.trim(),
    ...(day ? { dayOfMonth: day } : {}),
    ...(input.lastRecordedMonth ? { lastRecordedMonth: input.lastRecordedMonth } : {})
  };
  // 同名模板覆盖更新，保持最新置顶
  const next = [item, ...list.filter((t) => t.title !== item.title)].slice(0, MAX_TEMPLATES);
  await db.settings.put({ key: TEMPLATES_KEY, value: JSON.stringify(next) });
  return item;
}

export async function deleteTemplate(id: string): Promise<void> {
  const list = await getTemplates();
  const next = list.filter((t) => t.id !== id);
  await db.settings.put({ key: TEMPLATES_KEY, value: JSON.stringify(next) });
}

// 获取本月已到扣款日、且尚未入账或跳过的周期性固定账单
export async function getDueRecurringTemplates(now: Date = new Date()): Promise<ExpenseTemplate[]> {
  const list = await getTemplates();
  const ym = formatYearMonth(now);
  const today = now.getDate();
  return list.filter(
    (t) =>
      typeof t.dayOfMonth === 'number' &&
      t.dayOfMonth >= 1 &&
      today >= t.dayOfMonth &&
      t.lastRecordedMonth !== ym
  );
}

// 标记某周期性模板本月已处理（一键入账或本月跳过）
export async function markTemplateDoneForMonth(id: string, ym: string = formatYearMonth()): Promise<void> {
  const list = await getTemplates();
  const next = list.map((t) => (t.id === id ? { ...t, lastRecordedMonth: ym } : t));
  await db.settings.put({ key: TEMPLATES_KEY, value: JSON.stringify(next) });
}
