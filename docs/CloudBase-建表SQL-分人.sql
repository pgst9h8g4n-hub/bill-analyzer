-- 小六记 · 分人版云端建表（腾讯云 CloudBase PostgresSQL）
-- 在 CloudBase 控制台「数据库 / SQL 编辑器」对默认库执行一次。
-- 相比"共用版"多了 people（云用户）表 + ledger_access（共享账本）表，
-- 实现"两台手机各登各手机号、按共享账本隔离"。
-- 各数据表都带 cloud_pk（云端主键反查，手机侧 localToCloud 算出、pull 按它对齐本地）
-- 和 updated_at（增量拉取基准）。表是空的，重跑无副作用。

-- 云用户（每个手机号一个）
CREATE TABLE IF NOT EXISTS people (
  id           BIGSERIAL PRIMARY KEY,
  phone        TEXT UNIQUE NOT NULL,      -- 手机号（先按明文存，合规要求可再脱敏）
  display_name TEXT,
  created_at   TIMESTAMPTZ DEFAULT now()
);

-- 共享账本：哪个 person 拥有/可访问哪些账本
CREATE TABLE IF NOT EXISTS ledger_access (
  person_id  BIGINT NOT NULL,
  ledger_id  BIGINT NOT NULL,
  PRIMARY KEY (person_id, ledger_id)
);

-- 下面 5 张数据表（带 cloud_pk + updated_at）
CREATE TABLE IF NOT EXISTS ledgers (
  id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, code TEXT,
  cloud_pk TEXT,
  created_by BIGINT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS members (
  id BIGSERIAL PRIMARY KEY, ledger_id BIGINT NOT NULL, user_id BIGINT NOT NULL,
  cloud_pk TEXT,
  role TEXT NOT NULL DEFAULT 'member', joined_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(), UNIQUE (ledger_id, user_id)
);

CREATE TABLE IF NOT EXISTS categories (
  id BIGSERIAL PRIMARY KEY, ledger_id BIGINT NOT NULL, name TEXT NOT NULL,
  cloud_pk TEXT,
  icon TEXT, color TEXT, is_default BOOLEAN DEFAULT false,
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS expenses (
  id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, ledger_id BIGINT NOT NULL,
  cloud_pk TEXT,
  amount_cents BIGINT NOT NULL, category_id BIGINT NOT NULL,
  merchant TEXT, remark TEXT, is_refund BOOLEAN DEFAULT false,
  paid_at TEXT NOT NULL, direction TEXT DEFAULT 'expense',
  sub_type TEXT DEFAULT 'consumption',
  created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(),
  deleted BOOLEAN DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_expenses_ledger ON expenses (ledger_id);
CREATE INDEX IF NOT EXISTS idx_expenses_updated ON expenses (updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_cloud_pk ON expenses (cloud_pk) WHERE cloud_pk IS NOT NULL;

CREATE TABLE IF NOT EXISTS budgets (
  id BIGSERIAL PRIMARY KEY, ledger_id BIGINT NOT NULL, user_id BIGINT NOT NULL,
  cloud_pk TEXT,
  month TEXT NOT NULL, limit_cents BIGINT NOT NULL, category_id BIGINT,
  updated_at TIMESTAMPTZ DEFAULT now(), deleted BOOLEAN DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_budgets_ledger ON budgets (ledger_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budgets_cloud_pk ON budgets (cloud_pk) WHERE cloud_pk IS NOT NULL;
