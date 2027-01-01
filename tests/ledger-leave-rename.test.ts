import { beforeEach, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { leaveLedger, joinLedger, getUserLedgers, updateLedgerName } from '$lib/db/ledgers';
import { getLeftLedgerCloudIds } from '$lib/sync/left-ledgers';
import { mergeCloudRows } from '$lib/sync/merge';
import { createExpense, updateExpense, getPaymentAccountSuggestions } from '$lib/db/expenses';
import type { CloudRow } from '$lib/sync/types';

const CLOUD_ID = '11111111-2222-4333-8444-555555555555';

async function seedLedger(role: 'admin' | 'member') {
  await db.ledgers.put({
    id: 1, name: '我家', created_by: 9, code: 'ABC123',
    created_at: '2026-01-01', cloud_ledger_id: CLOUD_ID,
    cloud_pk: 'ledger:11111111-2222-4333-8444-555555555555',
    cloud_updated_at: '2026-01-01T00:00:00.000Z'
  } as any);
  await db.members.put({ ledger_id: 1, user_id: 1, role, joined_at: '2026-01-01' } as any);
}

beforeEach(async () => {
  await Promise.all([
    db.ledgers.clear(), db.members.clear(), db.expenses.clear(),
    db.categories.clear(), db.settings.clear()
  ]);
});

describe('退出账本（真退出 + 黑名单防拉回）', () => {
  it('member 身份可退出：成员关系移除、列表不再显示、数据不删、记入黑名单', async () => {
    await seedLedger('member');
    await db.expenses.put({
      id: 1, user_id: 1, ledger_id: 1, amount_cents: 100, category_id: 1,
      is_refund: false, paid_at: '2026-01-01', created_at: '2026-01-01'
    } as any);

    await leaveLedger(1, 1);

    expect(await getUserLedgers(1)).toEqual([]);
    expect(await db.ledgers.get(1)).toBeTruthy(); // 账本数据不删
    expect(await db.expenses.count()).toBe(1); // 账单不删
    expect(await getLeftLedgerCloudIds(1)).toEqual(new Set([CLOUD_ID]));
  });

  it('admin 退出自己的账本也只退自己', async () => {
    await seedLedger('admin');
    await leaveLedger(1, 1);
    expect(await getUserLedgers(1)).toEqual([]);
    expect(await db.ledgers.get(1)).toBeTruthy();
  });

  it('退出后 merge 跳过该账本整账本行，不会拉回来', async () => {
    await seedLedger('member');
    await leaveLedger(1, 1);

    const ledgerRow: CloudRow = {
      pk: 'ledger:11111111-2222-4333-8444-555555555555', type: 'ledger',
      biz_key: CLOUD_ID, ledger_cloud_id: CLOUD_ID,
      body: JSON.stringify({ id: 1, name: '我家新名', created_by: 9, code: 'ABC123', created_at: '2026-01-01', cloud_ledger_id: CLOUD_ID }),
      updated_at: '2026-02-01T00:00:00.000Z', deleted: false
    };
    const expenseRow: CloudRow = {
      pk: 'expense:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'expense',
      biz_key: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', ledger_cloud_id: CLOUD_ID,
      body: JSON.stringify({ id: 5, user_id: 9, ledger_id: 1, amount_cents: 500, category_id: 1, is_refund: false, paid_at: '2026-02-01', created_at: '2026-02-01' }),
      updated_at: '2026-02-01T00:00:00.000Z', deleted: false
    };

    const res = await mergeCloudRows([ledgerRow, expenseRow], 1);
    expect(res.skipped).toBe(2);
    expect(res.added + res.updated).toBe(0);
    expect((await db.ledgers.get(1))?.name).toBe('我家'); // 未被云端新名覆盖
    expect(await getUserLedgers(1)).toEqual([]); // member 没被补回来
  });

  it('重新用邀请码加入清除黑名单', async () => {
    await seedLedger('member');
    await leaveLedger(1, 1);
    expect((await getLeftLedgerCloudIds(1)).size).toBe(1);

    const r = await joinLedger(1, 'ABC123');
    expect(r.success).toBe(true);
    expect((await getLeftLedgerCloudIds(1)).size).toBe(0);
    expect((await getUserLedgers(1)).length).toBe(1);
  });
});

describe('账本重命名', () => {
  it('member 身份可改名（同步账本不再被 admin 权限拦），并标脏待上云', async () => {
    await seedLedger('member');
    await updateLedgerName(1, 1, '  家庭账本  ');
    const ledger = await db.ledgers.get(1);
    expect(ledger?.name).toBe('家庭账本');
    expect(ledger?.cloud_updated_at).toBeUndefined(); // clearSyncTs 标脏，push 上云
  });

  it('空名/超长/非成员给出明确错误', async () => {
    await seedLedger('member');
    await expect(updateLedgerName(1, 1, '   ')).rejects.toThrow('账本名称不能为空');
    await expect(updateLedgerName(1, 1, '字'.repeat(21))).rejects.toThrow('最多 20 个字');
    await expect(updateLedgerName(1, 2, '新名')).rejects.toThrow('你不在这个账本中');
    expect((await db.ledgers.get(1))?.name).toBe('我家');
  });
});

describe('支付账户字段', () => {
  it('创建/编辑保存 payment_account，空串清除，建议列表历史优先去重+常用项', async () => {
    await createExpense(1, {
      userId: 1, amount: '10', date: '2026-01-01', categoryId: 1,
      merchant: '面馆', payment_account: ' 招行卡·尾号1234 ', isRefund: false
    });
    await createExpense(1, {
      userId: 1, amount: '20', date: '2026-01-02', categoryId: 1,
      merchant: '超市', payment_account: '微信支付', isRefund: false
    });
    const rows = await db.expenses.toArray();
    expect(rows[0].payment_account).toBe('招行卡·尾号1234');

    await updateExpense(rows[0].id, { payment_account: '' });
    expect((await db.expenses.get(rows[0].id))?.payment_account).toBeUndefined();

    const suggestions = await getPaymentAccountSuggestions(1);
    expect(suggestions[0]).toBe('微信支付'); // 历史最近用过在前
    expect(suggestions).toContain('支付宝');
    expect(suggestions).toContain('现金');
    expect(new Set(suggestions).size).toBe(suggestions.length);
  });
});
