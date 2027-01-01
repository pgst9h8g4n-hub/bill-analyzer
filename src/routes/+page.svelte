<script lang="ts">
  import { currentUserId, currentLedgerId } from '$lib/session';
  import { getSummary, getRecentExpenses } from '$lib/db/stats';
  import { getBudgets } from '$lib/db/budget';
  import { createExpense } from '$lib/db/expenses';
  import {
    getDueRecurringTemplates,
    markTemplateDoneForMonth,
    type ExpenseTemplate
  } from '$lib/db/templates';
  import { getCategories, seedDefaultCategories } from '$lib/db';
  import { getActiveLedger } from '$lib/stores/ledger';
  import { openQuickAdd, expenseVersion, notifyExpenseChanged } from '$lib/stores/quick-add';
  import { centsToYuan, getCurrentMonth } from '$lib/utils/format';
  import type { Expense, Category } from '$lib/db';

  $: userId = $currentUserId;
  $: ledgerId = $currentLedgerId;
  $: refreshTick = $expenseVersion;

  let summary = { monthTotal: 0, weekTotal: 0, yesterdayTotal: 0 };
  let totalBudgetCents = 0;
  let recentExpenses: Expense[] = [];
  let categories: Category[] = [];
  let dueTemplates: ExpenseTemplate[] = [];
  let recordingTplId = '';
  let currentMonthLabel = '';

  function todayStr(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  async function handleConfirmRecurring(tpl: ExpenseTemplate) {
    if (!ledgerId || !userId || recordingTplId) return;
    recordingTplId = tpl.id;
    try {
      const cat = categories.find(c => c.name === tpl.categoryName) ?? categories[0];
      if (!cat) return;
      await createExpense(ledgerId, {
        userId,
        amount: tpl.amount,
        categoryId: cat.id,
        merchant: tpl.merchant || tpl.title,
        remark: tpl.remark || '每月固定支出',
        date: todayStr(),
        isRefund: false,
        direction: 'expense',
        subType: 'consumption'
      });
      await markTemplateDoneForMonth(tpl.id);
      dueTemplates = dueTemplates.filter(t => t.id !== tpl.id);
      notifyExpenseChanged();
    } finally {
      recordingTplId = '';
    }
  }

  async function handleSkipRecurring(tpl: ExpenseTemplate) {
    await markTemplateDoneForMonth(tpl.id);
    dueTemplates = dueTemplates.filter(t => t.id !== tpl.id);
  }

  // 新建/切换账本后 currentLedgerId 可能未更新，兜底从本地激活账本恢复
  $: if (userId > 0 && ledgerId === 0) {
    getActiveLedger(userId).then(a => { if (a) currentLedgerId.set(a.id); }).catch(() => {});
  }

  $: if (userId > 0 && ledgerId > 0 && refreshTick >= 0) {
    const now = new Date();
    currentMonthLabel = `${now.getFullYear()}年${now.getMonth() + 1}月`;
    const ym = getCurrentMonth();

    getSummary(ledgerId).then(s => summary = s).catch(() => {});
    getBudgets(ledgerId, ym).then(bs => {
      const total = bs.find(b => !b.category_id);
      totalBudgetCents = total?.limit_cents ?? 0;
    }).catch(() => { totalBudgetCents = 0; });
    getRecentExpenses(ledgerId, 5).then(exps => {
      recentExpenses = exps;
    }).catch(() => {});
    getCategories(ledgerId).then(async cs => {
      if (cs.length === 0) {
        await seedDefaultCategories(ledgerId).catch(() => {});
        cs = await getCategories(ledgerId).catch(() => cs);
      }
      categories = cs;
    }).catch(() => {});
    getDueRecurringTemplates().then(list => {
      dueTemplates = list;
    }).catch(() => { dueTemplates = []; });
  }

  // monthTotal 是带符号消费净额（消费为负、退款冲抵），已花取负并保底 0；
  // 百分比/剩余都基于已花，否则越花剩余越多
  $: budgetSpentCents = Math.max(0, -summary.monthTotal);
  $: budgetPercent = totalBudgetCents > 0 ? Math.round((budgetSpentCents / totalBudgetCents) * 100) : 0;
  $: budgetRemainingCents = totalBudgetCents - budgetSpentCents;
</script>

<div class="min-h-screen bg-paper flex flex-col">
  <main class="flex-1 px-4 py-4 overflow-auto pb-24">
    <div class="max-w-md mx-auto space-y-4">

      <!-- 本月支出主卡（暖陶土唯一视觉焦点 + 本周/昨日副指标 + 本月总预算进度条） -->
      <div class="relative overflow-hidden rounded-2xl bg-gradient-to-br from-clay-600 to-clay-700 px-5 pt-5 pb-5 text-white shadow-card">
        <div class="absolute top-0 right-0 w-32 h-32 bg-clay-400 rounded-full -translate-y-12 translate-x-10 opacity-20" aria-hidden="true"></div>
        <div class="relative">
          <div class="text-xs font-medium text-clay-100/90 tracking-wide">{currentMonthLabel} · 本月总支出</div>
          <div class="flex items-baseline gap-1 mt-1.5">
            <span class="text-base text-clay-200">¥</span>
            <span class="stat-number text-4xl" style="font-family: 'JetBrains Mono', 'SF Mono', monospace;">{centsToYuan(summary.monthTotal)}</span>
          </div>

          <div class="grid grid-cols-2 gap-3 mt-4 pt-3 border-t border-white/15">
            <div>
              <div class="text-[11px] text-clay-200">本周支出</div>
              <div class="font-mono text-sm font-semibold mt-0.5">¥{centsToYuan(summary.weekTotal)}</div>
            </div>
            <div>
              <div class="text-[11px] text-clay-200">昨日支出</div>
              <div class="font-mono text-sm font-semibold mt-0.5">¥{centsToYuan(summary.yesterdayTotal)}</div>
            </div>
          </div>

          <!-- 本月总预算进度条 -->
          <a href="/budget" class="block mt-3.5 pt-3 border-t border-white/15 hover:opacity-95 transition-opacity">
            {#if totalBudgetCents > 0}
              <div class="flex items-center justify-between text-[11px] mb-1.5">
                <span class="text-clay-100">本月预算已用 {budgetPercent}%</span>
                <span class="font-mono {budgetRemainingCents < 0 ? 'text-amber-200 font-semibold' : 'text-clay-100'}">
                  {budgetRemainingCents < 0
                    ? `超支 ¥${centsToYuan(Math.abs(budgetRemainingCents))}`
                    : `剩余 ¥${centsToYuan(budgetRemainingCents)}`}
                </span>
              </div>
              <div class="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                <div
                  class="h-full rounded-full transition-all duration-300 {budgetPercent >= 100
                    ? 'bg-red-300'
                    : budgetPercent >= 80
                      ? 'bg-amber-300'
                      : 'bg-white'}"
                  style="width: {Math.min(100, budgetPercent)}%"
                ></div>
              </div>
            {:else}
              <div class="flex items-center justify-between text-[11px] text-clay-200">
                <span>尚未设置本月总预算</span>
                <span class="text-white/90 font-medium">去设置 →</span>
              </div>
            {/if}
          </a>
        </div>
      </div>

      <!-- 本月周期性固定账单到期提醒 -->
      {#if dueTemplates.length > 0}
        <div class="bg-amber-50/90 border border-amber-200/80 rounded-2xl p-3.5 space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-amber-900">📌 本月固定账单待确认（{dueTemplates.length}）</span>
          </div>
          {#each dueTemplates as tpl (tpl.id)}
            <div class="bg-white rounded-xl p-2.5 flex items-center justify-between gap-2 shadow-soft">
              <div class="min-w-0">
                <div class="text-sm font-medium text-ink truncate">{tpl.title}</div>
                <div class="text-[11px] text-stone-400">每月 {tpl.dayOfMonth} 日 · {tpl.categoryName || '固定支出'}</div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span class="font-mono text-sm font-semibold text-clay-700 mr-1">¥{tpl.amount}</span>
                <button
                  type="button"
                  onclick={() => handleConfirmRecurring(tpl)}
                  disabled={recordingTplId === tpl.id}
                  class="px-2.5 py-1 rounded-lg bg-clay-600 text-white text-xs font-medium hover:bg-clay-700 disabled:opacity-50"
                >
                  {recordingTplId === tpl.id ? '入账中…' : '一键入账'}
                </button>
                <button
                  type="button"
                  onclick={() => handleSkipRecurring(tpl)}
                  class="px-2 py-1 rounded-lg border border-stone-200 text-stone-500 text-xs hover:bg-stone-50"
                >
                  跳过
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      <!-- 快捷操作（统一细线 SVG 图标风格） -->
      <div class="flex gap-2.5">
        <a href="/ocr" class="flex-1 min-w-0 bg-white rounded-2xl shadow-soft border border-stone-100 p-2.5 text-center block active:scale-[0.97] transition-transform">
          <div class="w-9 h-9 rounded-xl bg-amber-50 text-clay-600 flex items-center justify-center mx-auto mb-1.5" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
          </div>
          <div class="text-xs font-medium text-ink">拍照记账</div>
          <div class="text-[10px] text-stone-400 mt-0.5">OCR 识别</div>
        </a>
        <button type="button" onclick={openQuickAdd}
          class="flex-1 min-w-0 bg-white rounded-2xl shadow-soft border border-stone-100 p-2.5 text-center block active:scale-[0.97] transition-transform">
          <div class="w-9 h-9 rounded-xl bg-clay-50 text-clay-600 flex items-center justify-center mx-auto mb-1.5" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
          </div>
          <div class="text-xs font-medium text-ink">手动记一笔</div>
          <div class="text-[10px] text-stone-400 mt-0.5">支持模板/算式</div>
        </button>
        <a href="/import" class="flex-1 min-w-0 bg-white rounded-2xl shadow-soft border border-stone-100 p-2.5 text-center block active:scale-[0.97] transition-transform">
          <div class="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center mx-auto mb-1.5" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2Z"/><path d="M12 11v6"/><path d="m9 14 3 3 3-3"/></svg>
          </div>
          <div class="text-xs font-medium text-ink">导入账单</div>
          <div class="text-[10px] text-stone-400 mt-0.5">微信/支付宝</div>
        </a>
        <a href="/stats" class="flex-1 min-w-0 bg-white rounded-2xl shadow-soft border border-stone-100 p-2.5 text-center block active:scale-[0.97] transition-transform">
          <div class="w-9 h-9 rounded-xl bg-stone-100 text-stone-600 flex items-center justify-center mx-auto mb-1.5" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="20" y2="10"/><line x1="18" x2="18" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="16"/></svg>
          </div>
          <div class="text-xs font-medium text-ink">统计报表</div>
          <div class="text-[10px] text-stone-400 mt-0.5">收支分析</div>
        </a>
      </div>

      <!-- 最近消费 -->
      <div class="bg-white rounded-2xl shadow-card p-4">
        <div class="flex items-center justify-between mb-3">
          <h2 class="font-semibold text-ink text-base">最近消费</h2>
          <a href="/expenses" class="text-xs text-clay-600 font-medium hover:text-clay-700 transition-colors">查看全部 →</a>
        </div>
        {#if recentExpenses.length > 0}
          <div class="space-y-2.5">
            {#each recentExpenses as expense}
              {#each categories as cat (cat.id)}
                {#if cat.id === expense.category_id}
                  <div class="flex items-center gap-3">
                    <div class="w-9 h-9 rounded-xl flex items-center justify-center text-lg shrink-0"
                      style="background-color: {cat.color}18; color: {cat.color};">
                      {cat.icon}
                    </div>
                    <div class="flex-1 min-w-0">
                      <div class="text-sm font-medium text-ink truncate">
                        {expense.merchant ?? cat.name}
                      </div>
                      <div class="text-xs text-stone-400">
                        {expense.paid_at.slice(0, 16).replace('T', ' ')}{#if expense.created_by_name} · {expense.created_by_name}{/if}{#if expense.payment_account} · {expense.payment_account}{/if}
                      </div>
                    </div>
                    <div class="font-mono font-semibold text-ink text-sm shrink-0"
                      style={expense.is_refund ? 'color:#16A34A;font-family:"JetBrains Mono",monospace;' : ''}>
                      {expense.is_refund ? '-' : ''}¥{centsToYuan(expense.amount_cents)}
                    </div>
                  </div>
                {/if}
              {/each}
            {/each}
          </div>
        {:else}
          <div class="text-center py-8 text-stone-400">
            <div class="text-3xl mb-2" aria-hidden="true">📝</div>
            <p class="text-sm">还没有消费记录</p>
            <p class="text-xs mt-1">点底部「+」或上方快捷入口开始记账</p>
          </div>
        {/if}
      </div>

    </div>
  </main>
</div>
