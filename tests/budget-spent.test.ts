import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { getCurrentMonthSpending, getCategorySpending, getCategoryBudgetStatus, saveBudget } from '$lib/db/budget';
import { getBudgetVsActual } from '$lib/db/stats';
import { spentCents } from '$lib/db/expense-math';

const L = 77;
function exp(over: Record<string, unknown>) {
  return {
    user_id: 1, ledger_id: L, amount_cents: 0, category_id: 1,
    is_refund: false, paid_at: '2027-01-15T12:00:00', created_at: '2027-01-15T12:00:00',
    direction: 'expense', subType: 'consumption', ...over
  } as any;
}

beforeAll(async () => {
  await db.expenses.where('ledger_id').equals(L).delete();
  await db.budgets.where('ledger_id').equals(L).delete();
});
afterAll(async () => {
  await db.expenses.where('ledger_id').equals(L).delete();
  await db.budgets.where('ledger_id').equals(L).delete();
});

describe('预算已花口径：消费记负、退款冲减', () => {
  it('spentCents：消费100 + 退款30 → 已花70', () => {
    const list = [
      exp({ amount_cents: 10000 }),
      exp({ amount_cents: 3000, direction: 'neutral', subType: 'refund', is_refund: true })
    ];
    expect(spentCents(list)).toBe(7000);
  });

  it('spentCents：纯消费已花为正；净退款超过消费保底 0；收入/转账不计', () => {
    expect(spentCents([exp({ amount_cents: 5000 })])).toBe(5000);
    expect(spentCents([
      exp({ amount_cents: 1000 }),
      exp({ amount_cents: 3000, direction: 'neutral', subType: 'refund' })
    ])).toBe(0);
    expect(spentCents([
      exp({ amount_cents: 5000 }),
      exp({ amount_cents: 9000, direction: 'income' }),
      exp({ amount_cents: 9000, direction: 'neutral', subType: 'transfer' })
    ])).toBe(5000);
  });

  it('getCurrentMonthSpending / getCategorySpending：退款冲减而非叠加', async () => {
    await db.expenses.bulkAdd([
      exp({ amount_cents: 10000, category_id: 1 }),
      exp({ amount_cents: 3000, category_id: 1, direction: 'neutral', subType: 'refund', is_refund: true }),
      exp({ amount_cents: 2000, category_id: 2 })
    ]);
    expect(await getCurrentMonthSpending(L, '2027-01')).toBe(9000);
    expect(await getCategorySpending(L, '2027-01', 1)).toBe(7000);
    expect(await getCategorySpending(L, '2027-01', 2)).toBe(2000);
    // 剩余 = 预算 - 已花，花得越多剩余越少
    const remaining = 20000 - (await getCurrentMonthSpending(L, '2027-01'));
    expect(remaining).toBe(11000);
  });

  it('getCategoryBudgetStatus / getBudgetVsActual 同口径', async () => {
    await saveBudget(L, { month: '2027-01', limitCents: 6000, categoryId: 1 });
    await saveBudget(L, { month: '2027-01', limitCents: 20000, categoryId: null });
    const st = await getCategoryBudgetStatus(L, '2027-01', 1);
    expect(st.spent).toBe(7000);
    expect(st.over).toBe(true);
    const rows = await getBudgetVsActual(L, '2027-01');
    expect(rows.find(r => r.categoryId === 1)?.actual).toBe(7000);
    expect(rows.find(r => r.categoryId === null)?.actual).toBe(9000);
  });
});
