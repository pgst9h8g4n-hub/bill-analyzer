import { describe, it, expect } from 'vitest';
import { validateBatchItem, isBatchItemValid, isSuspectedDuplicate } from '../src/lib/ocr/batch-review';

const ok = { amount: '50.00', merchant: '招行代金券', time: '2027-01-01T19:22', categoryId: 3 };

describe('validateBatchItem', () => {
  it('完整卡片可入库', () => {
    expect(validateBatchItem(ok)).toEqual([]);
    expect(isBatchItemValid(ok)).toBe(true);
  });
  it('金额为空/非数字/<=0 标问题', () => {
    expect(validateBatchItem({ ...ok, amount: '' }).length).toBeGreaterThan(0);
    expect(validateBatchItem({ ...ok, amount: 'abc' }).length).toBeGreaterThan(0);
    expect(validateBatchItem({ ...ok, amount: '0' }).length).toBeGreaterThan(0);
    expect(validateBatchItem({ ...ok, amount: '-5' }).length).toBeGreaterThan(0);
  });
  it('无分类/无日期标问题', () => {
    expect(validateBatchItem({ ...ok, categoryId: 0 }).length).toBeGreaterThan(0);
    expect(validateBatchItem({ ...ok, time: '' }).length).toBeGreaterThan(0);
  });
});

describe('isSuspectedDuplicate', () => {
  const existing = [{ amount_cents: 5000, merchant: '招行代金券', paid_at: '2027-01-01T19:22:00' }];
  it('同日期+同金额+同商户判重复', () => {
    expect(isSuspectedDuplicate(ok, existing)).toBe(true);
    expect(isSuspectedDuplicate({ ...ok, time: '2027-01-01T08:00' }, existing)).toBe(true);
  });
  it('金额/日期/商户任一不同不判重复', () => {
    expect(isSuspectedDuplicate({ ...ok, amount: '51' }, existing)).toBe(false);
    expect(isSuspectedDuplicate({ ...ok, time: '2027-01-02T19:22' }, existing)).toBe(false);
    expect(isSuspectedDuplicate({ ...ok, merchant: '别的店' }, existing)).toBe(false);
  });
  it('商户为空或金额无效不判重复', () => {
    expect(isSuspectedDuplicate({ ...ok, merchant: '' }, existing)).toBe(false);
    expect(isSuspectedDuplicate({ ...ok, amount: '' }, existing)).toBe(false);
  });
});
