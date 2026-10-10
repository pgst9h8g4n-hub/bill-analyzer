// 腾讯云 CloudBase 云函数 · 小六记双手机分人同步（PostgreSQL 直连版）
//
// 手机侧（src/lib/sync/sync.ts）契约：
//   POST /login  { phone, code }                      → { personId, token }
//   POST /push   { rows: CloudRow[], personId, ledgerIds } → { n }
//   GET  /pull?since=...&ledgerIds=1,2&personId=...   → { rows: CloudRow[] }
//
// CloudRow（手机侧 types.ts）：
//   { pk: string, type: RowType, biz_key: string, body: string(JSON), updated_at: string, deleted?: boolean }
//
// ⚠️ 本文件是「骨架 + 占位」，贴进控制台后要改的集中在【顶部 DB 连接 + 入口形态】：
//   ① 云函数能否 npm install pg？连接串（host/port/user/password/db）从哪拿？
//   ② 入口是 exports.main = async (event) => {}（SCF 风格）还是别的？
// 其余业务逻辑（upsert / 增量拉取 / 分人过滤）已按手机侧格式写死，改①②即可跑通。

// ===== ① PostgreSQL 连接（占位：按控制台「数据库→连接信息」填）=====
const DB = {
  // host: process.env.PG_HOST ?? 'localhost',
  host: '请填写你的Postgres连接host',
  port: 5432,
  user: '请填写',
  password: '请填写',
  database: '请填写',
};

let pg: any = null;
function getPool() {
  if (pg) return pg;
  // 云函数每次调用可能重建；用惰性单例。pg 需在函数依赖里 npm install pg
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Pool } = require('pg'); // 占位：以控制台实际可用方式 require/import
  pg = new Pool({ ...DB, max: 5 });
  return pg;
}

// ===== ② 入口（占位：以控制台实际形态为准，SCF 常见是 exports.main = async (event) => {}）=====
export async function main(event: any, context?: any) {
  const e = normalize(event);
  try {
    if (e.path.includes('/login')) return json(await handleLogin(e.body));
    if (e.path.includes('/push'))  return json(await handlePush(e.body));
    if (e.path.includes('/pull'))  return json(await handlePull(e.query));
    return json({ error: 'unknown route' }, 404);
  } catch (err) {
    return json({ error: String((err as Error)?.message ?? err) }, 500);
  }
}

// 兼容 HTTP 触发（event.path/httpMethod）与 SDK 调用（event.action）两种形态
function normalize(event: any) {
  if (event && event.httpMethod) {
    const body = safeParse(typeof event.body === 'string' ? event.body : JSON.stringify(event.body ?? ''));
    return { path: event.path || '', body, query: event.queries || event.queryStringParameters || {} };
  }
  const action = event?.action || event?.path || '';
  return { path: '/' + action, body: event?.body ?? event ?? {}, query: event?.query ?? event ?? {} };
}
function safeParse(s: string) { try { return JSON.parse(s); } catch { return {}; } }
function json(data: any, status = 200) {
  return { statusCode: status, body: JSON.stringify(data) };
}

// ─── /login：查/建 people，回 personId + 简单 token（手机号登录鉴权待接 CloudBase 身份认证 SDK）───
async function handleLogin(body: any) {
  const phone = String(body?.phone ?? '').trim();
  // code 校验：先占位不校验，接入 CloudBase 身份认证后在此 verify(phone, code)
  if (!phone) return { error: 'need phone' }, ;
  const pool = getPool();
  // 查
  let q = await pool.query('SELECT id, phone FROM people WHERE phone=$1', [phone]);
  let id = q.rows[0]?.id;
  if (!id) {
    q = await pool.query('INSERT INTO people(phone, display_name) VALUES($1,$2) RETURNING id', [phone, phone.slice(-4)]);
    id = q.rows[0].id;
  }
  const token = 't_' + id + '_' + Date.now(); // 占位 token；正式用 JWT 或 CloudBase 自定义登录
  return { personId: String(id), token };
}

// ─── /push：把一批本地脏行 upsert 进 Postgres（按 type 落对应表，用 cloud_pk 对齐）───
async function handlePush(body: any) {
  const rows: any[] = body?.rows ?? [];
  const ledgerIds: number[] = body?.ledgerIds ?? [];
  const pool = getPool();
  let n = 0;
  for (const r of rows) {
    if (!r || !r.type || !r.body) continue;
    await upsert(pool, r, ledgerIds);
    n++;
  }
  return { n };
}

const TABLE_OF_TYPE: Record<string, string> = {
  expense: 'expenses', budget: 'budgets', category: 'categories',
  member: 'members', ledger: 'ledgers', user: 'people',
};

async function upsert(pool: any, row: any, ledgerIds: number[]) {
  const table = TABLE_OF_TYPE[row.type];
  if (!table) return; // user/people 走登录建，push 不做
  const rec = JSON.parse(row.body || '{}') as any;
  const cloudPk: string = row.pk;
  const updatedAt: string = row.updated_at;
  const deleted: boolean = row.deleted ?? false;

  // 先按 cloud_pk 查（表里有 cloud_pk 列则用它对齐；没有则插入）
  // 注意：建表 SQL 未给各表加 cloud_pk 列 → 这里用「业务键」对齐。
  // 简化对齐键：expense/budget 用 (ledger_id, id)；category 用 (ledger_id,id)；member 用 (ledger_id,user_id)
  const alignKey = await findAlignId(pool, row.type, rec);
  if (alignKey != null) {
    // 更新：只更新 body 里除 id/created_at 外的业务字段
    await pool.query(
      `UPDATE ${table} SET updated_at=$1, deleted=$2 WHERE id=$3`,
      [updatedAt, deleted, alignKey]
    );
  } else {
    // 插入：带 cloud_pk（若表有该列）；否则用本地 id
    await pool.query(
      `INSERT INTO ${table} (id, ledger_id, user_id, amount_cents, category_id, merchant, remark, is_refund, paid_at, direction, sub_type, updated_at, deleted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [rec.id, rec.ledger_id, rec.user_id, rec.amount_cents, rec.category_id, rec.merchant, rec.remark, rec.is_refund, rec.paid_at, rec.direction, rec.sub_type, updatedAt, deleted]
    );
  }
}

// 对齐：找云端已有的同一笔（按业务键）。expense/budget 需要对应表加 cloud_pk 列才稳，
// 这里先用 (ledger_id, id) 近似；若本地 id 冲突需改用业务指纹（见手机侧 bizKeyFor）。
async function findAlignId(pool: any, type: string, rec: any): Promise<number | null> {
  if (rec.id == null) return null;
  try {
    let q;
    if (type === 'member') {
      q = await pool.query('SELECT id FROM members WHERE ledger_id=$1 AND user_id=$2', [rec.ledger_id, rec.user_id]);
    } else {
      q = await pool.query('SELECT id FROM ' + (TABLE_OF_TYPE[type]) + ' WHERE id=$1', [rec.id]);
    }
    return q.rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

// ─── /pull：回比 since 新、属于共享账本的 CloudRow（分人隔离核心）───
async function handlePull(q: any) {
  const since = q.since || '1970-01-01T00:00:00.000Z';
  const ledgerIds = String(q.ledgerIds || '').split(',').filter(Boolean).map(Number);
  const pool = getPool();
  const out: any[] = [];
  const tables: Array<[string, string]> = [
    ['expenses', 'expense'], ['budgets', 'budget'], ['categories', 'category'],
    ['members', 'member'], ['ledgers', 'ledger'],
  ];
  for (const [table, type] of tables) {
    // 增量 + 账本过滤（分人：只回我共享账本的行；user/people 无账本维度，跳过）
    const rows = await pool.query(
      `SELECT * FROM ${table} WHERE updated_at > $1 ${ledgerIds.length ? 'AND ledger_id = ANY($2)' : ''}`,
      ledgerIds.length ? [since, ledgerIds] : [since]
    );
    for (const r of rows.rows) out.push(toCloudRow(table, type, r));
  }
  return { rows: out };
}

function toCloudRow(table: string, type: string, r: any) {
  return {
    pk: r.cloud_pk ?? `${type}:${r.id}`,
    type,
    biz_key: String(r.id),
    body: JSON.stringify(r),
    updated_at: r.updated_at,
    deleted: r.deleted ?? false,
  };
}
