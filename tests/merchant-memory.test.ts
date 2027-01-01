import { beforeEach, describe, it, expect } from 'vitest';
import 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { db, UNSORTED_CATEGORY_NAME } from '$lib/db';
import {
  learnMerchantCategory,
  lookupLearnedCategory,
  evaluateAmountExpression
} from '$lib/parse/merchant-memory';
import {
  getTemplates,
  saveTemplate,
  deleteTemplate,
  getDueRecurringTemplates,
  markTemplateDoneForMonth
} from '$lib/db/templates';
import { getPeriodComparison, getPeriodSpenderStats } from '$lib/db/stats';

beforeEach(async () => {
  await db.settings.clear();
});

describe('商户自学习记忆、常用模板与金额算式', () => {
  it('能记住商户到分类的映射、支持覆盖更新与模糊包含命中', async () => {
    await learnMerchantCategory('楼下老王面馆', '餐饮');
    expect(await lookupLearnedCategory('楼下老王面馆')).toBe('餐饮');
    // 模糊包含：分店后缀也能命中
    expect(await lookupLearnedCategory('楼下老王面馆(高新店)')).toBe('餐饮');

    // 用户修正分类后应覆盖旧记忆
    await learnMerchantCategory('楼下老王面馆', '购物');
    expect(await lookupLearnedCategory('楼下老王面馆')).toBe('购物');

    // 不学习"待整理"或单字商户
    await learnMerchantCategory('某小店', UNSORTED_CATEGORY_NAME);
    expect(await lookupLearnedCategory('某小店')).toBe('');
    await learnMerchantCategory('店', '餐饮');
    expect(await lookupLearnedCategory('店')).toBe('');
  });

  it('常用固定支出模板支持保存、同名覆盖与删除', async () => {
    const t1 = await saveTemplate({
      title: '房贷月供',
      amount: '3500',
      categoryName: '住房',
      merchant: '建设银行房贷',
      remark: '每月10日'
    });
    expect((await getTemplates())).toHaveLength(1);

    // 同名保存覆盖更新
    await saveTemplate({
      title: '房贷月供',
      amount: '3450',
      categoryName: '住房',
      merchant: '建设银行房贷',
      remark: '降息后'
    });
    const list = await getTemplates();
    expect(list).toHaveLength(1);
    expect(list[0].amount).toBe('3450');

    await deleteTemplate(list[0].id);
    expect(await getTemplates()).toHaveLength(0);
    expect(t1.id).toBeTruthy();
  });

  it('金额简易加减算式能安全计算并拦截非法表达式', () => {
    expect(evaluateAmountExpression('38.50')).toBe(38.5);
    expect(evaluateAmountExpression('38.5+12')).toBe(50.5);
    expect(evaluateAmountExpression('100 - 25.5 + 4.5')).toBe(79);
    expect(evaluateAmountExpression('18.5＋6.5')).toBe(25);
    expect(evaluateAmountExpression('10-20')).toBeNull(); // 非正数拒绝
    expect(evaluateAmountExpression('alert(1)')).toBeNull(); // 非法字符拒绝
    expect(evaluateAmountExpression('')).toBeNull();
  });

  it('周期性固定账单按扣款日到期提醒，入账或跳过后当月不重复提醒', async () => {
    const tpl = await saveTemplate({
      title: '房贷',
      amount: '3500',
      categoryName: '住房',
      merchant: '建设银行',
      remark: '',
      dayOfMonth: 10
    });

    // 9 号未到期
    expect(await getDueRecurringTemplates(new Date('2026-12-09T10:00:00'))).toHaveLength(0);
    // 10 号到期
    const due = await getDueRecurringTemplates(new Date('2026-12-10T10:00:00'));
    expect(due).toHaveLength(1);
    expect(due[0].title).toBe('房贷');

    // 标记本月已处理后不再提醒
    await markTemplateDoneForMonth(tpl.id, '2026-12');
    expect(await getDueRecurringTemplates(new Date('2026-12-15T10:00:00'))).toHaveLength(0);

    // 次月 10 号再次到期提醒
    expect(await getDueRecurringTemplates(new Date('2027-01-10T10:00:00'))).toHaveLength(1);
  });

  it('统计页环比/同比与家庭双人支出分布计算准确', async () => {
    await db.expenses.clear();
    await db.users.clear();
    await db.users.put({ id: 1, username: '13800001111', password_hash: 'h', created_at: '2026-01-01' });
    await db.users.put({ id: 2, username: '13900002222', password_hash: 'h', created_at: '2026-01-01' });

    // 上月 2026-11 支出 200 元；去年同月 2025-12 支出 100 元；本月 2026-12 成员1花 150 元 + 成员2花 50 元 = 200 元（实际再加一笔 50 = 250）
    await db.expenses.bulkAdd([
      { user_id: 1, ledger_id: 7, amount_cents: 20000, category_id: 1, is_refund: false, paid_at: '2026-11-12', created_at: '2026-11-12', direction: 'expense', subType: 'consumption' } as any,
      { user_id: 1, ledger_id: 7, amount_cents: 10000, category_id: 1, is_refund: false, paid_at: '2025-12-12', created_at: '2025-12-12', direction: 'expense', subType: 'consumption' } as any,
      { user_id: 1, ledger_id: 7, amount_cents: 15000, category_id: 1, created_by_name: '陈航', is_refund: false, paid_at: '2026-12-05', created_at: '2026-12-05', direction: 'expense', subType: 'consumption' } as any,
      { user_id: 1, ledger_id: 7, amount_cents: 10000, category_id: 1, created_by_name: '妻子', is_refund: false, paid_at: '2026-12-06', created_at: '2026-12-06', direction: 'expense', subType: 'consumption' } as any
    ]);

    const cmp = await getPeriodComparison(7, '2026-12');
    expect(cmp.mom?.value).toBe(25000);
    expect(cmp.mom?.prev).toBe(20000);
    expect(cmp.mom?.ratio).toBeCloseTo(0.25, 4);
    expect(cmp.yoy?.prev).toBe(10000);
    expect(cmp.yoy?.ratio).toBeCloseTo(1.5, 4);

    const spenders = await getPeriodSpenderStats(7, '2026-12');
    expect(spenders).toHaveLength(2);
    expect(spenders[0]).toMatchObject({ name: '陈航', total: 15000, count: 1 });
    expect(spenders[0].ratio).toBeCloseTo(0.6, 4);
    expect(spenders[1]).toMatchObject({ name: '妻子', total: 10000, count: 1 });
    expect(spenders[1].ratio).toBeCloseTo(0.4, 4);
  });
});
