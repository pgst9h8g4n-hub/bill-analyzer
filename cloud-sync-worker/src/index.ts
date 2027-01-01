// 小六记 · 双手机共账云同步服务（Cloudflare Workers + D1）
// 零外部依赖，原生 Web Crypto + SQLite D1，天然支持 HTTPS 与 CORS。
//
// 端点契约（与前端 src/lib/sync/sync.ts 完全一致）：
//   GET  /health                         → { ok: true, service }
//   POST /login  { phone, password }     → { personId, token }
//   POST /push   { rows, cloudLedgerIds } → { n, acceptedPks, rejectedPks }（需 x-token / Bearer）
//   GET  /pull?since=..                  → { rows: CloudRow[] }（需 x-token / Bearer）
//   POST /share  { ledgerCloudId, targetPhone } → { ok: true }（需 x-token / Bearer）
//   GET  /ocr-config                     → { config, updated_at } | { config: null }（需鉴权，按 person 隔离）
//   PUT  /ocr-config { config, updated_at? } → { ok: true, updated_at }（需鉴权；不记录 Key 到日志）
//   GET  /ocr-usage?period=YYYY-MM       → { period, accurate, general }（需鉴权，账号级双手机合计）
//   POST /ocr-usage { version, period, delta?, base? } → { version, period, count }（需鉴权；
//        普通调用 delta=1 原子自增；历史补报 delta<=1000 须带 base 乐观锁，count!=base 时 409）
//
// 安全模型：账本以全局 UUID（cloud_ledger_id）标识；权限只能来自
// 建账本认领（云端尚不存在该 UUID 时首个推送 ledger 行的人）或共享流程，
// push 绝不根据请求自报的账本列表授权（防自助越权）。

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
  ledger_cloud_id?: string;
  body: string;
  updated_at: string;
  deleted?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_ALLOWED_ORIGIN = 'https://jizhang.chdev.dpdns.org';
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // 30 天
const ALLOWED_TYPES = new Set(['expense', 'budget', 'category', 'member', 'ledger']);

function corsHeaders(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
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

async function grantLedgerAccess(db: D1Database, personId: number, ledgerCloudId: string): Promise<void> {
  if (!UUID_RE.test(ledgerCloudId)) return;
  await db
    .prepare('INSERT OR IGNORE INTO ledger_access (person_id, ledger_id, granted_at) VALUES (?, ?, ?)')
    .bind(personId, ledgerCloudId, new Date().toISOString())
    .run();
}

async function hasLedgerAccess(db: D1Database, personId: number, ledgerCloudId: string): Promise<boolean> {
  const rec = await db
    .prepare('SELECT 1 AS ok FROM ledger_access WHERE person_id = ? AND ledger_id = ?')
    .bind(personId, ledgerCloudId)
    .first();
  return !!rec;
}

// 该账本 UUID 是否已被任何人认领（有权限记录即视为已存在，禁止他人再认领）
async function ledgerClaimed(db: D1Database, ledgerCloudId: string): Promise<boolean> {
  const rec = await db
    .prepare('SELECT person_id FROM ledger_access WHERE ledger_id = ?')
    .bind(ledgerCloudId)
    .first();
  return !!rec;
}

function extractLedgerCloudId(row: CloudRowInput): string {
  if (row.ledger_cloud_id && UUID_RE.test(row.ledger_cloud_id)) return row.ledger_cloud_id;
  try {
    const parsed = JSON.parse(row.body || '{}') as Record<string, unknown>;
    const id = String(parsed.cloud_ledger_id ?? '');
    return UUID_RE.test(id) ? id : '';
  } catch {
    return '';
  }
}

function isValidPk(type: string, pk: string): boolean {
  return pk.startsWith(`${type}:`) && UUID_RE.test(pk.slice(type.length + 1));
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const data = await req.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ─── POST /login（首次自动注册；密码至少 8 位；失败限流防爆破）──
async function handleLogin(req: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(req);
  const phone = String(body.phone ?? '').trim();
  const password = String(body.password ?? '');
  if (!phone || !password) {
    return jsonResp({ error: '请提供手机号和密码' }, env, 400);
  }
  if (password.length < 8) {
    return jsonResp({ error: '密码长度至少 8 位' }, env, 400);
  }

  const now = Date.now();
  const attempts = await env.DB
    .prepare('SELECT failed_count, window_start, locked_until FROM login_attempts WHERE phone = ?')
    .bind(phone)
    .first<{ failed_count: number; window_start: string; locked_until: string }>();
  if (attempts?.locked_until && Date.parse(attempts.locked_until) > now) {
    return jsonResp({ error: '登录失败次数过多，请 15 分钟后再试' }, env, 429);
  }

  const existing = await env.DB
    .prepare('SELECT id, password_hash FROM people WHERE phone = ?')
    .bind(phone)
    .first<{ id: number; password_hash: string }>();

  if (existing) {
    const ok = await verifyPassword(password, existing.password_hash);
    if (!ok) {
      // 记录失败：窗口内累计，达上限锁定
      const windowStart = attempts?.window_start ? Date.parse(attempts.window_start) : 0;
      const inWindow = now - windowStart < LOGIN_WINDOW_MS;
      const failed = (inWindow ? Number(attempts?.failed_count ?? 0) : 0) + 1;
      const lockedUntil = failed >= LOGIN_MAX_FAILURES
        ? new Date(now + LOGIN_LOCK_MS).toISOString()
        : '';
      await env.DB
        .prepare(
          `INSERT INTO login_attempts (phone, failed_count, window_start, locked_until)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(phone) DO UPDATE SET
             failed_count = excluded.failed_count,
             window_start = excluded.window_start,
             locked_until = excluded.locked_until`
        )
        .bind(phone, failed, new Date(inWindow ? windowStart : now).toISOString(), lockedUntil)
        .run();
      if (lockedUntil) {
        return jsonResp({ error: '登录失败次数过多，请 15 分钟后再试' }, env, 429);
      }
      return jsonResp({ error: '密码错误' }, env, 401);
    }
    await env.DB.prepare('DELETE FROM login_attempts WHERE phone = ?').bind(phone).run();
    const token = await createSession(env.DB, Number(existing.id));
    return jsonResp({ personId: String(existing.id), token }, env);
  }

  // 首次登录自动注册
  const hash = await hashPassword(password);
  await env.DB
    .prepare('INSERT INTO people (phone, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind(phone, phone.slice(-4), hash, new Date().toISOString())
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

// ─── POST /push（逐行校验账本权限，禁止自助授权）──────────────
async function handlePush(req: Request, env: Env, personId: number): Promise<Response> {
  const body = await readJsonBody(req);
  const rows = Array.isArray(body.rows) ? (body.rows as CloudRowInput[]) : [];
  // 注意：请求自报的 cloudLedgerIds 只作信息用途，绝不据此授权

  const accessRes = await env.DB
    .prepare('SELECT ledger_id FROM ledger_access WHERE person_id = ?')
    .bind(personId)
    .all<{ ledger_id: string }>();
  const myLedgers = new Set((accessRes.results ?? []).map((r) => String(r.ledger_id)));

  const acceptedPks: string[] = [];
  const rejectedPks: string[] = [];

  for (const r of rows) {
    if (!r || !r.pk || !ALLOWED_TYPES.has(r.type) || typeof r.body !== 'string' || !isValidPk(r.type, r.pk)) {
      if (r?.pk) rejectedPks.push(r.pk);
      continue;
    }
    const ledgerCloudId = extractLedgerCloudId(r);
    if (!ledgerCloudId) { rejectedPks.push(r.pk); continue; }

    if (!myLedgers.has(ledgerCloudId)) {
      // 唯一合法的新授权路径：建账本认领——云端尚不存在该 UUID，
      // 首个推送 ledger 行的人成为创建者。已存在的账本他人无权写入。
      if (r.type === 'ledger' && !(await ledgerClaimed(env.DB, ledgerCloudId))) {
        await grantLedgerAccess(env.DB, personId, ledgerCloudId);
        myLedgers.add(ledgerCloudId);
      } else {
        rejectedPks.push(r.pk);
        continue;
      }
    }

    const updatedAt = r.updated_at || new Date().toISOString();
    const deleted = r.deleted ? 1 : 0;
    const bizKey = r.biz_key ?? r.pk;

    // 防旧覆盖新 + 防跨账本劫持同一 pk：时间戳不更新或账本不一致时不更新
    const result = await env.DB
      .prepare(
        `INSERT INTO sync_rows (pk, type, ledger_id, biz_key, body, updated_at, deleted, owner_person_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pk) DO UPDATE SET
           type = excluded.type,
           biz_key = excluded.biz_key,
           body = excluded.body,
           updated_at = excluded.updated_at,
           deleted = excluded.deleted
         WHERE excluded.updated_at > sync_rows.updated_at
           AND sync_rows.ledger_id = excluded.ledger_id`
      )
      .bind(r.pk, r.type, ledgerCloudId, bizKey, r.body, updatedAt, deleted, personId)
      .run();
    if (result.meta?.changes) acceptedPks.push(r.pk);
    else rejectedPks.push(r.pk); // 旧时间戳被拒，云端保留较新版本
  }

  return jsonResp({ n: acceptedPks.length, acceptedPks, rejectedPks }, env);
}

// ─── GET /pull（只返回自己有权限账本的行）────────────────────
async function handlePull(req: Request, env: Env, personId: number): Promise<Response> {
  const url = new URL(req.url);
  const since = url.searchParams.get('since') || '';

  const accessRes = await env.DB
    .prepare('SELECT ledger_id FROM ledger_access WHERE person_id = ?')
    .bind(personId)
    .all<{ ledger_id: string }>();
  const ledgerIds = (accessRes.results ?? []).map((r) => String(r.ledger_id)).filter((id) => UUID_RE.test(id));

  if (ledgerIds.length === 0) return jsonResp({ rows: [] }, env);

  const placeholders = ledgerIds.map(() => '?').join(', ');
  const rowsRes = await env.DB
    .prepare(
      `SELECT pk, type, biz_key, ledger_id, body, updated_at, deleted
       FROM sync_rows
       WHERE ledger_id IN (${placeholders}) AND updated_at > ?
       ORDER BY updated_at ASC`
    )
    .bind(...ledgerIds, since)
    .all();

  const rows = (rowsRes.results ?? []).map((r) => ({
    pk: String(r.pk),
    type: String(r.type),
    biz_key: String(r.biz_key ?? ''),
    ledger_cloud_id: String(r.ledger_id ?? ''),
    body: String(r.body ?? '{}'),
    updated_at: String(r.updated_at ?? ''),
    deleted: Number(r.deleted ?? 0) === 1
  }));

  return jsonResp({ rows }, env);
}

// ─── POST /share（把账本共享给另一台手机的手机号）────────────
async function handleShare(req: Request, env: Env, personId: number): Promise<Response> {
  const body = await readJsonBody(req);
  const ledgerCloudId = String(body.ledgerCloudId ?? '').trim();
  const targetPhone = String(body.targetPhone ?? '').trim();
  if (!UUID_RE.test(ledgerCloudId) || !targetPhone) {
    return jsonResp({ error: '请提供 ledgerCloudId 和对方手机号 targetPhone' }, env, 400);
  }

  if (!(await hasLedgerAccess(env.DB, personId, ledgerCloudId))) {
    return jsonResp({ error: '无权共享此账本' }, env, 403);
  }

  const target = await env.DB
    .prepare('SELECT id FROM people WHERE phone = ?')
    .bind(targetPhone)
    .first<{ id: number }>();
  if (!target) {
    return jsonResp({ error: '对方手机号尚未登录注册过云同步' }, env, 404);
  }

  await grantLedgerAccess(env.DB, Number(target.id), ledgerCloudId);
  return jsonResp({ ok: true, ledgerCloudId, targetPersonId: String(target.id) }, env);
}


// ─── OCR 配置随账号同步（每人一份，按 person_id 隔离）──────────────
async function handleGetOcrConfig(env: Env, personId: number): Promise<Response> {
  const rec = await env.DB
    .prepare('SELECT config, updated_at FROM ocr_configs WHERE person_id = ?')
    .bind(personId)
    .first<{ config: string; updated_at: string }>();
  if (!rec) return jsonResp({ config: null }, env);
  let config: unknown = null;
  try { config = JSON.parse(rec.config); } catch { config = null; }
  return jsonResp({ config, updated_at: rec.updated_at }, env);
}

async function handlePutOcrConfig(req: Request, env: Env, personId: number): Promise<Response> {
  let body: { config?: unknown; updated_at?: unknown };
  try { body = await req.json(); } catch { return jsonResp({ error: '请求体不是合法 JSON' }, env, 400); }
  const config = body.config as { apiKey?: unknown; secretKey?: unknown } | null;
  if (!config || typeof config !== 'object' || Array.isArray(config)
      || typeof config.apiKey !== 'string' || config.apiKey.length < 10
      || typeof config.secretKey !== 'string' || config.secretKey.length < 10) {
    return jsonResp({ error: 'config 须为含 apiKey/secretKey（长度>=10）的对象' }, env, 400);
  }
  const updatedAt = typeof body.updated_at === 'string' && body.updated_at
    ? body.updated_at : new Date().toISOString();
  await env.DB
    .prepare(`INSERT INTO ocr_configs (person_id, config, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(person_id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`)
    .bind(personId, JSON.stringify(config), updatedAt)
    .run();
  return jsonResp({ ok: true, updated_at: updatedAt }, env);
}

// ─── OCR 用量账号级计数（双手机合计，按 person_id 隔离）──────────────
// 本地计数换手机/重登录/清存储会重置，故云端为权威账：每次调用 POST delta=1 原子自增；
// 历史本地计数首次对账补报差额时带 base=云端当前值做乐观锁，防止两台手机重复补报。
const OCR_USAGE_VERSIONS = new Set(['accurate', 'general']);
const OCR_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

async function getOcrUsageCount(env: Env, personId: number, period: string, version: string): Promise<number> {
  const rec = await env.DB
    .prepare('SELECT count FROM ocr_usage WHERE person_id = ? AND period = ? AND version = ?')
    .bind(personId, period, version)
    .first<{ count: number }>();
  return rec ? Number(rec.count) : 0;
}

async function handleGetOcrUsage(req: Request, env: Env, personId: number): Promise<Response> {
  const period = new URL(req.url).searchParams.get('period') ?? '';
  if (!OCR_PERIOD_RE.test(period)) {
    return jsonResp({ error: 'period 须为 YYYY-MM' }, env, 400);
  }
  const [accurate, general] = await Promise.all([
    getOcrUsageCount(env, personId, period, 'accurate'),
    getOcrUsageCount(env, personId, period, 'general')
  ]);
  return jsonResp({ period, accurate, general }, env);
}

async function handlePostOcrUsage(req: Request, env: Env, personId: number): Promise<Response> {
  let body: { version?: unknown; period?: unknown; delta?: unknown; base?: unknown };
  try { body = await req.json(); } catch { return jsonResp({ error: '请求体不是合法 JSON' }, env, 400); }
  const version = String(body.version ?? '');
  const period = String(body.period ?? '');
  if (!OCR_USAGE_VERSIONS.has(version)) {
    return jsonResp({ error: 'version 须为 accurate 或 general' }, env, 400);
  }
  if (!OCR_PERIOD_RE.test(period)) {
    return jsonResp({ error: 'period 须为 YYYY-MM' }, env, 400);
  }
  const delta = body.delta === undefined ? 1 : body.delta;
  if (typeof delta !== 'number' || !Number.isInteger(delta) || delta < 1 || delta > 1000) {
    return jsonResp({ error: 'delta 须为 1~1000 的整数' }, env, 400);
  }
  const hasBase = body.base !== undefined;
  if (hasBase && (typeof body.base !== 'number' || !Number.isInteger(body.base) || body.base < 0)) {
    return jsonResp({ error: 'base 须为非负整数' }, env, 400);
  }
  if (delta > 1 && !hasBase) {
    return jsonResp({ error: '补报 delta>1 须带 base 乐观锁' }, env, 400);
  }

  if (!hasBase) {
    // 普通调用：原子自增
    await env.DB
      .prepare(`INSERT INTO ocr_usage (person_id, period, version, count) VALUES (?, ?, ?, ?)
                ON CONFLICT(person_id, period, version) DO UPDATE SET count = count + excluded.count`)
      .bind(personId, period, version, delta)
      .run();
    const count = await getOcrUsageCount(env, personId, period, version);
    return jsonResp({ version, period, count }, env);
  }

  // 补报乐观锁：仅当云端 count == base 时才加差额，否则 409（另一台已补报/已自增）
  const base = body.base as number;
  let changes = 0;
  if (base === 0) {
    // 行可能不存在：INSERT 覆盖不存在与 count=0 两种情况，count>0 时 WHERE 拦下
    const res = await env.DB
      .prepare(`INSERT INTO ocr_usage (person_id, period, version, count) VALUES (?, ?, ?, ?)
                ON CONFLICT(person_id, period, version) DO UPDATE SET count = count + excluded.count
                WHERE ocr_usage.count = 0`)
      .bind(personId, period, version, delta)
      .run();
    changes = res.meta?.changes ?? 0;
  } else {
    const res = await env.DB
      .prepare(`UPDATE ocr_usage SET count = count + ?
                WHERE person_id = ? AND period = ? AND version = ? AND count = ?`)
      .bind(delta, personId, period, version, base)
      .run();
    changes = res.meta?.changes ?? 0;
  }
  const count = await getOcrUsageCount(env, personId, period, version);
  if (!changes) {
    return jsonResp({ error: '云端计数已变化，补报被拒绝', version, period, count }, env, 409);
  }
  return jsonResp({ version, period, count }, env);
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


    if (req.method === 'GET' && path === '/ocr-config') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handleGetOcrConfig(env, personId);
    }

    if (req.method === 'PUT' && path === '/ocr-config') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handlePutOcrConfig(req, env, personId);
    }

    if (req.method === 'GET' && path === '/ocr-usage') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handleGetOcrUsage(req, env, personId);
    }

    if (req.method === 'POST' && path === '/ocr-usage') {
      const personId = await verifySession(env.DB, req);
      if (!personId) return jsonResp({ error: '未登录或登录已过期' }, env, 401);
      return await handlePostOcrUsage(req, env, personId);
    }

    return jsonResp({ error: 'unknown route' }, env, 404);
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : String(err) }, env, 500);
  }
}

export default {
  fetch: handleRequest
};
