import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { getCreatorName, setCreatorName, creatorLabel, UNLABELED_CREATOR_FILTER } from '$lib/db/creator-name';
import { createExpense, updateExpense, importExpenses, getExpenses, getCreatorNames, assignCreatorToUnlabeled } from '$lib/db/expenses';
import { getPeriodSpenderStats } from '$lib/db/stats';
import { exportCSV } from '$lib/export';

const L = 88;

async function cleanup() {
  await db.expenses.where('ledger_id').equals(L).delete();
  await db.settings.delete('creator_name');
}
beforeAll(cleanup);
afterAll(cleanup);

describe('区分记账人：本机昵称盖章', () => {
  it('昵称存本机 settings，trim 并可清除', async () => {
    expect(await getCreatorName()).toBe('');
    await setCreatorName('  陈航  ');
    expect(await getCreatorName()).toBe('陈航');
    await setCreatorName('');
    expect(await getCreatorName()).toBe('');
    expect(creatorLabel(undefined)).toBe('未标注');
    expect(creatorLabel(' 妻子 ')).toBe('妻子');
  });

  it('createExpense 自动盖本机昵称；未设置时不盖（未标注）', async () => {
    await setCreatorName('陈航');
    await createExpense(L, { userId: 1, amount: '50', date: '2027-01-05T12:00', categoryId: 1, merchant: '超市', isRefund: false });
    await setCreatorName('');
    await createExpense(L, { userId: 1, amount: '20', date: '2027-01-06T12:00', categoryId: 1, merchant: '小店', isRefund: false });

    const rows = await db.expenses.where('ledger_id').equals(L).toArray();
    expect(rows.find((e) => e.merchant === '超市')?.created_by_name).toBe('陈航');
    expect(rows.find((e) => e.merchant === '小店')?.created_by_name).toBeUndefined();
  });

  it('账单导入盖本机昵称', async () => {
    await setCreatorName('妻子');
    const res = await importExpenses(L, 1, [
      { paid_at: '2027-01-07T09:00', amount_cents: 3000, category_id: 1, merchant: '药店', direction: 'expense', subType: 'consumption' }
    ]);
    expect(res.written).toBe(1);
    const row = (await db.expenses.where('ledger_id').equals(L).toArray()).find((e) => e.merchant === '药店');
    expect(row?.created_by_name).toBe('妻子');
    await setCreatorName('');
  });

  it('编辑不传记账人则保留原章（本机昵称换人也不误改）', async () => {
    const row = (await db.expenses.where('ledger_id').equals(L).toArray()).find((e) => e.merchant === '超市')!;
    await setCreatorName('妻子'); // 本机昵称已换人，只改金额不能改章
    await updateExpense(row.id, { amount: '55', merchant: '超市' });
    const after = await db.expenses.get(row.id);
    expect(after?.amount_cents).toBe(5500);
    expect(after?.created_by_name).toBe('陈航');
    await setCreatorName('');
  });

  it('按记账人筛选：昵称 / 未标注 / 与分类组合', async () => {
    const byChen = await getExpenses(L, { createdByName: '陈航' });
    expect(byChen.map((e) => e.merchant)).toEqual(['超市']);
    const unlabeled = await getExpenses(L, { createdByName: UNLABELED_CREATOR_FILTER });
    expect(unlabeled.map((e) => e.merchant)).toEqual(['小店']);
    const combo = await getExpenses(L, { createdByName: '妻子', categoryId: 999 });
    expect(combo).toHaveLength(0);

    const creators = await getCreatorNames(L);
    expect(creators.names.sort()).toEqual(['妻子', '陈航']);
    expect(creators.hasUnlabeled).toBe(true);
  });

  it('家庭成员支出按昵称分组，旧记录归未标注', async () => {
    const spenders = await getPeriodSpenderStats(L, '2027-01');
    const byName = new Map(spenders.map((s) => [s.name, s]));
    expect(byName.get('陈航')).toMatchObject({ total: 5500, count: 1 });
    expect(byName.get('妻子')).toMatchObject({ total: 3000, count: 1 });
    expect(byName.get('未标注')).toMatchObject({ total: 2000, count: 1 });
    const totalRatio = spenders.reduce((s, x) => s + x.ratio, 0);
    expect(totalRatio).toBeCloseTo(1, 4);
  });

  it('CSV 导出带记账人列', async () => {
    const rows = await db.expenses.where('ledger_id').equals(L).toArray();
    const csv = await exportCSV(L, rows);
    const lines = csv.replace(/^﻿/, '').split('\n');
    expect(lines[0].endsWith(',记账人')).toBe(true);
    expect(lines.some((l) => l.endsWith(',陈航'))).toBe(true);
    expect(lines.some((l) => l.endsWith(',妻子'))).toBe(true);
  });
});

describe('旧账补录记账人', () => {
  const L2 = 89;
  beforeAll(async () => {
    await db.expenses.where('ledger_id').equals(L2).delete();
    await setCreatorName('');
    // 两笔未标注旧账 + 一笔已有记账人，均模拟已上云（有 cloud_updated_at）
    await createExpense(L2, { userId: 1, amount: '10', date: '2026-12-20T12:00', categoryId: 1, merchant: '旧账A', isRefund: false });
    await createExpense(L2, { userId: 1, amount: '20', date: '2026-12-21T12:00', categoryId: 1, merchant: '旧账B', isRefund: false });
    await createExpense(L2, { userId: 1, amount: '30', date: '2026-12-22T12:00', categoryId: 1, merchant: '已有章', created_by_name: '妻子', isRefund: false });
    for (const e of await db.expenses.where('ledger_id').equals(L2).toArray()) {
      await db.expenses.update(e.id, { cloud_pk: `expense:test-${e.id}`, cloud_updated_at: '2026-12-23T00:00:00.000Z' });
    }
  });
  afterAll(async () => { await db.expenses.where('ledger_id').equals(L2).delete(); });

  it('编辑表单显式改记账人并标脏同步；清空回未标注', async () => {
    const row = (await db.expenses.where('ledger_id').equals(L2).toArray()).find((e) => e.merchant === '旧账A')!;
    await updateExpense(row.id, { created_by_name: ' 陈航 ' });
    let after = await db.expenses.get(row.id);
    expect(after?.created_by_name).toBe('陈航');
    expect(after?.cloud_updated_at).toBeUndefined(); // clearSyncTs 标脏，push 上云

    await db.expenses.update(row.id, { cloud_updated_at: '2026-12-24T00:00:00.000Z' });
    await updateExpense(row.id, { created_by_name: '' });
    after = await db.expenses.get(row.id);
    expect(after?.created_by_name).toBeFalsy();
    expect(after?.cloud_updated_at).toBeUndefined();
  });

  it('批量补录只改未标注、已有记账人不误伤、逐条标脏', async () => {
    const creators = await getCreatorNames(L2);
    expect(creators.unlabeledCount).toBe(2);
    expect(creators.names).toEqual(['妻子']);

    const n = await assignCreatorToUnlabeled(L2, '陈航');
    expect(n).toBe(2);
    const rows = await db.expenses.where('ledger_id').equals(L2).toArray();
    const byMerchant = new Map(rows.map((e) => [e.merchant, e]));
    expect(byMerchant.get('旧账A')?.created_by_name).toBe('陈航');
    expect(byMerchant.get('旧账B')?.created_by_name).toBe('陈航');
    expect(byMerchant.get('已有章')?.created_by_name).toBe('妻子');
    expect(byMerchant.get('旧账A')?.cloud_updated_at).toBeUndefined();
    expect(byMerchant.get('旧账B')?.cloud_updated_at).toBeUndefined();
    expect(byMerchant.get('已有章')?.cloud_updated_at).toBe('2026-12-23T00:00:00.000Z'); // 未动不标脏

    // 再补录无未标注 / 空昵称都返回 0
    expect(await assignCreatorToUnlabeled(L2, '妻子')).toBe(0);
    expect(await assignCreatorToUnlabeled(L2, '  ')).toBe(0);
    expect((await getCreatorNames(L2)).unlabeledCount).toBe(0);
  });
});
