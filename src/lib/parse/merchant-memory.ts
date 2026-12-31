// 商户 → 分类自学习记忆 + 金额简易算式解析
// 持久化在 db.settings（不改 IndexedDB schema 版本），用户改过一次某商户的分类后，
// 下次手记或 OCR 识别到同一商户时优先自动命中该分类。

import { db, UNSORTED_CATEGORY_NAME } from '$lib/db';

const MEMORY_KEY = 'merchant_category_memory';
const MAX_ENTRIES = 300;

export type MerchantMemoryMap = Record<string, string>;

function normalizeMerchantKey(merchant: string): string {
  return (merchant || '').trim().toLowerCase().replace(/\s+/g, '');
}

export async function loadMerchantMemory(): Promise<MerchantMemoryMap> {
  try {
    const rec = await db.settings.get(MEMORY_KEY);
    if (!rec?.value) return {};
    const parsed = JSON.parse(rec.value);
    return parsed && typeof parsed === 'object' ? (parsed as MerchantMemoryMap) : {};
  } catch {
    return {};
  }
}

export async function learnMerchantCategory(merchant: string, categoryName: string): Promise<void> {
  const key = normalizeMerchantKey(merchant);
  const cat = (categoryName || '').trim();
  if (key.length < 2 || !cat || cat === UNSORTED_CATEGORY_NAME) return;
  try {
    const map = await loadMerchantMemory();
    if (map[key] === cat) return;
    // 重新插入以维持最近使用顺序，超出上限裁剪最老记录
    delete map[key];
    map[key] = cat;
    const keys = Object.keys(map);
    if (keys.length > MAX_ENTRIES) {
      for (const oldKey of keys.slice(0, keys.length - MAX_ENTRIES)) {
        delete map[oldKey];
      }
    }
    await db.settings.put({ key: MEMORY_KEY, value: JSON.stringify(map) });
  } catch {
    // 自学习为锦上添花，绝不阻塞记账主流程
  }
}

export async function lookupLearnedCategory(merchant: string): Promise<string> {
  const key = normalizeMerchantKey(merchant);
  if (key.length < 2) return '';
  const map = await loadMerchantMemory();
  if (map[key]) return map[key];
  // 次优：按长度降序做包含匹配（如 "老王面馆(总店)" 命中 "老王面馆"）
  const candidates = Object.keys(map).sort((a, b) => b.length - a.length);
  for (const k of candidates) {
    if (k.length >= 2 && (key.includes(k) || k.includes(key))) {
      return map[k];
    }
  }
  return '';
}

// 安全解析金额输入框里的简单加减算式（如 "38.5+12-5" → 45.5），不使用 eval
export function evaluateAmountExpression(raw: string): number | null {
  const s = (raw || '').trim().replace(/[＋]/g, '+').replace(/[－−]/g, '-').replace(/\s+/g, '');
  if (!s) return null;
  // 只允许数字、小数点与 + / - 运算符
  if (!/^[+-]?\d+(?:\.\d{1,2})?(?:[+-]\d+(?:\.\d{1,2})?)*$/.test(s)) {
    return null;
  }
  const tokens = s.match(/[+-]?\d+(?:\.\d{1,2})?/g);
  if (!tokens || tokens.length === 0) return null;
  let totalCents = 0;
  for (const t of tokens) {
    const val = parseFloat(t);
    if (Number.isNaN(val)) return null;
    totalCents += Math.round(val * 100);
  }
  if (totalCents <= 0 || totalCents > 99_999_900) return null;
  return totalCents / 100;
}
