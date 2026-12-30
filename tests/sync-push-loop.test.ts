import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { createSyncApi, clearSyncApi, getSyncApi } from '$lib/sync/sync';
import { PullLoop } from '$lib/sync/pull';
import { syncState, restoreSyncOnBoot, syncLogout, syncShareLedger } from '$lib/stores/sync';

beforeEach(async () => {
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
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true })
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
    expect(pushedBodies[0].ledgerIds).toEqual([10]);
    expect(statuses).toEqual(['syncing', 'ok']);

    // 本地应已回写 cloud_pk 与 cloud_updated_at
    const saved = await db.expenses.get(id);
    expect((saved as any)?.cloud_pk).toBe(`expense:${id}:l10`);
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
    expect(JSON.parse(String(init?.body))).toEqual({ ledgerId: 10, targetPhone: '13800000002' });

    syncLogout();
  });
});
