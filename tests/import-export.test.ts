import { beforeEach, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db, getCategories } from '$lib/db';
import { createLedger } from '$lib/db/ledgers';
import { importExpenses, type ImportRecord } from '$lib/db/expenses';
import { exportCSV } from '$lib/export';

beforeEach(async () => {
  await db.expenses.clear();
  await db.categories.clear();
  await db.members.clear();
  await db.ledgers.clear();
  await db.users.clear();
});

describe('手动录入前置：新建账本必有默认分类', () => {
  it('createLedger 后默认分类齐全且带 cloud_ledger_id', async () => {
    const ledger = await createLedger(1, '日常账本');
    const cats = await getCategories(ledger.id);
    expect(cats.length).toBeGreaterThanOrEqual(9);
    expect(cats.map((c) => c.name)).toContain('餐饮');
    expect(ledger.cloud_ledger_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('账单导入去重', () => {
  const rec = (over: Partial<ImportRecord> = {}): ImportRecord => ({
    paid_at: '2026-10-10T12:00',
    amount_cents: 3850,
    category_id: 1,
    merchant: '美团',
    direction: 'expense',
    subType: 'consumption',
    ...over
  });

  it('同一文件重复导入跳过重复，返回跳过条数', async () => {
    const first = await importExpenses(1, 1, [rec(), rec({ merchant: '滴滴', amount_cents: 2000 })]);
    expect(first).toEqual({ written: 2, skipped: 0 });
    const second = await importExpenses(1, 1, [rec(), rec({ merchant: '滴滴', amount_cents: 2000 }), rec({ merchant: '新商户' })]);
    expect(second).toEqual({ written: 1, skipped: 2 });
    expect(await db.expenses.count()).toBe(3);
  });

  it('同一批次内重复也跳过；金额/商户不同不误杀', async () => {
    const r = await importExpenses(1, 1, [rec(), rec(), rec({ amount_cents: 3851 }), rec({ merchant: '美团外卖' })]);
    expect(r).toEqual({ written: 3, skipped: 1 });
  });
});

describe('CSV 导出修复', () => {
  it('字段转义、分类列、本地时间、中性金额不丢失', async () => {
    await db.categories.put({ id: 7, ledger_id: 1, name: '餐饮', icon: '🍜', color: '#f00', is_default: true } as any);
    const csv = await exportCSV(1, [
      {
        id: 1, user_id: 1, ledger_id: 1, amount_cents: 3850, category_id: 7,
        merchant: '店,名"引号"', remark: '备注\n换行', payment_account: '招行信用卡·尾号8848', is_refund: false,
        paid_at: '2026-10-10T00:30', created_at: '2026-10-10', direction: 'expense', subType: 'consumption'
      },
      {
        id: 2, user_id: 1, ledger_id: 1, amount_cents: 100000, category_id: 7,
        merchant: '转账', is_refund: false,
        paid_at: '2026-10-11', created_at: '2026-10-11', direction: 'neutral', subType: 'transfer'
      }
    ] as any);
    const lines = csv.replace(/^﻿/, '').split('\n');
    expect(lines[0]).toBe('日期,时间,金额(元),方向,子类型,分类,商户,备注,支付账户,记账人');
    // 本地时间原样保留（不被 UTC 转换到前一天），商户/备注转义，支付账户列带出
    expect(csv).toContain('2026-10-10,00:30,-38.50,支出,,餐饮,"店,名""引号""","备注\n换行",招行信用卡·尾号8848');
    // 中性交易金额保留原始金额，无支付账户时该列为空
    expect(csv).toContain('2026-10-11,,1000.00,中性,转账,餐饮,转账,,');
  });
});
