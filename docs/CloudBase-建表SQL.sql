-- 小六记 · 腾讯云 CloudBase PostgresSQL 建表脚本
-- 在 CloudBase 控制台的「数据库 / SQL 管理」里对 `ledger` 库执行一次。
-- 5 张表 + 每张一个 updated_at 时间戳（拉取用：只拉比本地新的）。
-- 说明：id 用业务键（云端不需要自增主键，用 uuid 或直接业务键）。

-- 1) 账本
CREATE TABLE IF NOT EXISTS ledgers (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  code        TEXT,
  created_by  BIGINT,
  created_at  TIMESTAMPTZ DEFAULT now(),
  updated_at  TIMESTAMPTZ DEFAULT now()
);

-- 2) 成员（谁在哪个账本里）
CREATE TABLE IF NOT EXISTS members (
  id          BIGSERIAL PRIMARY KEY,
  ledger_id   BIGINT NOT NULL,
  user_id     BIGINT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member',
  joined_at   TIMESTAMPTZ DEFAULT now(),
  updated_at  TIMESTAMPTZ DEFAULT now(),
  UNIQUE (ledger_id, user_id)
);

-- 3) 分类
CREATE TABLE IF NOT EXISTS categories (
  id          BIGSERIAL PRIMARY KEY,
  ledger_id   BIGINT NOT NULL,
  name        TEXT NOT NULL,
  icon        TEXT,
  color       TEXT,
  is_default  BOOLEAN DEFAULT false,
  updated_at  TIMESTAMPTZ DEFAULT now()
);

-- 4) 消费（核心，量大）
CREATE TABLE IF NOT EXISTS expenses (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT NOT NULL,
  ledger_id      BIGINT NOT NULL,
  amount_cents   BIGINT NOT NULL,
  category_id    BIGINT NOT NULL,
  merchant       TEXT,
  remark         TEXT,
  is_refund      BOOLEAN DEFAULT false,
  paid_at        TEXT NOT NULL,          -- 形如 2026-10-04
  direction      TEXT DEFAULT 'expense',
  sub_type       TEXT DEFAULT 'consumption',
  created_at     TIMESTAMPTZ DEFAULT now(),
  updated_at     TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expenses_ledger_paid ON expenses (ledger_id, paid_at);
CREATE INDEX IF NOT EXISTS idx_expenses_updated ON expenses (updated_at);

-- 5) 预算
CREATE TABLE IF NOT EXISTS budgets (
  id          BIGSERIAL PRIMARY KEY,
  ledger_id   BIGINT NOT NULL,
  user_id     BIGINT NOT NULL,
  month       TEXT NOT NULL,             -- 形如 2026-10
  limit_cents BIGINT NOT NULL,
  category_id BIGINT,                    -- 总预算为 NULL（沿用本地口径）
  updated_at  TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_budgets_ledger_month ON budgets (ledger_id, month);
CREATE INDEX IF NOT EXISTS idx_budgets_updated ON budgets (updated_at);

-- 每张表都要 updated_at（拉取/本地优先合并的基准）：上面已默认 now()，
-- 写/改数据时务必 UPDATE updated_at = now()（代码侧封装好）。
