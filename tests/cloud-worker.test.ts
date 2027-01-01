import { describe, it, expect, beforeEach } from 'vitest';
import { handleRequest, type D1Database, type D1PreparedStatement, type Env } from '../cloud-sync-worker/src/index';

// 轻量内存版 D1 模拟器：完整覆盖 schema.sql 的 4 张表与核心 SQL 语义
class MemoryD1 implements D1Database {
  private seq = 1;
  private people: Array<{ id: number; phone: string; display_name: string; password_hash: string; created_at: string }> = [];
  private sessions: Array<{ token: string; person_id: number; expires_at: string; created_at: string }> = [];
  private access: Array<{ person_id: number; ledger_id: string; granted_at: string }> = [];
  private ocrConfigs: Array<{ person_id: number; config: string; updated_at: string }> = [];
  private ocrUsage: Array<{ person_id: number; period: string; version: string; count: number }> = [];
  private attempts: Array<{ phone: string; failed_count: number; window_start: string; locked_until: string }> = [];
  private rows: Array<{
    pk: string;
    type: string;
    ledger_id: string;
    biz_key: string;
    body: string;
    updated_at: string;
    deleted: number;
    owner_person_id: number;
  }> = [];

  prepare(sql: string): D1PreparedStatement {
    const db = this;
    let params: unknown[] = [];
    const norm = sql.replace(/\s+/g, ' ').trim();

    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        params = values;
        return stmt;
      },
      async first<T = Record<string, unknown>>() {
        const res = await stmt.all<T>();
        return res.results[0] ?? null;
      },
      async all<T = Record<string, unknown>>() {
        if (norm.startsWith('SELECT id, password_hash FROM people WHERE phone = ?')) {
          const found = db.people.filter((p) => p.phone === params[0]);
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT id FROM people WHERE phone = ?')) {
          const found = db.people.filter((p) => p.phone === params[0]).map((p) => ({ id: p.id }));
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT person_id, expires_at FROM sync_sessions WHERE token = ?')) {
          const found = db.sessions.filter((s) => s.token === params[0]);
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT failed_count, window_start, locked_until FROM login_attempts WHERE phone = ?')) {
          const found = db.attempts.filter((a) => a.phone === params[0]);
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT ledger_id FROM ledger_access WHERE person_id = ?')) {
          const found = db.access.filter((a) => a.person_id === Number(params[0])).map((a) => ({ ledger_id: a.ledger_id }));
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT 1 AS ok FROM ledger_access WHERE person_id = ? AND ledger_id = ?')) {
          const ok = db.access.some((a) => a.person_id === Number(params[0]) && a.ledger_id === String(params[1]));
          return { results: (ok ? [{ ok: 1 }] : []) as unknown as T[] };
        }
        if (norm.startsWith('SELECT person_id FROM ledger_access WHERE ledger_id = ?')) {
          const found = db.access.filter((a) => a.ledger_id === String(params[0])).map((a) => ({ person_id: a.person_id }));
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT pk, type, biz_key, ledger_id, body, updated_at, deleted FROM sync_rows')) {
          const since = String(params[params.length - 1] ?? '');
          const ledgerIds = params.slice(0, -1).map(String);
          const matched = db.rows
            .filter((r) => ledgerIds.includes(r.ledger_id) && r.updated_at > since)
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
          return { results: matched as unknown as T[] };
        }
        if (norm.startsWith('SELECT config, updated_at FROM ocr_configs WHERE person_id = ?')) {
          const found = db.ocrConfigs.filter((c) => c.person_id === Number(params[0]));
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT count FROM ocr_usage WHERE person_id = ? AND period = ? AND version = ?')) {
          const found = db.ocrUsage
            .filter((u) => u.person_id === Number(params[0]) && u.period === String(params[1]) && u.version === String(params[2]))
            .map((u) => ({ count: u.count }));
          return { results: found as unknown as T[] };
        }
        throw new Error(`Unsupported SELECT SQL in MemoryD1: ${norm}`);
      },
      async run() {
        if (norm.startsWith('INSERT INTO people')) {
          const id = db.seq++;
          db.people.push({
            id,
            phone: String(params[0]),
            display_name: String(params[1]),
            password_hash: String(params[2]),
            created_at: String(params[3])
          });
          return { success: true, meta: { last_row_id: id, changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO sync_sessions')) {
          db.sessions.push({
            token: String(params[0]),
            person_id: Number(params[1]),
            expires_at: String(params[2]),
            created_at: String(params[3])
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('DELETE FROM sync_sessions WHERE token = ?')) {
          db.sessions = db.sessions.filter((s) => s.token !== params[0]);
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO login_attempts')) {
          const item = {
            phone: String(params[0]),
            failed_count: Number(params[1]),
            window_start: String(params[2]),
            locked_until: String(params[3])
          };
          const idx = db.attempts.findIndex((a) => a.phone === item.phone);
          if (idx >= 0) db.attempts[idx] = item; else db.attempts.push(item);
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('DELETE FROM login_attempts WHERE phone = ?')) {
          db.attempts = db.attempts.filter((a) => a.phone !== params[0]);
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT OR IGNORE INTO ledger_access')) {
          const person_id = Number(params[0]);
          const ledger_id = String(params[1]);
          if (!db.access.some((a) => a.person_id === person_id && a.ledger_id === ledger_id)) {
            db.access.push({ person_id, ledger_id, granted_at: String(params[2]) });
          }
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO sync_rows')) {
          const item = {
            pk: String(params[0]),
            type: String(params[1]),
            ledger_id: String(params[2]),
            biz_key: String(params[3]),
            body: String(params[4]),
            updated_at: String(params[5]),
            deleted: Number(params[6]),
            owner_person_id: Number(params[7])
          };
          const idx = db.rows.findIndex((r) => r.pk === item.pk);
          if (idx >= 0) {
            // ON CONFLICT ... WHERE excluded.updated_at > sync_rows.updated_at
            //   AND sync_rows.ledger_id = excluded.ledger_id
            const old = db.rows[idx];
            if (!(item.updated_at > old.updated_at) || old.ledger_id !== item.ledger_id) {
              return { success: true, meta: { changes: 0 } };
            }
            db.rows[idx] = { ...old, ...item, ledger_id: old.ledger_id, owner_person_id: old.owner_person_id };
          } else {
            db.rows.push(item);
          }
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO ocr_configs')) {
          const item = { person_id: Number(params[0]), config: String(params[1]), updated_at: String(params[2]) };
          const idx = db.ocrConfigs.findIndex((c) => c.person_id === item.person_id);
          if (idx >= 0) db.ocrConfigs[idx] = item; else db.ocrConfigs.push(item);
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO ocr_usage')) {
          const person_id = Number(params[0]);
          const period = String(params[1]);
          const version = String(params[2]);
          const delta = Number(params[3]);
          const idx = db.ocrUsage.findIndex((u) => u.person_id === person_id && u.period === period && u.version === version);
          if (idx < 0) {
            db.ocrUsage.push({ person_id, period, version, count: delta });
            return { success: true, meta: { changes: 1 } };
          }
          // ON CONFLICT ... WHERE ocr_usage.count = 0（补报 base=0 乐观锁）时 count>0 不更新
          if (norm.includes('WHERE ocr_usage.count = 0') && db.ocrUsage[idx].count !== 0) {
            return { success: true, meta: { changes: 0 } };
          }
          db.ocrUsage[idx].count += delta;
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('UPDATE ocr_usage SET count = count + ?')) {
          // 补报乐观锁：WHERE person_id/period/version 且 count = base
          const delta = Number(params[0]);
          const idx = db.ocrUsage.findIndex((u) =>
            u.person_id === Number(params[1]) && u.period === String(params[2]) &&
            u.version === String(params[3]) && u.count === Number(params[4]));
          if (idx < 0) return { success: true, meta: { changes: 0 } };
          db.ocrUsage[idx].count += delta;
          return { success: true, meta: { changes: 1 } };
        }
        throw new Error(`Unsupported RUN SQL in MemoryD1: ${norm}`);
      }
    };
    return stmt;
  }
}

let env: Env;

beforeEach(() => {
  env = { DB: new MemoryD1() };
});

async function call(path: string, init: RequestInit = {}) {
  const req = new Request(`https://sync.example.com${path}`, init);
  const resp = await handleRequest(req, env);
  const data = resp.status === 204 ? null : await resp.json();
  return { status: resp.status, headers: resp.headers, data };
}

describe('Cloudflare Workers 云同步端到端测试', () => {
  it('健康检查与 CORS 预检正常', async () => {
    const pre = await call('/push', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('https://jizhang.chdev.dpdns.org');

    const health = await call('/health', { method: 'GET' });
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
  });

  it('注册登录、密码校验与无 Token 拦截', async () => {
    // 首次登录自动注册
    const r1 = await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'secret-123' })
    });
    expect(r1.status).toBe(200);
    expect(r1.data.personId).toBeTruthy();
    expect(r1.data.token).toBeTruthy();

    // 密码错误拦截
    const bad = await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'wrong-pass' })
    });
    expect(bad.status).toBe(401);

    // 未带 token 拉取被拦截（不再允许仅靠 personId 绕过鉴权）
    const unauth = await call(`/pull?personId=${r1.data.personId}`, { method: 'GET' });
    expect(unauth.status).toBe(401);
  });

  it('推送、增量拉取、跨人隔离与共享账本互看', async () => {
    const a = (await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'pass-a-123' })
    })).data;
    const b = (await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000002', password: 'pass-b-123' })
    })).data;

    const ledgerCloudId = '11111111-1111-4111-8111-111111111111';
    const expensePk = 'expense:22222222-2222-4222-8222-222222222222';
    // 手机 A 先推 ledger 行认领建账本，再推消费
    const pushRes = await call('/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': a.token },
      body: JSON.stringify({
        cloudLedgerIds: [ledgerCloudId],
        rows: [
          {
            pk: 'ledger:33333333-3333-4333-8333-333333333333',
            type: 'ledger',
            biz_key: '33333333-3333-4333-8333-333333333333',
            ledger_cloud_id: ledgerCloudId,
            body: JSON.stringify({ id: 10, name: '日常账本', cloud_ledger_id: ledgerCloudId }),
            updated_at: '2026-10-10T11:59:00.000Z',
            deleted: false
          },
          {
            pk: expensePk,
            type: 'expense',
            biz_key: '22222222-2222-4222-8222-222222222222',
            ledger_cloud_id: ledgerCloudId,
            body: JSON.stringify({ id: 1, ledger_id: 10, amount_cents: 6600, merchant: '火锅', cloud_ledger_id: ledgerCloudId }),
            updated_at: '2026-10-10T12:00:00.000Z',
            deleted: false
          }
        ]
      })
    });
    expect(pushRes.status).toBe(200);
    expect(pushRes.data.n).toBe(2);
    expect(pushRes.data.rejectedPks).toEqual([]);

    // 共享前：手机 B 拉不到手机 A 的账本（分人隔离生效）
    const bPullBefore = await call('/pull', { headers: { 'x-token': b.token } });
    expect(bPullBefore.status).toBe(200);
    expect(bPullBefore.data.rows).toHaveLength(0);

    // 手机 A 将账本共享给手机 B
    const shareRes = await call('/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': a.token },
      body: JSON.stringify({ ledgerCloudId, targetPhone: '13800000002' })
    });
    expect(shareRes.status).toBe(200);

    // 共享后：手机 B 拉到账本行 + 消费行
    const bPullAfter = await call('/pull', { headers: { 'x-token': b.token } });
    expect(bPullAfter.status).toBe(200);
    expect(bPullAfter.data.rows).toHaveLength(2);
    expect(bPullAfter.data.rows.map((r: any) => r.pk)).toContain(expensePk);
    expect(bPullAfter.data.rows[0].ledger_cloud_id).toBe(ledgerCloudId);

    // 带 since 增量拉取：没有更新的行时返回空数组
    const bPullInc = await call('/pull?since=2026-10-10T12:00:00.000Z', {
      headers: { 'x-token': b.token }
    });
    expect(bPullInc.status).toBe(200);
    expect(bPullInc.data.rows).toHaveLength(0);
  });

  it('越权拒绝：自助授权与写他人账本都被拒', async () => {
    const a = (await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'pass-a-123' })
    })).data;
    const attacker = (await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000009', password: 'attacker-123' })
    })).data;

    const ledgerCloudId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // A 建账本
    await call('/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': a.token },
      body: JSON.stringify({
        rows: [{
          pk: 'ledger:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', type: 'ledger',
          ledger_cloud_id: ledgerCloudId,
          body: JSON.stringify({ id: 1, cloud_ledger_id: ledgerCloudId }),
          updated_at: '2026-10-10T12:00:00.000Z', deleted: false
        }]
      })
    });

    // 攻击者自报 cloudLedgerIds + 直接写 A 的账本 → 拒绝，且拉不到数据
    const evil = await call('/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': attacker.token },
      body: JSON.stringify({
        cloudLedgerIds: [ledgerCloudId],
        rows: [{
          pk: 'expense:cccccccc-cccc-4ccc-8ccc-cccccccccccc', type: 'expense',
          ledger_cloud_id: ledgerCloudId,
          body: JSON.stringify({ id: 1, amount_cents: 1, cloud_ledger_id: ledgerCloudId }),
          updated_at: '2026-10-10T13:00:00.000Z', deleted: false
        }]
      })
    });
    expect(evil.data.n).toBe(0);
    expect(evil.data.rejectedPks).toHaveLength(1);
    const evilPull = await call('/pull', { headers: { 'x-token': attacker.token } });
    expect(evilPull.data.rows).toHaveLength(0);

    // 攻击者冒充认领已存在的账本 → 拒绝
    const claim = await call('/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': attacker.token },
      body: JSON.stringify({
        rows: [{
          pk: 'ledger:dddddddd-dddd-4ddd-8ddd-dddddddddddd', type: 'ledger',
          ledger_cloud_id: ledgerCloudId,
          body: JSON.stringify({ id: 1, cloud_ledger_id: ledgerCloudId }),
          updated_at: '2026-10-10T13:00:00.000Z', deleted: false
        }]
      })
    });
    expect(claim.data.n).toBe(0);

    // 攻击者共享 A 的账本给自己 → 403
    const share = await call('/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': attacker.token },
      body: JSON.stringify({ ledgerCloudId, targetPhone: '13800000009' })
    });
    expect(share.status).toBe(403);
  });

  it('ID 不碰撞：两用户本地 id 相同、UUID 不同，数据互不串', async () => {
    const mk = async (phone: string) => (await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, password: 'password-123' })
    })).data;
    const a = await mk('13800000001');
    const b = await mk('13800000002');
    const ledgerA = '11111111-aaaa-4111-8111-111111111111';
    const ledgerB = '22222222-bbbb-4222-8222-222222222222';
    const pushOwn = (token: string, ledgerCloudId: string, pkSuffix: string, merchant: string) =>
      call('/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-token': token },
        body: JSON.stringify({
          rows: [
            {
              pk: `ledger:${pkSuffix}`, type: 'ledger', ledger_cloud_id: ledgerCloudId,
              body: JSON.stringify({ id: 1, cloud_ledger_id: ledgerCloudId }),
              updated_at: '2026-10-10T12:00:00.000Z', deleted: false
            },
            {
              pk: `expense:${pkSuffix}`, type: 'expense', ledger_cloud_id: ledgerCloudId,
              body: JSON.stringify({ id: 1, ledger_id: 1, amount_cents: 100, merchant, cloud_ledger_id: ledgerCloudId }),
              updated_at: '2026-10-10T12:01:00.000Z', deleted: false
            }
          ]
        })
      });
    // 两人本地账本 id 都是 1、消费 id 都是 1
    expect((await pushOwn(a.token, ledgerA, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'A的火锅')).data.n).toBe(2);
    expect((await pushOwn(b.token, ledgerB, 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'B的火锅')).data.n).toBe(2);

    const aRows = (await call('/pull', { headers: { 'x-token': a.token } })).data.rows;
    const bRows = (await call('/pull', { headers: { 'x-token': b.token } })).data.rows;
    expect(aRows).toHaveLength(2);
    expect(bRows).toHaveLength(2);
    expect(JSON.stringify(aRows)).toContain('A的火锅');
    expect(JSON.stringify(aRows)).not.toContain('B的火锅');
    expect(JSON.stringify(bRows)).toContain('B的火锅');
  });

  it('旧 updated_at 不覆盖云端较新版本', async () => {
    const a = (await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'pass-a-123' })
    })).data;
    const ledgerCloudId = '99999999-9999-4999-8999-999999999999';
    const pk = 'expense:88888888-8888-4888-8888-888888888888';
    const push = (updatedAt: string, amount: number, type = 'expense', rowPk = pk) =>
      call('/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-token': a.token },
        body: JSON.stringify({
          rows: [{
            pk: rowPk, type, ledger_cloud_id: ledgerCloudId,
            body: JSON.stringify({ id: 1, amount_cents: amount, cloud_ledger_id: ledgerCloudId }),
            updated_at: updatedAt, deleted: false
          }]
        })
      });
    await push('2026-10-10T12:00:00.000Z', 0, 'ledger', 'ledger:77777777-7777-4777-8777-777777777777');
    expect((await push('2026-10-10T12:02:00.000Z', 900)).data.n).toBe(1);
    // 旧时间戳重推旧金额 → 被拒
    const stale = await push('2026-10-10T12:01:00.000Z', 100);
    expect(stale.data.n).toBe(0);
    expect(stale.data.rejectedPks).toEqual([pk]);
    const rows = (await call('/pull', { headers: { 'x-token': a.token } })).data.rows;
    const expense = rows.find((r: any) => r.pk === pk);
    expect(JSON.parse(expense.body).amount_cents).toBe(900);
  });

  it('密码至少 8 位 + 登录失败限流', async () => {
    const short = await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000003', password: 'short' })
    });
    expect(short.status).toBe(400);

    await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000003', password: 'correct-123' })
    });
    let lastStatus = 0;
    for (let i = 0; i < 5; i++) {
      const r = await call('/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '13800000003', password: 'wrong-pass' })
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
    // 锁定期间即使密码正确也拒绝
    const locked = await call('/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000003', password: 'correct-123' })
    });
    expect(locked.status).toBe(429);
  });

  it('OCR 配置随账号同步：鉴权、校验、按人隔离、覆盖更新', async () => {
    const login = async (phone: string) => {
      const r = await call('/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password: 'password123' }) });
      return r.data.token as string;
    };
    const t1 = await login('13800000001');
    const t2 = await login('13800000002');
    const h = (t: string) => ({ 'Content-Type': 'application/json', 'x-token': t });
    const cfg = { provider: 'baidu', apiKey: 'test-api-key-123', secretKey: 'test-secret-key-456' };

    // 未登录拦截
    expect((await call('/ocr-config')).status).toBe(401);
    expect((await call('/ocr-config', { method: 'PUT', headers: h(''), body: JSON.stringify({ config: cfg }) })).status).toBe(401);
    // 初始为空
    expect((await call('/ocr-config', { headers: h(t1) })).data).toEqual({ config: null });
    // 非法 config 拒绝
    expect((await call('/ocr-config', { method: 'PUT', headers: h(t1),
      body: JSON.stringify({ config: { apiKey: 'short', secretKey: 'x' } }) })).status).toBe(400);
    // 写入并读回（带客户端 updated_at）
    const put = await call('/ocr-config', { method: 'PUT', headers: h(t1),
      body: JSON.stringify({ config: cfg, updated_at: '2027-01-01T00:00:00.000Z' }) });
    expect(put.status).toBe(200);
    const got = await call('/ocr-config', { headers: h(t1) });
    expect(got.data.config).toEqual(cfg);
    expect(got.data.updated_at).toBe('2027-01-01T00:00:00.000Z');
    // 按人隔离：另一账号读不到
    expect((await call('/ocr-config', { headers: h(t2) })).data).toEqual({ config: null });
    // 覆盖更新
    const cfg2 = { ...cfg, apiKey: 'test-api-key-999' };
    await call('/ocr-config', { method: 'PUT', headers: h(t1), body: JSON.stringify({ config: cfg2 }) });
    expect((await call('/ocr-config', { headers: h(t1) })).data.config).toEqual(cfg2);
  });

  it('OCR 用量账号级计数：鉴权、校验、自增、隔离、补报乐观锁', async () => {
    const login = async (phone: string) => {
      const r = await call('/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password: 'password123' }) });
      return r.data.token as string;
    };
    const t1 = await login('13800000001');
    const t2 = await login('13800000002');
    const h = (t: string) => ({ 'Content-Type': 'application/json', 'x-token': t });
    const post = (t: string, body: unknown) =>
      call('/ocr-usage', { method: 'POST', headers: h(t), body: JSON.stringify(body) });
    const period = '2027-01';

    // 未登录拦截
    expect((await call(`/ocr-usage?period=${period}`)).status).toBe(401);
    expect((await post('', { version: 'accurate', period })).status).toBe(401);
    // 校验：version/period/delta 格式，delta>1 必须带 base
    expect((await post(t1, { version: 'accurate_basic', period })).status).toBe(400);
    expect((await post(t1, { version: 'accurate', period: '2027-13' })).status).toBe(400);
    expect((await call('/ocr-usage?period=2027-1', { headers: h(t1) })).status).toBe(400);
    expect((await post(t1, { version: 'accurate', period, delta: 0 })).status).toBe(400);
    expect((await post(t1, { version: 'accurate', period, delta: 1001, base: 0 })).status).toBe(400);
    expect((await post(t1, { version: 'accurate', period, delta: 5 })).status).toBe(400);
    expect((await post(t1, { version: 'accurate', period, delta: 1.5 })).status).toBe(400);

    // 初始为 0；普通调用原子自增（delta 缺省=1）
    expect((await call(`/ocr-usage?period=${period}`, { headers: h(t1) })).data)
      .toEqual({ period, accurate: 0, general: 0 });
    expect((await post(t1, { version: 'accurate', period })).data.count).toBe(1);
    expect((await post(t1, { version: 'accurate', period, delta: 1 })).data.count).toBe(2);
    expect((await post(t1, { version: 'general', period })).data.count).toBe(1);
    expect((await call(`/ocr-usage?period=${period}`, { headers: h(t1) })).data)
      .toEqual({ period, accurate: 2, general: 1 });
    // 按月隔离
    expect((await call('/ocr-usage?period=2027-02', { headers: h(t1) })).data)
      .toEqual({ period: '2027-02', accurate: 0, general: 0 });
    // 按人隔离
    expect((await call(`/ocr-usage?period=${period}`, { headers: h(t2) })).data)
      .toEqual({ period, accurate: 0, general: 0 });

    // 历史补报乐观锁：base 与云端一致才加差额
    const bf = await post(t1, { version: 'accurate', period, delta: 5, base: 2 });
    expect(bf.status).toBe(200);
    expect(bf.data.count).toBe(7);
    // 另一台手机拿旧 base 重复补报 → 409 拒绝，计数不变
    const dup = await post(t1, { version: 'accurate', period, delta: 3, base: 2 });
    expect(dup.status).toBe(409);
    expect(dup.data.count).toBe(7);
    // base=0 补报：云端已有计数时拒绝（防从零重复补报）
    expect((await post(t1, { version: 'accurate', period, delta: 4, base: 0 })).status).toBe(409);
    // base=0 且云端为 0（新账号/新月份）补报成功
    const bf0 = await post(t2, { version: 'general', period, delta: 6, base: 0 });
    expect(bf0.status).toBe(200);
    expect(bf0.data.count).toBe(6);
    // base>0 但云端无记录 → 409
    expect((await post(t2, { version: 'accurate', period, delta: 2, base: 3 })).status).toBe(409);
  });
});
