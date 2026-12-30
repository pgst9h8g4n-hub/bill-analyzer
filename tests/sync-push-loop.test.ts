import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { createSyncApi, clearSyncApi, getSyncApi } from '$lib/sync/sync';
import { PullLoop } from '$lib/sync/pull';
import { syncState, restoreSyncOnBoot, syncLogout, syncShareLedger } from '$lib/stores/sync';

beforeEach(async () => {
  await db.tombstones.clear();
  await db.expenses.clear();
  await db.budgets.clear();
  await db.categories.clear();
  await db.members.clear();
  await db.ledgers.clear();
  clearSyncApi();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSyncApi();
});

describe('云同步前端核心修复验证', () => {
  it('pushLocal 正确读取复数表并回写 cloud_pk / cloud_updated_at，避免重复推送', async () => {
    const ledgerCloudId = '11111111-1111-4111-8111-111111111111';
    await db.ledgers.put({
      id: 10, name: '日常账本', created_by: 1, code: 'ABC123',
      created_at: '2026-10-10T10:00:00.000Z', cloud_ledger_id: ledgerCloudId,
      cloud_pk: 'ledger:22222222-2222-4222-8222-222222222222',
      cloud_updated_at: '2026-10-10T10:00:00.000Z'
    } as any);
    const id = await db.expenses.add({
      user_id: 1,
      ledger_id: 10,
      amount_cents: 3850,
      category_id: 1,
      is_refund: false,
      paid_at: '2026-10-10',
      created_at: '2026-10-10T10:00:00.000Z'
    } as any);

    const pushedBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      pushedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      const body = JSON.parse(String(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          n: body.rows.length,
          acceptedPks: body.rows.map((r: any) => r.pk),
          rejectedPks: []
        })
      };
    }));

    const statuses: string[] = [];
    const api = createSyncApi({
      pushUrl: 'https://sync.example.com/push',
      pullUrl: 'https://sync.example.com/pull',
      myPersonId: 'p1',
      sharedLedgerIds: [10],
      token: 'tok-1',
      onStatusChange: (s) => statuses.push(s)
    });

    const firstCount = await api.pushLocal();
    expect(firstCount).toBe(1);
    expect(pushedBodies).toHaveLength(1);
    expect(pushedBodies[0].rows[0].type).toBe('expense');
    expect(pushedBodies[0].cloudLedgerIds).toEqual([ledgerCloudId]);
    expect(pushedBodies[0].rows[0].ledger_cloud_id).toBe(ledgerCloudId);
    expect(statuses).toEqual(['syncing', 'ok']);

    // 本地应已回写 cloud_pk 与 cloud_updated_at
    const saved = await db.expenses.get(id);
    expect((saved as any)?.cloud_pk).toMatch(/^expense:[0-9a-f-]{36}$/);
    expect((saved as any)?.cloud_updated_at).toBeTruthy();

    // 二次推送应跳过已同步行，不再重复上云
    const secondCount = await api.pushLocal();
    expect(secondCount).toBe(0);
    expect(pushedBodies).toHaveLength(1);
  });

  it('PullLoop 切后台暂停后，切回前台能自动恢复拉取（不注销监听）', async () => {
    const listeners = new Map<string, Set<() => void>>();
    let visibilityState: 'visible' | 'hidden' = 'visible';

    const fakeDoc = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(evt: string, fn: () => void) {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt)!.add(fn);
      },
      removeEventListener(evt: string, fn: () => void) {
        listeners.get(evt)?.delete(fn);
      }
    };
    const fakeWin = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWin);

    let fetchCount = 0;
    const loop = new PullLoop({
      fetcher: async () => {
        fetchCount++;
        return [];
      },
      intervalMs: 60_000
    });

    loop.start();
    // start() 立即拉取第 1 次
    await Promise.resolve();
    expect(fetchCount).toBe(1);

    // 模拟锁屏/切后台
    visibilityState = 'hidden';
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    // 监听必须仍然存在
    expect(listeners.get('visibilitychange')?.size).toBe(1);

    // 模拟切回前台：应立刻触发第 2 次拉取
    visibilityState = 'visible';
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    await Promise.resolve();
    expect(fetchCount).toBe(2);

    // 彻底 stop() 才移除监听
    loop.stop();
    expect(listeners.get('visibilitychange')?.size).toBe(0);
  });

  it('restoreSyncOnBoot 在已登录时幂等恢复，未登录时保持 no-op', () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ rows: [] })
    })));

    // 未登录：no-op
    syncLogout();
    expect(restoreSyncOnBoot([1])).toBe(false);
    expect(getSyncApi()).toBeNull();

    // 模拟本地已有登录态（重开 App）
    syncState.set({
      baseUrl: 'https://sync.example.com',
      phone: '13800138000',
      personId: 'p1',
      token: 'tok-abc',
      loggedIn: true,
      status: 'idle',
      lastSyncAt: '',
      lastError: ''
    });

    expect(restoreSyncOnBoot([1])).toBe(true);
    const firstApi = getSyncApi();
    expect(firstApi).not.toBeNull();

    // 再次调用应幂等，不重复创建新实例
    expect(restoreSyncOnBoot([1])).toBe(true);
    expect(getSyncApi()).toBe(firstApi);

    syncLogout();
    expect(getSyncApi()).toBeNull();
  });

  it('syncShareLedger 携带 token 请求 /share 并正确处理响应与报错', async () => {
    syncLogout();
    const unlogged = await syncShareLedger(10, '13800000002');
    expect(unlogged.ok).toBe(false);

    syncState.set({
      baseUrl: 'https://sync.example.com',
      phone: '13800000001',
      personId: 'p1',
      token: 'tok-share',
      loggedIn: true,
      status: 'ok',
      lastSyncAt: '',
      lastError: ''
    });

    const ledgerCloudId = '33333333-3333-4333-8333-333333333333';
    await db.ledgers.put({
      id: 10, name: '日常账本', created_by: 1, code: 'ABC123',
      created_at: '2026-10-10T10:00:00.000Z', cloud_ledger_id: ledgerCloudId,
      cloud_pk: 'ledger:44444444-4444-4444-8444-444444444444',
      cloud_updated_at: '2026-10-10T10:00:00.000Z'
    } as any);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const okRes = await syncShareLedger(10, '13800000002');
    expect(okRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://sync.example.com/share');
    expect((init?.headers as Record<string, string>)['x-token']).toBe('tok-share');
    expect(JSON.parse(String(init?.body))).toEqual({ ledgerCloudId, targetPhone: '13800000002' });

    syncLogout();
  });

  it('修改清脏标记重新推送、删除写墓碑并同步', async () => {
    const { updateExpense, deleteExpense } = await import('$lib/db/expenses');
    const ledgerCloudId = '55555555-5555-4555-8555-555555555555';
    await db.ledgers.put({
      id: 10, name: '日常账本', created_by: 1, code: 'ABC123',
      created_at: '2026-10-10T10:00:00.000Z', cloud_ledger_id: ledgerCloudId,
      cloud_pk: 'ledger:66666666-6666-4666-8666-666666666666',
      cloud_updated_at: '2026-10-10T10:00:00.000Z'
    } as any);
    const id = await db.expenses.add({
      user_id: 1, ledger_id: 10, amount_cents: 1000, category_id: 1,
      is_refund: false, paid_at: '2026-10-10', created_at: '2026-10-10T10:00:00.000Z',
      cloud_pk: 'expense:77777777-7777-4777-8777-777777777777',
      cloud_updated_at: '2026-10-10T10:00:00.000Z'
    } as any);

    const pushed: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      pushed.push(body);
      return {
        ok: true, status: 200,
        json: async () => ({ n: body.rows.length, acceptedPks: body.rows.map((r: any) => r.pk), rejectedPks: [] })
      };
    }));
    const api = createSyncApi({
      pushUrl: 'https://sync.example.com/push',
      pullUrl: 'https://sync.example.com/pull',
      token: 'tok'
    });

    // 已同步行改金额 → 标脏 → 重新推送同一 UUID pk
    await updateExpense(id, { amount: '20.00' });
    expect((await db.expenses.get(id) as any)?.cloud_updated_at).toBeUndefined();
    expect(await api.pushLocal()).toBe(1);
    expect(pushed[0].rows[0].pk).toBe('expense:77777777-7777-4777-8777-777777777777');
    expect(JSON.parse(pushed[0].rows[0].body).amount_cents).toBe(2000);
    expect((await db.expenses.get(id) as any)?.cloud_updated_at).toBeTruthy();

    // 删除 → 写墓碑 → 推送 deleted 行 → 墓碑清除
    await deleteExpense(id);
    expect(await db.expenses.get(id)).toBeUndefined();
    expect(await db.tombstones.count()).toBe(1);
    expect(await api.pushLocal()).toBe(1);
    const tombBatch = pushed[pushed.length - 1];
    expect(tombBatch.rows[0].deleted).toBe(true);
    expect(tombBatch.rows[0].pk).toBe('expense:77777777-7777-4777-8777-777777777777');
    expect(tombBatch.rows[0].ledger_cloud_id).toBe(ledgerCloudId);
    expect(await db.tombstones.count()).toBe(0);
  });

  it('ensurePk 生成全局唯一 UUID，旧小整数键换新', async () => {
    const { ensurePk } = await import('$lib/sync/row');
    const a = ensurePk('expense', { id: 1, ledger_id: 1 } as any);
    const b = ensurePk('expense', { id: 1, ledger_id: 1 } as any);
    expect(a).toMatch(/^expense:[0-9a-f-]{36}$/);
    expect(a).not.toBe(b); // 两台手机本地 id 相同也不碰撞
    const legacy = ensurePk('expense', { id: 5, ledger_id: 1, cloud_pk: 'expense:5:l1' } as any);
    expect(legacy).not.toBe('expense:5:l1');
    expect(legacy).toMatch(/^expense:[0-9a-f-]{36}$/);
    const keep = ensurePk('expense', { id: 5, cloud_pk: a } as any);
    expect(keep).toBe(a);
  });
});
