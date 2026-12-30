// 小六记 · 双手机共账云同步服务（Cloudflare Workers + D1）
// 零外部依赖，原生 Web Crypto + SQLite D1，天然支持 HTTPS 与 CORS。
//
// 端点契约（与前端 src/lib/sync/sync.ts 完全一致）：
//   GET  /health                         → { ok: true, service }
//   POST /login  { phone, password }     → { personId, token }
//   POST /push   { rows, ledgerIds }     → { n }              （需 x-token / Bearer）
//   GET  /pull?since=..                  → { rows: CloudRow[] }（需 x-token / Bearer）
//   POST /share  { ledgerId, targetPhone } → { ok: true }     （需 x-token / Bearer）

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { last_row_id?: number; changes?: number } }>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
}

export interface Env {
  DB: D1Database;
  ALLOWED_ORIGIN?: string;
}

interface CloudRowInput {
  pk: string;
  type: string;
  biz_key?: string;
  body: string;
  updated_at: string;
  deleted?: boolean;
}

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // 30 天
const ALLOWED_TYPES = new Set(['expense', 'budget', 'category', 'member', 'ledger']);

function corsHeaders(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-token',
    'Access-Control-Max-Age': '86400'
  };
}

function jsonResp(data: unknown, env: Env, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(env)
    }
  });
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// 原生 PBKDF2-SHA256 密码加盐哈希（零依赖）
async function hashPassword(password: string, saltHex?: string): Promise<string> {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 100_000, hash: 'SHA-256' },
    key,
    256
  );
  return `pbkdf2$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2') return false;
  const candidate = await hashPassword(password, parts[1]);
  // 常量时间比较，避免时序侧信道
  if (candidate.length !== stored.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) {
    diff |= candidate.charCodeAt(i) ^ stored.charCodeAt(i);
  }
  return diff === 0;
}

function generateToken(): string {
  const buf = crypto.getRandomValues(new Uint8Array(24));
  return bytesToHex(buf);
}

function extractToken(req: Request): string {
  const direct = req.headers.get('x-token')?.trim();
  if (direct) return direct;
  const auth = req.headers.get('authorization')?.trim() ?? '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

async function createSession(db: D1Database, personId: number): Promise<string> {
  const token = generateToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS).toISOString();
  await db
    .prepare('INSERT INTO sync_sessions (token, person_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(token, personId, expiresAt, now.toISOString())
    .run();
  return token;
}

async function verifySession(db: D1Database, req: Request): Promise<number | null> {
  const token = extractToken(req);
  if (!token) return null;
  const rec = await db
    .prepare('SELECT person_id, expires_at FROM sync_sessions WHERE token = ?')
    .bind(token)
    .first<{ person_id: number; expires_at: string }>();
  if (!rec) return null;
  if (Date.parse(rec.expires_at) < Date.now()) {
    await db.prepare('DELETE FROM sync_sessions WHERE token = ?').bind(token).run();
    return null;
  }
  return Number(rec.person_id);
}

async function grantLedgerAccess(db: D1Database, personId: number, ledgerId: number): Promise<void> {
  if (!Number.isFinite(ledgerId) || ledgerId <= 0) return;
  await db
    .prepare('INSERT OR IGNORE INTO ledger_access (person_id, ledger_id, granted_at) VALUES (?, ?, ?)')
    .bind(personId, ledgerId, new Date().toISOString())
    .run();
}

function extractLedgerId(row: CloudRowInput): number {
  try {
    const parsed = JSON.parse(row.body || '{}') as Record<string, unknown>;
    if (row.type === 'ledger') {
      return Number(parsed.id ?? 0) || 0;
    }
    return Number(parsed.ledger_id ?? 0) || 0;
  } catch {
    return 0;
  }
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const data = await req.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ─── POST /login ──────────────────────────────────────────
async function handleLogin(req: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(req);
  const phone = String(body.phone ?? '').trim();
  const password = String(body.password ?? '');
  if (!phone || !password) {
    return jsonResp({ error: '请提供手机号和密码' }, env, 400);
  }
  if (password.length < 4) {
    return jsonResp({ error: '密码长度至少 4 位' }, env, 400);
  }

  const existing = await env.DB
    .prepare('SELECT id, password_hash FROM people WHERE phone = ?')
    .bind(phone)
    .first<{ id: number; password_hash: string }>();

  if (existing) {
    const ok = await verifyPassword(password, existing.password_hash);
    if (!ok) return jsonResp({ error: '密码错误' }, env, 401);
    const token = await createSession(env.DB, Number(existing.id));
    return jsonResp({ personId: String(existing.id), token }, env);
  }

  // 首次登录自动注册
  const hash = await hashPassword(password);
  const now = new Date().toISOString();
  await env.DB
    .prepare('INSERT INTO people (phone, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind(phone, phone.slice(-4), hash, now)
    .run();

  const created = await env.DB
    .prepare('SELECT id FROM people WHERE phone = ?')
    .bind(phone)
    .first<{ id: number }>();

  if (!created) return jsonResp({ error: '注册失败，请重试' }, env, 500);
  const personId = Number(created.id);
  const token = await createSession(env.DB, personId);
  return jsonResp({ personId: String(personId), token }, env);
}

// ─── POST /push ───────────────────────────────────────────
async function handlePush(req: Request, env: Env, personId: number): Promise<Response> {
  const body = await readJsonBody(req);
  const rows = Array.isArray(body.rows) ? (body.rows as CloudRowInput[]) : [];
  const ledgerIds = Array.isArray(body.ledgerIds) ? body.ledgerIds.map(Number) : [];

  for (const lid of ledgerIds) {
    await grantLedgerAccess(env.DB, personId, lid);
  }

  let count = 0;
  for (const r of rows) {
    if (!r || !r.pk || !ALLOWED_TYPES.has(r.type) || typeof r.body !== 'string') continue;
    const ledgerId = extractLedgerId(r);
    if (ledgerId > 0) {
      await grantLedgerAccess(env.DB, personId, ledgerId);
    }
    const updatedAt = r.updated_at || new Date().toISOString();
    const deleted = r.deleted ? 1 : 0;
    const bizKey = r.biz_key ?? r.pk;

    await env.DB
      .prepare(
        `INSERT INTO sync_rows (pk, type, ledger_id, biz_key, body, updated_at, deleted, owner_person_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pk) DO UPDATE SET
           type = excluded.type,
           ledger_id = excluded.ledger_id,
           biz_key = excluded.biz_key,
           body = excluded.body,
           updated_at = excluded.updated_at,
           deleted = excluded.deleted`
      )
      .bind(r.pk, r.type, ledgerId, bizKey, r.body, updatedAt, deleted, personId)
      .run();
    count++;
  }

  return jsonResp({ n: count }, env);
}

// ─── GET /pull ────────────────────────────────────────────
async function handlePull(req: Request, env: Env, personId: number): Promise<Response> {
  const url = new URL(req.url);
  const since = url.searchParams.get('since') || '';

  const accessRes = await env.DB
    .prepare('SELECT ledger_id FROM ledger_access WHERE person_id = ?')
    .bind(personId)
    .all<{ ledger_id: number }>();

  const ledgerIds = (accessRes.results ?? []).map((r) => Number(r.ledger_id)).filter((id) => id > 0);

  let rowsRes: { results: Array<Record<string, unknown>> };
  if (ledgerIds.length > 0) {
    const placeholders = ledgerIds.map(() => '?').join(', ');
    rowsRes = await env.DB
      .prepare(
        `SELECT pk, type, biz_key, body, updated_at, deleted
         FROM sync_rows
         WHERE (owner_person_id = ? OR ledger_id IN (${placeholders}))
           AND updated_at > ?
         ORDER BY updated_at ASC`
      )
      .bind(personId, ...ledgerIds, since)
      .all();
  } else {
    rowsRes = await env.DB
      .prepare(
        `SELECT pk, type, biz_key, body, updated_at, deleted
         FROM sync_rows
         WHERE owner_person_id = ? AND updated_at > ?
         ORDER BY updated_at ASC`
      )
      .bind(personId, since)
      .all();
  }

  const rows = (rowsRes.results ?? []).map((r) => ({
    pk: String(r.pk),
    type: String(r.type),
    biz_key: String(r.biz_key ?? ''),
    body: String(r.body ?? '{}'),
    updated_at: String(r.updated_at ?? ''),
    deleted: Number(r.deleted ?? 0) === 1
  }));

  return jsonResp({ rows }, env);
}

// ─── POST /share（把账本共享给另一台手机的手机号）────────────
async function handleShare(req: Request, env: Env, personId: number): Promise<Response> {
  const body = await readJsonBody(req);
  const ledgerId = Number(body.ledgerId ?? 0);
  const targetPhone = String(body.targetPhone ?? '').trim();
  if (!ledgerId || !targetPhone) {
    return jsonResp({ error: '请提供 ledgerId 和对方手机号 targetPhone' }, env, 400);
  }

  const own = await env.DB
    .prepare('SELECT 1 AS ok FROM ledger_access WHERE person_id = ? AND ledger_id = ?')
    .bind(personId, ledgerId)
    .first();
  if (!own) {
    return jsonResp({ error: '无权共享此账本' }, env, 403);
  }

  const target = await env.DB
    .prepare('SELECT id FROM people WHERE phone = ?')
    .bind(targetPhone)
    .first<{ id: number }>();
  if (!target) {
    return jsonResp({ error: '对方手机号尚未登录注册过云同步' }, env, 404);
  }

  await grantLedgerAccess(env.DB, Number(target.id), ledgerId);
  return jsonResp({ ok: true, ledgerId, targetPersonId: String(target.id) }, env);
}

// ─── Worker 统一入口 ──────────────────────────────────────
export async function handleRequest(req: Request, env: Env): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
  }

  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'GET' && path === '/health') {
      return jsonResp({ ok: true, service: 'xiaoliuji-sync-worker' }, env);
    }

    if (req.method === 'POST' && path === '/login') {
      return await handleLogin(req, env);
    }

    if (req.method === 'POST' && path === '/push') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handlePush(req, env, personId);
    }

    if (req.method === 'GET' && path === '/pull') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handlePull(req, env, personId);
    }

    if (req.method === 'POST' && path === '/share') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handleShare(req, env, personId);
    }

    return jsonResp({ error: 'unknown route' }, env, 404);
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : String(err) }, env, 500);
  }
}

export default {
  fetch: handleRequest
};
