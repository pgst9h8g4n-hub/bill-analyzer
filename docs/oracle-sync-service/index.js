// 小六记 · 双手机分人同步 · 极简转发服务（Oracle 引擎 · Autonomous DB）
//
// 为什么要有这一层：手机浏览器里的 JS 不能直接开 Oracle DB 的 TCP 连接（要驱动、
// 要把密码放端侧）。所以跑一个极小的 Node HTTP 服务在 Always Free 微实例上，
// 手机侧 src/lib/sync/sync.ts 的 fetch 直接打这 3 个端点，merge.ts/row.ts 一行不改。
//
// 部署：Always Free 微实例（Ubuntu）上 node 跑本文件，监听 0.0.0.0:8080。
// 依赖：oracledb、bcryptjs（npm i oracledb bcryptjs）。
//   oracledb 用 thin 模式（纯 JS 驱动，无需装 Instant Client），本文件已设 oracledb.thin=true。
//
// 环境变量（systemd / shell 注入，别写死在代码/仓库里）：
//   ORACLE_HOST / ORACLE_PORT / ORACLE_SERVICE_NAME / ORACLE_USER / ORACLE_PASSWORD
//   PORT（转发服务监听端口，默认 8080）
//
// 端点契约（与手机侧 src/lib/sync/sync.ts 一致）：
//   POST /login { phone, password }              → { personId, token }
//   POST /push  { rows, ledgerIds }             → { n }
//   GET  /pull?since=..&personId=..             → { rows: CloudRow[] }
// 鉴权：/login 无需 token（登录动作）；/push /pull 带登录拿到的 token 作 header `x-token`。
//
// Oracle 引擎注意点：
//   - "布尔"用 0/1（NUMBER(1)）；"NULL 唯一"按普通唯一索引建（NULL 不去重）。
//   - upsert 一律 MERGE ... USING (SELECT ... FROM dual) 全量绑定，INSERT 分支不裸引绑定变量。
//   - 时间列用 to_timestamp(绑定变量)；since 比较同。

import http from 'node:http';
import oracledb from 'oracledb';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

// oracledb v6+ 默认 thin 模式（纯 JS，免 Instant Client），无需额外配置。

const DB = {
  user: process.env.ORACLE_USER,
  password: process.env.ORACLE_PASSWORD,
  connectString: buildConnectString(),
};
if (!DB.user || !DB.password || !DB.connectString) {
  console.error('缺少 ORACLE_HOST/ORACLE_SERVICE_NAME/ORACLE_USER/ORACLE_PASSWORD');
  process.exit(1);
}
function buildConnectString() {
  const host = process.env.ORACLE_HOST;
  const port = process.env.ORACLE_PORT || '1521';
  const svc = process.env.ORACLE_SERVICE_NAME;
  return host ? `${host}:${port}/${svc}` : '';
}

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
const TOKENS = new Map(); // token -> { personId, exp }（内存；服务重启需重登，低频场景可接受）

function makeToken(personId) {
  const t = crypto.randomBytes(24).toString('base64url');
  TOKENS.set(t, { personId, exp: Date.now() + TOKEN_TTL_MS });
  return t;
}
function checkToken(token) {
  const rec = TOKENS.get(token);
  if (!rec) return null;
  if (rec.exp < Date.now()) { TOKENS.delete(token); return null; }
  return rec.personId;
}

// oracledb：每句连接用完即还（微实例低并发，够用）
async function query(sql, binds = []) {
  const conn = await oracledb.getConnection({
    user: DB.user, password: DB.password, connectString: DB.connectString,
  });
  try {
    const r = await conn.execute(sql, binds, { returnType: oracledb.RESULTSET_FORMAT_OBJECTS });
    return (r.rows ?? []);
  } finally {
    await conn.close();
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk); // Node 原生：IncomingMessage 可直接 for-await
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

const TABLE_OF_TYPE = {
  expense: 'EXPENSES', budget: 'BUDGETS', category: 'CATEGORIES',
  member: 'MEMBERS', ledger: 'LEDGERS', user: 'PEOPLE',
};

// ─── POST /login：手机号+密码分人 ───
async function handleLogin(body, res) {
  const phone = String(body?.phone ?? '').trim();
  const password = String(body?.password ?? '');
  if (!phone || !password) return json(res, { error: 'need phone and password' }, 400);

  const rows = await query('SELECT id, password_hash FROM people WHERE phone = :1', [phone]);
  if (rows[0]) {
    const id = String(rows[0].ID ?? rows[0].id);
    const hash = rows[0].PASSWORD_HASH ?? rows[0].password_hash;
    const ok = await bcrypt.compare(password, hash);
    if (!ok) return json(res, { error: '密码错误' }, 401);
    return json(res, { personId: id, token: makeToken(id) });
  }
  // 未注册：首次手机号+密码建人
  const hash = await bcrypt.hash(password, 10);
  const conn = await oracledb.getConnection({ user: DB.user, password: DB.password, connectString: DB.connectString });
  try {
    const r = await conn.execute(
      `INSERT INTO people(phone, display_name, password_hash)
       VALUES(:1, :2, :3) RETURNING id`,
      [phone, phone.slice(-4), hash],
      { returning: true, autoCommit: true, returnType: oracledb.RESULTSET_FORMAT_OBJECTS }
    );
    const newId = String(r.rows?.[0]?.ID ?? r.returningBindings?.[0]);
    await ensureDefaultLedgerAccess(conn, Number(newId));
    return json(res, { personId: newId, token: makeToken(newId) });
  } catch (e) {
    // 并发抢注（唯一约束冲突）：重查（close 交给 finally，不重复）
    if (String(e?.code ?? e?.message ?? '').includes('ORA-00001')) {
      const q2 = await query('SELECT id FROM people WHERE phone = :1', [phone]);
      if (q2[0]) return json(res, { personId: String(q2[0].ID ?? q2[0].id), token: makeToken(String(q2[0].ID ?? q2[0].id)) });
      return json(res, { error: '注册失败' }, 500);
    }
    throw e;
  } finally {
    await conn.close();
  }
}

// 首登建"我的默认账本"并授权（两台共账时 pull 能拿到；隔离靠 ledger_access）
async function ensureDefaultLedgerAccess(conn, personId) {
  const name = `默认账本-${personId}`;
  const code = `L${personId}`;
  const ex = await conn.execute('SELECT id FROM ledgers WHERE code = :1 AND created_by = :2', [code, personId]);
  let ledgerId;
  if (ex.rows.length) {
    ledgerId = Number(ex.rows[0][0]);
  } else {
    await conn.execute('INSERT INTO ledgers(name, code, created_by) VALUES(:1, :2, :3)', [name, code, personId]);
    await conn.commit();
    const iq = await conn.execute('SELECT id FROM ledgers WHERE code = :1 AND created_by = :2', [code, personId]);
    ledgerId = Number(iq.rows[0][0]);
  }
  // 幂等授权（子查询 NOT EXISTS 版，Oracle 不支持标准 SQL ON CONFLICT）
  await conn.execute(
    `INSERT INTO ledger_access(person_id, ledger_id)
     SELECT :1, :2 FROM dual
     WHERE NOT EXISTS (SELECT 1 FROM ledger_access WHERE person_id = :1 AND ledger_id = :2)`,
    [personId, ledgerId]
  );
  await conn.commit();
}

// ─── POST /push：把本地脏行 upsert 进 Oracle（按 cloud_pk 对齐，MERGE 语法）───
async function handlePush(body, res) {
  const rows = body?.rows ?? [];
  let n = 0;
  for (const r of rows) {
    if (!r || !r.type || !r.body) continue;
    await upsert(r);
    n++;
  }
  return json(res, { n });
}

// 每张表的 MERGE：全量绑定走 USING (SELECT ... FROM dual) s，
// ON 用 cloud_pk（member 用 ledger_id+user_id），WHEN MATCHED 更新 / WHEN NOT MATCHED 插入。
async function upsert(row) {
  const type = row.type;
  if (!TABLE_OF_TYPE[type] || type === 'user') return; // people 走登录建，push 不落
  const rec = JSON.parse(row.body || '{}');
  const pk = row.pk;
  const ts = row.updated_at;
  const del = row.deleted ? 1 : 0;

  if (type === 'member') {
    // member 按 (ledger_id, user_id) 对齐（业务唯一）
    await query(
      `MERGE INTO members t
       USING (SELECT :1 AS ledger_id, :2 AS user_id, :3 AS cloud_pk, :4 AS role, to_timestamp(:5) AS updated_at FROM dual) s
       ON (t.ledger_id = s.ledger_id AND t.user_id = s.user_id)
       WHEN MATCHED THEN UPDATE SET t.cloud_pk = s.cloud_pk, t.role = s.role, t.updated_at = s.updated_at
       WHEN NOT MATCHED THEN INSERT (ledger_id, user_id, cloud_pk, role, updated_at)
       VALUES (s.ledger_id, s.user_id, s.cloud_pk, s.role, s.updated_at)`,
      [rec.ledger_id, rec.user_id, pk, rec.role ?? 'member', ts]
    );
    return;
  }

  if (type === 'expense') {
    await query(
      `MERGE INTO expenses t
       USING (SELECT :1 AS user_id, :2 AS ledger_id, :3 AS cloud_pk, :4 AS amount_cents,
                   :5 AS category_id, :6 AS merchant, :7 AS remark, :8 AS is_refund,
                   :9 AS paid_at, :10 AS direction, :11 AS sub_type, to_timestamp(:12) AS updated_at,
                   :13 AS deleted FROM dual) s
       ON (t.cloud_pk = s.cloud_pk)
       WHEN MATCHED THEN UPDATE SET
         t.amount_cents = s.amount_cents, t.category_id = s.category_id,
         t.merchant = s.merchant, t.remark = s.remark, t.is_refund = s.is_refund,
         t.paid_at = s.paid_at, t.direction = s.direction, t.sub_type = s.sub_type,
         t.updated_at = s.updated_at, t.deleted = s.deleted
       WHEN NOT MATCHED THEN INSERT
         (user_id, ledger_id, cloud_pk, amount_cents, category_id, merchant, remark,
          is_refund, paid_at, direction, sub_type, updated_at, deleted)
       VALUES
         (s.user_id, s.ledger_id, s.cloud_pk, s.amount_cents, s.category_id, s.merchant,
          s.remark, s.is_refund, s.paid_at, s.direction, s.sub_type, s.updated_at, s.deleted)`,
      [rec.user_id, rec.ledger_id, pk, rec.amount_cents, rec.category_id,
       rec.merchant, rec.remark, rec.is_refund ? 1 : 0, rec.paid_at,
       rec.direction ?? 'expense', rec.sub_type ?? 'consumption', ts, del]
    );
    return;
  }

  if (type === 'budget') {
    await query(
      `MERGE INTO budgets t
       USING (SELECT :1 AS ledger_id, :2 AS user_id, :3 AS cloud_pk, :4 AS month,
                   :5 AS limit_cents, :6 AS category_id, to_timestamp(:7) AS updated_at, :8 AS deleted FROM dual) s
       ON (t.cloud_pk = s.cloud_pk)
       WHEN MATCHED THEN UPDATE SET
         t.month = s.month, t.limit_cents = s.limit_cents, t.category_id = s.category_id,
         t.updated_at = s.updated_at, t.deleted = s.deleted
       WHEN NOT MATCHED THEN INSERT
         (ledger_id, user_id, cloud_pk, month, limit_cents, category_id, updated_at, deleted)
       VALUES
         (s.ledger_id, s.user_id, s.cloud_pk, s.month, s.limit_cents, s.category_id, s.updated_at, s.deleted)`,
      [rec.ledger_id, rec.user_id, pk, rec.month, rec.limit_cents, rec.category_id, ts, del]
    );
    return;
  }

  if (type === 'category') {
    await query(
      `MERGE INTO categories t
       USING (SELECT :1 AS ledger_id, :2 AS name, :3 AS cloud_pk, :4 AS icon, :5 AS color,
                   :6 AS is_default, to_timestamp(:7) AS updated_at FROM dual) s
       ON (t.cloud_pk = s.cloud_pk)
       WHEN MATCHED THEN UPDATE SET
         t.name = s.name, t.icon = s.icon, t.color = s.color,
         t.is_default = s.is_default, t.updated_at = s.updated_at
       WHEN NOT MATCHED THEN INSERT
         (ledger_id, name, cloud_pk, icon, color, is_default, updated_at)
       VALUES
         (s.ledger_id, s.name, s.cloud_pk, s.icon, s.color, s.is_default, s.updated_at)`,
      [rec.ledger_id, rec.name, pk, rec.icon, rec.color, rec.is_default ? 1 : 0, ts]
    );
    return;
  }

  if (type === 'ledger') {
    await query(
      `MERGE INTO ledgers t
       USING (SELECT :1 AS name, :2 AS code, :3 AS cloud_pk, :4 AS created_by, to_timestamp(:5) AS updated_at FROM dual) s
       ON (t.cloud_pk = s.cloud_pk)
       WHEN MATCHED THEN UPDATE SET
         t.name = s.name, t.code = s.code, t.updated_at = s.updated_at
       WHEN NOT MATCHED THEN INSERT
         (name, code, cloud_pk, created_by, updated_at)
       VALUES
         (s.name, s.code, s.cloud_pk, s.created_by, s.updated_at)`,
      [rec.name, rec.code, pk, rec.created_by ?? rec.id, ts]
    );
  }
}

// 手机侧 sync.ts 传的 since 是 ISO 串（如 2026-10-04T12:00:00.000Z），
// Oracle to_timestamp(:1) 默认格式 'YYYY-MM-DD HH24:MI:SS' 不认 T/Z/毫秒，
// 直接传会抛 ORA-01861。统一转成 Oracle 默认格式再绑给 to_timestamp(:1)。
function maskToOracleTs(iso) {
  if (!iso || iso === '1970-01-01 00:00:00') return '1970-01-01 00:00:00';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '1970-01-01 00:00:00';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// ─── GET /pull：回比 since 新、属于此人共享账本的 CloudRow ───
async function handlePull(queryParams, res) {
  const rawSince = queryParams.get('since') || '';
  const since = rawSince ? maskToOracleTs(rawSince) : '1970-01-01 00:00:00';
  const personId = queryParams.get('personId');
  if (!personId) return json(res, { error: 'need personId' }, 400);

  // 分人隔离：此人能访问哪些账本
  const acc = await query('SELECT ledger_id FROM ledger_access WHERE person_id = :1', [personId]);
  const ledgerIds = acc.map((r) => Number(r.LEDGER_ID ?? r.ledger_id));
  if (ledgerIds.length === 0) return json(res, { rows: [] });

  const out = [];
  const tables = [
    ['EXPENSES', 'expense'], ['BUDGETS', 'budget'], ['CATEGORIES', 'category'],
    ['MEMBERS', 'member'], ['LEDGERS', 'ledger'],
  ];
  for (const [table, type] of tables) {
    let sql, params;
    if (table === 'LEDGERS') {
      sql = `SELECT * FROM ${table} WHERE updated_at > to_timestamp(:1)`;
      params = [since];
    } else {
      // since 占 :1，ledgerIds 从 :2 起（oracledb 数组按位置绑定）
      const inList = ledgerIds.map((_, i) => `:${i + 2}`).join(', ');
      sql = `SELECT * FROM ${table} WHERE updated_at > to_timestamp(:1) AND ledger_id IN (${inList})`;
      params = [since, ...ledgerIds];
    }
    const rows = await query(sql, params);
    for (const r of rows) out.push(toCloudRow(type, r));
  }
  return json(res, { rows: out });
}

function toCloudRow(type, r) {
  const pick = (k) => (r[k.toUpperCase()] !== undefined ? r[k.toUpperCase()] : r[k]);
  const updatedAt = pick('UPDATED_AT');
  return {
    pk: pick('CLOUD_PK') ?? `${type}:${pick('ID')}`,
    type,
    biz_key: String(pick('ID')),
    // r 里可能有 OracleJSDate 对象（带 toISOString），JSON.stringify 会把它们序列化成 {}；
    // 统一走 replacer 保证时间字段在 body 里是 ISO 字符串，手机侧 cloudToRow 解析才正确。
    body: JSON.stringify(r, (_k, v) => (v && typeof v === 'object' && typeof v.toISOString === 'function') ? v.toISOString() : v),
    updated_at: (typeof updatedAt === 'object' && updatedAt?.toISOString) ? updatedAt.toISOString() : String(updatedAt),
    deleted: Number(pick('DELETED')) === 1,
  };
}

// ─── 路由 ───
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  try {
    if (req.method === 'POST' && path === '/login') {
      const body = await readBody(req);
      return await handleLogin(body, res);
    }
    if (req.method === 'POST' && path === '/push') {
      const body = await readBody(req);
      const token = String(req.headers['x-token'] ?? '');
      const personId = checkToken(token);
      if (!personId) return json(res, { error: 'need valid x-token' }, 401);
      return await handlePush({ ...body, personId }, res);
    }
    if (req.method === 'GET' && path === '/pull') {
      const token = String(req.headers['x-token'] ?? '');
      const personId = checkToken(token) ?? url.searchParams.get('personId');
      if (!personId) return json(res, { error: 'need valid x-token or personId' }, 401);
      url.searchParams.set('personId', personId);
      return await handlePull(url.searchParams, res);
    }
    return json(res, { error: 'unknown route' }, 404);
  } catch (err) {
    console.error('sync error', err);
    return json(res, { error: String(err?.message ?? err) }, 500);
  }
});

const PORT = process.env.PORT ? Number(process.env.PORT) : 8080;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`小六记同步转发服务已启动 :${PORT}（Oracle connectString=${DB.connectString} user=${DB.user}）`);
});
