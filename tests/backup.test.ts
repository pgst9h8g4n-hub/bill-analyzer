import { beforeEach, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db } from '$lib/db';
import { exportFullBackup, parseAndValidateBackup, importFullBackup } from '$lib/backup';

beforeEach(async () => {
  await Promise.all([
    db.users.clear(),
    db.ledgers.clear(),
    db.members.clear(),
    db.categories.clear(),
    db.expenses.clear(),
    db.budgets.clear(),
    db.settings.clear()
  ]);
});

describe('整库全量备份与恢复', () => {
  it('导出包含 6 张业务表且不泄露 settings 中的 OCR 密钥', async () => {
    await db.users.put({ id: 1, username: 'alice', password_hash: 'h', created_at: '2026-01-01' });
    await db.ledgers.put({ id: 1, name: '日常账本', created_by: 1, code: 'ABC123', created_at: '2026-01-01' });
    await db.categories.put({ id: 1, ledger_id: 1, name: '餐饮', icon: '🍜', color: '#f97316', is_default: true });
    await db.expenses.put({
      id: 1,
      user_id: 1,
      ledger_id: 1,
      amount_cents: 2500,
      category_id: 1,
      merchant: '早餐店',
      is_refund: false,
      paid_at: '2026-10-01',
      created_at: '2026-10-01'
    });
    await db.budgets.put({ id: 1, ledger_id: 1, user_id: 1, month: '2026-10', limit_cents: 300000, category_id: null });
    await db.settings.put({ key: 'ocr_config', value: JSON.stringify({ apiKey: 'SECRET_KEY_123' }) });

    const { json, filename, summary } = await exportFullBackup();
    expect(filename).toMatch(/^小六记_全量备份_\d{4}-\d{2}-\d{2}\.json$/);
    expect(summary).toMatchObject({ ledgers: 1, expenses: 1, categories: 1, budgets: 1, users: 1 });
    expect(json).not.toContain('SECRET_KEY_123');
    expect(json).not.toContain('ocr_config');
  });

  it('损坏文件或非本应用 JSON 会被安全拦截', () => {
    expect(parseAndValidateBackup('not-json').ok).toBe(false);
    expect(parseAndValidateBackup('{"app":"other"}').ok).toBe(false);
    expect(parseAndValidateBackup('{"app":"xiaoliuji","schemaVersion":1,"tables":{"users":[]}}').ok).toBe(false);
  });

  it('事务恢复能 100% 还原数据并重置 active_ledger', async () => {
    await db.users.put({ id: 1, username: 'alice', password_hash: 'h', created_at: '2026-01-01' });
    await db.ledgers.put({ id: 5, name: '家庭账本', created_by: 1, code: 'FAM888', created_at: '2026-01-01' });
    await db.expenses.put({
      id: 9,
      user_id: 1,
      ledger_id: 5,
      amount_cents: 9900,
      category_id: 1,
      merchant: '超市',
      is_refund: false,
      paid_at: '2026-10-05',
      created_at: '2026-10-05'
    });

    const { json } = await exportFullBackup();

    // 模拟清空后写入脏数据
    await db.expenses.clear();
    await db.ledgers.clear();
    await db.ledgers.put({ id: 99, name: '临时账本', created_by: 1, code: 'TMP', created_at: '2026-12-01' });

    const validated = parseAndValidateBackup(json);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    await importFullBackup(validated.payload);

    expect(await db.ledgers.count()).toBe(1);
    expect((await db.ledgers.get(5))?.name).toBe('家庭账本');
    expect((await db.expenses.get(9))?.amount_cents).toBe(9900);
    expect((await db.settings.get('active_ledger'))?.value).toBe('5');
  });
});
