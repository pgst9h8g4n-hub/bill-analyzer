// 多图 OCR「待核对」纯逻辑：校验与疑似重复判定（可单测，不依赖 DB/DOM）。

export interface BatchReviewItem {
  amount: string;
  merchant: string;
  time: string;
  categoryId: number;
}

export interface ExistingExpenseLike {
  amount_cents: number;
  merchant?: string;
  paid_at: string;
}

// 校验一张待核对卡片，返回问题列表（空 = 可入库）。
// 金额必填且 >0；分类必填（>0）；日期必填。
export function validateBatchItem(item: BatchReviewItem): string[] {
  const errors: string[] = [];
  const amount = parseFloat(item.amount);
  if (!item.amount.trim() || isNaN(amount) || amount <= 0) errors.push('金额必填且须大于 0');
  if (!item.categoryId || item.categoryId <= 0) errors.push('请选择分类');
  if (!item.time.trim()) errors.push('请选择日期');
  return errors;
}

export function isBatchItemValid(item: BatchReviewItem): boolean {
  return validateBatchItem(item).length === 0;
}

// 疑似重复：与已有账目同日期（天）+ 同金额 + 同商户（商户非空、忽略大小写与首尾空格）。
export function isSuspectedDuplicate(item: BatchReviewItem, existing: ExistingExpenseLike[]): boolean {
  const merchant = item.merchant.trim().toLowerCase();
  if (!merchant) return false;
  const amount = parseFloat(item.amount);
  if (isNaN(amount) || amount <= 0) return false;
  const cents = Math.round(amount * 100);
  const day = item.time.slice(0, 10);
  if (!day) return false;
  return existing.some(
    (e) => e.amount_cents === cents && e.paid_at.slice(0, 10) === day && (e.merchant ?? '').trim().toLowerCase() === merchant
  );
}
