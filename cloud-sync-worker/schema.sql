-- 小六记 · 双手机共账云同步 · Cloudflare D1 (SQLite) 建表脚本
-- 幂等可重复执行：npx wrangler d1 execute xiaoliuji-sync --remote --file=./schema.sql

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

-- 3. 账本访问权限表（实现分人隔离与双手机共享同一账本）
CREATE TABLE IF NOT EXISTS ledger_access (
  person_id INTEGER NOT NULL,
  ledger_id INTEGER NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (person_id, ledger_id)
);

-- 4. 通用同步信封表（直接存储前端 CloudRow，本地加字段时云端免改表）
CREATE TABLE IF NOT EXISTS sync_rows (
  pk TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ledger_id INTEGER NOT NULL DEFAULT 0,
  biz_key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  owner_person_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_rows_ledger_updated ON sync_rows(ledger_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_rows_owner_updated ON sync_rows(owner_person_id, updated_at);
