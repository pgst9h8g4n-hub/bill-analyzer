import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { mergeCloudRows } from '$lib/sync/merge';
import { cloudTs } from '$lib/sync/row';
import type { CloudRow } from '$lib/sync/types';

// 造一个云端行（body 是本地行 JSON，updated_at 是云端时间戳）
function cloudRow(overrides: Partial<CloudRow> & { type: CloudRow['type'] }): CloudRow {
  const base: CloudRow = {
    pk: 'x',
    ledger_cloud_id: '',
    biz_key: '1',
    body: JSON.stringify({ id: 1, ledger_id: 1 }),
    updated_at: '2026-01-01T00:00:00.000Z',
    deleted: false,
    ...overrides
  };
  return base;
}

beforeAll(async () => {
  await db.expenses.clear();
});

afterAll(async () => {
  await db.expenses.clear();
});

describe('mergeCloudRows 本地优先', () => {
  it('本地没有的云端行 → 补进来（added）', async () => {
    await db.expenses.clear();
    await db.expenses.put({
      id: 1, user_id: 1, ledger_id: 1, amount_cents: 100, category_id: 1,
      is_refund: false, paid_at: '2026-01-01', created_at: '2026-01-01',
      cloud_pk: 'e:1', cloud_updated_at: '2026-01-01T00:00:00.000Z'
    } as any);
    // 云端一条本地没有的新账
    const r = cloudRow({ type: 'expense', pk: 'e:9', biz_key: '9:l1', body: JSON.stringify({ id: 9, user_id: 1, ledger_id: 1, amount_cents: 500, category_id: 1, is_refund: false, paid_at: '2026-01-05', created_at: '2026-01-05' }), updated_at: '2026-01-05T00:00:00.000Z' });
    const res = await mergeCloudRows([r]);
    expect(res.added).toBe(1);
    expect(await db.expenses.get(9)).toMatchObject({ amount_cents: 500 });
  });

  it('本地更新的行 → 不被云端旧数据覆盖（skipped，本地优先）', async () => {
    await db.expenses.clear();
    // 本地：amount 800，已同步时间戳 2026-02-01（较新）
    await db.expenses.put({
      id: 2, user_id: 1, ledger_id: 1, amount_cents: 800, category_id: 1,
      is_refund: false, paid_at: '2026-01-02', created_at: '2026-01-02',
      cloud_pk: 'e:2', cloud_updated_at: '2026-02-01T00:00:00.000Z'
    } as any);
    // 云端：同一条 e:2，但 updated_at 更早（2026-01-01），amount 是旧值 300
    const r = cloudRow({ type: 'expense', pk: 'e:2', biz_key: '2:l1', body: JSON.stringify({ id: 2, user_id: 1, ledger_id: 1, amount_cents: 300, category_id: 1, is_refund: false, paid_at: '2026-01-02', created_at: '2026-01-02' }), updated_at: '2026-01-01T00:00:00.000Z' });
    const res = await mergeCloudRows([r]);
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(1);
    // 本地 800 保留，没被云端 300 冲掉
    expect((await db.expenses.get(2))!.amount_cents).toBe(800);
  });

  it('本地更旧的行 → 被云端新数据补上（updated）', async () => {
    await db.expenses.clear();
    // 本地：amount 100，已同步时间戳 2026-01-01（较旧）
    await db.expenses.put({
      id: 3, user_id: 1, ledger_id: 1, amount_cents: 100, category_id: 1,
      is_refund: false, paid_at: '2026-01-03', created_at: '2026-01-03',
      cloud_pk: 'e:3', cloud_updated_at: '2026-01-01T00:00:00.000Z'
    } as any);
    // 云端：同一条 e:3，updated_at 更新（2026-03-01），amount 900（对方改过）
    const r = cloudRow({ type: 'expense', pk: 'e:3', biz_key: '3:l1', body: JSON.stringify({ id: 3, user_id: 1, ledger_id: 1, amount_cents: 900, category_id: 1, is_refund: false, paid_at: '2026-01-03', created_at: '2026-01-03' }), updated_at: '2026-03-01T00:00:00.000Z' });
    const res = await mergeCloudRows([r]);
    expect(res.updated).toBe(1);
    expect((await db.expenses.get(3))!.amount_cents).toBe(900); // 对方改动被拉进来了
  });

  it('云端标记删除 + 本地更旧 → 删；本地更新 → 保留（不删）', async () => {
    await db.expenses.clear();
    // 情况A：本地旧（cloud 2026-01-01）→ 应删
    await db.expenses.put({
      id: 4, user_id: 1, ledger_id: 1, amount_cents: 1, category_id: 1,
      is_refund: false, paid_at: '2026-01-04', created_at: '2026-01-04',
      cloud_pk: 'e:4', cloud_updated_at: '2026-01-01T00:00:00.000Z'
    } as any);
    // 情况B：本地新（cloud 2026-07-01）→ 应保留（本地更新，优先）
    await db.expenses.put({
      id: 5, user_id: 1, ledger_id: 1, amount_cents: 1, category_id: 1,
      is_refund: false, paid_at: '2026-01-05', created_at: '2026-01-05',
      cloud_pk: 'e:5', cloud_updated_at: '2026-07-01T00:00:00.000Z'
    } as any);

    // 两条删除标记都在 2026-06-01：比 e:4 本地(01-01)新 → 删；比 e:5 本地(07-01)旧 → 保留
    const delOld = cloudRow({ type: 'expense', pk: 'e:4', biz_key: '4:l1', body: JSON.stringify({}), updated_at: '2026-06-01T00:00:00.000Z', deleted: true });
    const delNew = cloudRow({ type: 'expense', pk: 'e:5', biz_key: '5:l1', body: JSON.stringify({}), updated_at: '2026-06-01T00:00:00.000Z', deleted: true });
    const res = await mergeCloudRows([delOld, delNew]);

    expect(res.deleted).toBe(1); // 只有 e:4 被删
    expect(await db.expenses.get(4)).toBeUndefined(); // 旧的删了
    expect((await db.expenses.get(5))!.amount_cents).toBe(1); // 本地更新的保留（本地优先）
  });

  it('本地从没同步过的删除标记 → 忽略（skipped，不动本地）', async () => {
    await db.expenses.clear();
    // 本地没有 e:99
    const r = cloudRow({ type: 'expense', pk: 'e:99', biz_key: '99:l1', body: JSON.stringify({}), updated_at: '2026-06-01T00:00:00.000Z', deleted: true });
    const res = await mergeCloudRows([r]);
    expect(res.deleted).toBe(0);
    expect(res.skipped).toBe(1);
    expect(await db.expenses.get(99)).toBeUndefined();
  });

  it('cloudTs 能正确处理带 toISOString 的对象（OracleJSDate 模拟）', () => {
    // 模拟 Oracle 经转发服务返回的 updated_at：JSON 解析后仍带 toISOString 方法的对象
    const oracleJSDateLike = { toISOString: () => '2026-03-01T00:00:00.000Z' };
    const r: CloudRow = cloudRow({
      type: 'expense',
      pk: 'e:obj',
      biz_key: 'obj:l1',
      body: JSON.stringify({ id: 1, ledger_id: 1 }),
      // 直接传对象，模拟 JSON 解析后字段仍是带方法对象的情况
      updated_at: oracleJSDateLike as unknown as string,
    });
    const ts = cloudTs(r);
    expect(ts).toBe(Date.parse('2026-03-01T00:00:00.000Z'));
  });

  it('cloudTs 对 ISO 字符串输入仍正常', () => {
    const r: CloudRow = cloudRow({
      type: 'expense',
      pk: 'e:str',
      biz_key: 'str:l1',
      body: JSON.stringify({ id: 1, ledger_id: 1 }),
      updated_at: '2026-05-01T12:00:00.000Z',
    });
    const ts = cloudTs(r);
    expect(ts).toBe(Date.parse('2026-05-01T12:00:00.000Z'));
  });
});
