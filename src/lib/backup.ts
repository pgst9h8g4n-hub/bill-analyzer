// 整库全量备份与事务恢复（防浏览器清缓存/换设备丢数据）
// 注意：刻意不导出 settings 表，避免将本地保存的 OCR API Key / Secret Key 明文写入备份文件。

import { db } from '$lib/db';
import type { User, Ledger, LedgerMember, Category, Expense, Budget } from '$lib/db';

export interface BackupTables {
  users: User[];
  ledgers: Ledger[];
  members: LedgerMember[];
  categories: Category[];
  expenses: Expense[];
  budgets: Budget[];
}

export interface BackupPayload {
  app: 'xiaoliuji';
  schemaVersion: 1;
  exportedAt: string;
  tables: BackupTables;
}

export interface BackupSummary {
  exportedAt: string;
  ledgers: number;
  expenses: number;
  categories: number;
  budgets: number;
  users: number;
}

export type BackupValidationResult =
  | { ok: true; payload: BackupPayload; summary: BackupSummary }
  | { ok: false; error: string };

const REQUIRED_TABLES: (keyof BackupTables)[] = [
  'users',
  'ledgers',
  'members',
  'categories',
  'expenses',
  'budgets'
];

export async function exportFullBackup(): Promise<{
  json: string;
  filename: string;
  summary: BackupSummary;
}> {
  const [users, ledgers, members, categories, expenses, budgets] = await Promise.all([
    db.users.toArray(),
    db.ledgers.toArray(),
    db.members.toArray(),
    db.categories.toArray(),
    db.expenses.toArray(),
    db.budgets.toArray()
  ]);

  const exportedAt = new Date().toISOString();
  const payload: BackupPayload = {
    app: 'xiaoliuji',
    schemaVersion: 1,
    exportedAt,
    tables: { users, ledgers, members, categories, expenses, budgets }
  };

  const dateTag = exportedAt.slice(0, 10);
  return {
    json: JSON.stringify(payload, null, 2),
    filename: `小六记_全量备份_${dateTag}.json`,
    summary: {
      exportedAt,
      ledgers: ledgers.length,
      expenses: expenses.length,
      categories: categories.length,
      budgets: budgets.length,
      users: users.length
    }
  };
}

export function parseAndValidateBackup(raw: string): BackupValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: '文件不是有效的 JSON 格式' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: '备份文件内容格式不正确' };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.app !== 'xiaoliuji' || obj.schemaVersion !== 1) {
    return { ok: false, error: '不是小六记全量备份文件（缺少版本标识）' };
  }

  if (!obj.tables || typeof obj.tables !== 'object') {
    return { ok: false, error: '备份文件缺少数据表内容' };
  }

  const tables = obj.tables as Record<string, unknown>;
  for (const key of REQUIRED_TABLES) {
    if (!Array.isArray(tables[key])) {
      return { ok: false, error: `备份文件缺少或损坏数据表：${key}` };
    }
  }

  const payload = obj as unknown as BackupPayload;
  return {
    ok: true,
    payload,
    summary: {
      exportedAt: typeof payload.exportedAt === 'string' ? payload.exportedAt : '',
      ledgers: payload.tables.ledgers.length,
      expenses: payload.tables.expenses.length,
      categories: payload.tables.categories.length,
      budgets: payload.tables.budgets.length,
      users: payload.tables.users.length
    }
  };
}

// 在单个 Dexie 读写事务中原子恢复：任意一步异常自动回滚，绝不破坏原数据。
export async function importFullBackup(payload: BackupPayload): Promise<BackupSummary> {
  const { users, ledgers, members, categories, expenses, budgets } = payload.tables;

  await db.transaction(
    'rw',
    [db.users, db.ledgers, db.members, db.categories, db.expenses, db.budgets, db.settings],
    async () => {
      await Promise.all([
        db.users.clear(),
        db.ledgers.clear(),
        db.members.clear(),
        db.categories.clear(),
        db.expenses.clear(),
        db.budgets.clear()
      ]);

      if (users.length) await db.users.bulkPut(users);
      if (ledgers.length) await db.ledgers.bulkPut(ledgers);
      if (members.length) await db.members.bulkPut(members);
      if (categories.length) await db.categories.bulkPut(categories);
      if (expenses.length) await db.expenses.bulkPut(expenses);
      if (budgets.length) await db.budgets.bulkPut(budgets);

      if (ledgers.length && ledgers[0].id != null) {
        await db.settings.put({ key: 'active_ledger', value: String(ledgers[0].id) });
      }
    }
  );

  return {
    exportedAt: payload.exportedAt,
    ledgers: ledgers.length,
    expenses: expenses.length,
    categories: categories.length,
    budgets: budgets.length,
    users: users.length
  };
}
