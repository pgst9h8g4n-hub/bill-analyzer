import { describe, it, expect, beforeEach } from 'vitest';
import { handleRequest, type D1Database, type D1PreparedStatement, type Env } from '../cloud-sync-worker/src/index';

// 轻量内存版 D1 模拟器：完整覆盖 schema.sql 的 4 张表与核心 SQL 语义
class MemoryD1 implements D1Database {
  private seq = 1;
  private people: Array<{ id: number; phone: string; display_name: string; password_hash: string; created_at: string }> = [];
  private sessions: Array<{ token: string; person_id: number; expires_at: string; created_at: string }> = [];
  private access: Array<{ person_id: number; ledger_id: number; granted_at: string }> = [];
  private rows: Array<{
    pk: string;
    type: string;
    ledger_id: number;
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
        if (norm.startsWith('SELECT ledger_id FROM ledger_access WHERE person_id = ?')) {
          const found = db.access.filter((a) => a.person_id === Number(params[0])).map((a) => ({ ledger_id: a.ledger_id }));
          return { results: found as unknown as T[] };
        }
        if (norm.startsWith('SELECT 1 AS ok FROM ledger_access WHERE person_id = ? AND ledger_id = ?')) {
          const ok = db.access.some((a) => a.person_id === Number(params[0]) && a.ledger_id === Number(params[1]));
          return { results: (ok ? [{ ok: 1 }] : []) as unknown as T[] };
        }
        if (norm.startsWith('SELECT pk, type, biz_key, body, updated_at, deleted FROM sync_rows')) {
          const personId = Number(params[0]);
          const since = String(params[params.length - 1] ?? '');
          const ledgerIds = params.slice(1, -1).map(Number);
          const matched = db.rows
            .filter(
              (r) =>
                (r.owner_person_id === personId || ledgerIds.includes(r.ledger_id)) &&
                r.updated_at > since
            )
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
          return { results: matched as unknown as T[] };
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
        if (norm.startsWith('INSERT OR IGNORE INTO ledger_access')) {
          const person_id = Number(params[0]);
          const ledger_id = Number(params[1]);
          if (!db.access.some((a) => a.person_id === person_id && a.ledger_id === ledger_id)) {
            db.access.push({ person_id, ledger_id, granted_at: String(params[2]) });
          }
          return { success: true, meta: { changes: 1 } };
        }
        if (norm.startsWith('INSERT INTO sync_rows')) {
          const item = {
            pk: String(params[0]),
            type: String(params[1]),
            ledger_id: Number(params[2]),
            biz_key: String(params[3]),
            body: String(params[4]),
            updated_at: String(params[5]),
            deleted: Number(params[6]),
            owner_person_id: Number(params[7])
          };
          const idx = db.rows.findIndex((r) => r.pk === item.pk);
          if (idx >= 0) {
            db.rows[idx] = { ...db.rows[idx], ...item, owner_person_id: db.rows[idx].owner_person_id };
          } else {
            db.rows.push(item);
          }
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
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('*');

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
      body: JSON.stringify({ phone: '13800000001', password: 'wrong' })
    });
    expect(bad.status).toBe(401);

    // 未带 token 拉取被拦截（不再允许仅靠 personId 绕过鉴权）
    const unauth = await call(`/pull?personId=${r1.data.personId}`, { method: 'GET' });
    expect(unauth.status).toBe(401);
  });

  it('推送、增量拉取、跨人隔离与共享账本互看', async () => {
    // 手机 A 与手机 B 各自登录
    const a = (await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000001', password: 'pass-a' })
    })).data;
    const b = (await call('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000002', password: 'pass-b' })
    })).data;

    // 手机 A 推送账本 10 的一笔消费
    const pushRes = await call('/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': a.token },
      body: JSON.stringify({
        ledgerIds: [10],
        rows: [
          {
            pk: 'expense:1:l10',
            type: 'expense',
            biz_key: '1:l10',
            body: JSON.stringify({ id: 1, ledger_id: 10, amount_cents: 6600, merchant: '火锅' }),
            updated_at: '2026-10-10T12:00:00.000Z',
            deleted: false
          }
        ]
      })
    });
    expect(pushRes.status).toBe(200);
    expect(pushRes.data.n).toBe(1);

    // 共享前：手机 B 拉不到手机 A 的账本（分人隔离生效）
    const bPullBefore = await call('/pull', { headers: { 'x-token': b.token } });
    expect(bPullBefore.status).toBe(200);
    expect(bPullBefore.data.rows).toHaveLength(0);

    // 手机 A 将账本 10 共享给手机 B
    const shareRes = await call('/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-token': a.token },
      body: JSON.stringify({ ledgerId: 10, targetPhone: '13800000002' })
    });
    expect(shareRes.status).toBe(200);

    // 共享后：手机 B 立刻拉到这笔消费
    const bPullAfter = await call('/pull', { headers: { 'x-token': b.token } });
    expect(bPullAfter.status).toBe(200);
    expect(bPullAfter.data.rows).toHaveLength(1);
    expect(bPullAfter.data.rows[0].pk).toBe('expense:1:l10');

    // 带 since 增量拉取：没有更新的行时返回空数组
    const bPullInc = await call('/pull?since=2026-10-10T12:00:00.000Z', {
      headers: { 'x-token': b.token }
    });
    expect(bPullInc.status).toBe(200);
    expect(bPullInc.data.rows).toHaveLength(0);
  });
});
