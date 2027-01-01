-- 小六记 · 双手机共账云同步 · Cloudflare D1 (SQLite) 建表脚本
-- 幂等可重复执行：npx wrangler d1 execute xiaoliuji-sync --remote --file=./schema.sql
-- 注意：ledger_id 为账本全局 UUID（TEXT）。若旧库已按 INTEGER 建过，
-- 因 Worker 此前未正式部署，建议删库重建；已有数据则需手工迁移类型。

-- 1. 云端用户表（手机号 + 加盐 PBKDF2 密码哈希）
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 2. 登录会话表（持久化 Token，避免无服务器节点切换/重启掉线）
CREATE TABLE IF NOT EXISTS sync_sessions (
  token TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_sessions_person ON sync_sessions(person_id);

-- 3. 账本访问权限表（ledger_id = 账本全局 UUID；权限只能来自建账本认领或共享）
CREATE TABLE IF NOT EXISTS ledger_access (
  person_id INTEGER NOT NULL,
  ledger_id TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (person_id, ledger_id)
);

-- 4. 通用同步信封表（pk = type:UUID；ledger_id = 账本全局 UUID）
CREATE TABLE IF NOT EXISTS sync_rows (
  pk TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ledger_id TEXT NOT NULL DEFAULT '',
  biz_key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  owner_person_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_rows_ledger_updated ON sync_rows(ledger_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_rows_owner_updated ON sync_rows(owner_person_id, updated_at);

-- 5. 登录失败限流表（按手机号计数，达上限锁定 15 分钟）
CREATE TABLE IF NOT EXISTS login_attempts (
  phone TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  locked_until TEXT NOT NULL DEFAULT ''
);

-- 6. OCR 配置随账号同步（每人一份；config 为 JSON，含百度 API Key/Secret，仅本人 token 可读写）
CREATE TABLE IF NOT EXISTS ocr_configs (
  person_id INTEGER PRIMARY KEY,
  config TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 7. OCR 用量账号级计数（双手机合计；version=accurate/general，period=YYYY-MM）
CREATE TABLE IF NOT EXISTS ocr_usage (
  person_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (person_id, period, version)
);
