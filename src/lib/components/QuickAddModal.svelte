<script lang="ts">
  import { goto } from '$app/navigation';
  import { currentUserId, currentLedgerId } from '$lib/session';
  import { getCategories, seedDefaultCategories } from '$lib/db';
  import { createExpense, getPaymentAccountSuggestions, COMMON_PAYMENT_ACCOUNTS } from '$lib/db/expenses';
  import { getTemplates, saveTemplate, deleteTemplate, formatYearMonth, type ExpenseTemplate } from '$lib/db/templates';
  import { getCreatorName } from '$lib/db/creator-name';
  import { evaluateAmountExpression, lookupLearnedCategory } from '$lib/parse/merchant-memory';
  import { quickAddOpen, closeQuickAdd, notifyExpenseChanged } from '$lib/stores/quick-add';
  import type { Category } from '$lib/db';

  let categories: Category[] = [];
  let templates: ExpenseTemplate[] = [];

  let formAmount = '';
  let formCategoryId = 0;
  let formMerchant = '';
  let formRemark = '';
  let formPaymentAccount = '';
  let paymentAccountSuggestions: string[] = COMMON_PAYMENT_ACCOUNTS;
  let formDate = '';
  let saveAsTemplate = false;
  let recurringDay = 0; // 0=仅作快捷模板，1~28=每月几号周期提醒
  let formSaving = false;
  let formMsg = '';
  let learnedHint = '';
  let creatorName = '';  // 本机记账人昵称，未设置时温和提示（不阻塞记账）

  function todayStr(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // 实时计算算式预览（仅当输入包含 + 或 - 时展示）
  $: hasOperator = /[+\-＋－−]/.test(formAmount.trim().slice(1));
  $: evaluatedAmount = evaluateAmountExpression(formAmount);

  $: if ($quickAddOpen) {
    void initModal();
  }

  async function initModal() {
    formAmount = '';
    formMerchant = '';
    formRemark = '';
    formPaymentAccount = '';
    formDate = todayStr();
    saveAsTemplate = false;
    recurringDay = 0;
    formMsg = '';
    learnedHint = '';

    const lid = $currentLedgerId;
    if (lid > 0) {
      let cs = await getCategories(lid).catch(() => [] as Category[]);
      if (cs.length === 0) {
        await seedDefaultCategories(lid).catch(() => {});
        cs = await getCategories(lid).catch(() => [] as Category[]);
      }
      categories = cs;
      formCategoryId = cs[0]?.id ?? 0;
      paymentAccountSuggestions = await getPaymentAccountSuggestions(lid).catch(() => COMMON_PAYMENT_ACCOUNTS);
    }
    templates = await getTemplates().catch(() => []);
    creatorName = await getCreatorName().catch(() => '');
  }

  function applyTemplate(tpl: ExpenseTemplate) {
    formAmount = tpl.amount;
    formMerchant = tpl.merchant;
    formRemark = tpl.remark;
    learnedHint = '';
    if (tpl.categoryName) {
      const matched = categories.find((c) => c.name === tpl.categoryName);
      if (matched) formCategoryId = matched.id;
    }
  }

  async function handleRemoveTemplate(e: Event, id: string) {
    e.stopPropagation();
    await deleteTemplate(id);
    templates = templates.filter((t) => t.id !== id);
  }

  async function handleMerchantBlur() {
    const m = formMerchant.trim();
    if (m.length < 2) {
      learnedHint = '';
      return;
    }
    const catName = await lookupLearnedCategory(m);
    if (!catName) {
      learnedHint = '';
      return;
    }
    const matched = categories.find((c) => c.name === catName);
    if (matched) {
      formCategoryId = matched.id;
      learnedHint = `已按习惯自动选中「${matched.name}」`;
    }
  }

  function goSettings() {
    closeQuickAdd();
    goto('/settings');
  }

  function goOCR() {
    closeQuickAdd();
    goto('/ocr');
  }

  async function handleSave() {
    const lid = $currentLedgerId;
    const uid = $currentUserId;
    if (!lid || !uid) {
      formMsg = '未找到当前账本，请先到设置-账本管理创建或选择账本';
      return;
    }
    const amt = evaluateAmountExpression(formAmount);
    if (amt === null || amt <= 0) {
      formMsg = '请输入有效金额（也支持如 38.5+12 的加减算式）';
      return;
    }
    if (!formCategoryId) {
      formMsg = '请选择消费分类';
      return;
    }
    if (!formDate) {
      formMsg = '请选择日期';
      return;
    }

    formSaving = true;
    formMsg = '';
    try {
      const amountStr = amt.toFixed(2).replace(/\.00$/, '');
      await createExpense(lid, {
        userId: uid,
        amount: amountStr,
        categoryId: formCategoryId,
        merchant: formMerchant.trim(),
        remark: formRemark.trim(),
        payment_account: formPaymentAccount.trim() || undefined,
        date: formDate,
        isRefund: false,
        direction: 'expense',
        subType: 'consumption'
      });

      if (saveAsTemplate) {
        const cat = categories.find((c) => c.id === formCategoryId);
        await saveTemplate({
          title: formMerchant.trim() || formRemark.trim() || cat?.name || '常用支出',
          amount: amountStr,
          categoryName: cat?.name ?? '',
          merchant: formMerchant.trim(),
          remark: formRemark.trim(),
          ...(recurringDay >= 1 && recurringDay <= 28
            ? { dayOfMonth: recurringDay, lastRecordedMonth: formatYearMonth() }
            : {})
        });
      }

      notifyExpenseChanged();
      formMsg = '已保存';
      setTimeout(() => {
        closeQuickAdd();
        formMsg = '';
      }, 600);
    } catch {
      formMsg = '保存失败，请重试';
    } finally {
      formSaving = false;
    }
  }
</script>

{#if $quickAddOpen}
  <div
    class="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-4"
    role="dialog"
    aria-modal="true"
    aria-label="随时记一笔"
  >
    <div class="bg-white rounded-2xl w-full max-w-md p-5 space-y-3.5 shadow-xl max-h-[90vh] overflow-y-auto">
      <div class="flex items-center justify-between">
        <h3 class="font-semibold text-ink text-base">记一笔</h3>
        <div class="flex items-center gap-2">
          <button
            type="button"
            onclick={goOCR}
            class="text-xs text-clay-600 bg-clay-50 hover:bg-clay-100 px-2.5 py-1 rounded-full font-medium transition-colors"
          >
            拍照识别 →
          </button>
          <button
            type="button"
            onclick={closeQuickAdd}
            class="text-stone-400 hover:text-stone-600 text-xl leading-none px-1"
            aria-label="关闭"
          >
            ×
          </button>
        </div>
      </div>

      <!-- 记账人：已设置显示归属，未设置温和引导（不阻塞记账） -->
      {#if creatorName}
        <p class="text-[11px] text-stone-400">记账人：<span class="text-clay-600 font-medium">{creatorName}</span></p>
      {:else}
        <p class="text-[11px] text-amber-600">
          还没设置记账人昵称，这笔会归到「未标注」。
          <button type="button" onclick={goSettings} class="font-medium underline underline-offset-2 hover:text-amber-700">去设置</button>
        </p>
      {/if}

      <!-- 常用固定支出模板 -->
      {#if templates.length > 0}
        <div class="space-y-1.5">
          <div class="text-[11px] font-medium text-stone-400">常用模板（点一下快速填好）</div>
          <div class="flex gap-2 overflow-x-auto pb-1">
            {#each templates as tpl (tpl.id)}
              <div class="flex items-center gap-1 bg-stone-50 border border-stone-200 rounded-full pl-2.5 pr-1.5 py-1 shrink-0">
                <button
                  type="button"
                  onclick={() => applyTemplate(tpl)}
                  class="text-xs text-ink hover:text-clay-700 font-medium"
                >
                  {tpl.title} · ¥{tpl.amount}
                </button>
                <button
                  type="button"
                  onclick={(e) => handleRemoveTemplate(e, tpl.id)}
                  class="text-stone-400 hover:text-red-500 text-xs px-0.5 leading-none"
                  aria-label="删除模板 {tpl.title}"
                >
                  ×
                </button>
              </div>
            {/each}
          </div>
        </div>
      {/if}

      <div>
        <div class="flex items-center justify-between mb-1">
          <label for="quick-amount" class="block text-sm font-medium text-ink">金额（元）</label>
          {#if hasOperator && evaluatedAmount !== null}
            <span class="text-xs font-mono font-semibold text-clay-600">= ¥{evaluatedAmount.toFixed(2)}</span>
          {/if}
        </div>
        <input
          id="quick-amount"
          type="text"
          inputmode="decimal"
          bind:value={formAmount}
          placeholder="如：38.50 或 25+13.5"
          class="input-field text-xl font-mono font-semibold py-2.5"
        />
      </div>

      <div>
        <div class="flex items-center justify-between mb-1.5">
          <span class="block text-sm font-medium text-ink">分类</span>
          {#if learnedHint}
            <span class="text-[11px] text-clay-600 font-medium">{learnedHint}</span>
          {/if}
        </div>
        <div class="grid grid-cols-3 gap-2 max-h-40 overflow-y-auto">
          {#each categories as cat (cat.id)}
            <button
              type="button"
              onclick={() => { formCategoryId = cat.id; learnedHint = ''; }}
              aria-pressed={formCategoryId === cat.id}
              class="py-2 px-1.5 rounded-xl border text-sm flex items-center justify-center gap-1 transition-all duration-150
                {formCategoryId === cat.id ? 'cat-pill-active' : 'cat-pill-idle'}"
            >
              <span aria-hidden="true">{cat.icon}</span>
              <span class="truncate">{cat.name}</span>
            </button>
          {/each}
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="quick-merchant" class="block text-xs font-medium text-ink mb-1">商户（可选）</label>
          <input
            id="quick-merchant"
            type="text"
            bind:value={formMerchant}
            onblur={handleMerchantBlur}
            placeholder="如：美团 / 楼下面馆"
            class="input-field text-sm py-2"
          />
        </div>
        <div>
          <label for="quick-date" class="block text-xs font-medium text-ink mb-1">日期</label>
          <input id="quick-date" type="date" bind:value={formDate} class="input-field text-sm py-2" />
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="quick-remark" class="block text-xs font-medium text-ink mb-1">备注（可选）</label>
          <input id="quick-remark" type="text" bind:value={formRemark} placeholder="写点说明" class="input-field text-sm py-2" />
        </div>
        <div>
          <label for="quick-payment-account" class="block text-xs font-medium text-ink mb-1">支付账户（可选）</label>
          <input id="quick-payment-account" type="text" bind:value={formPaymentAccount}
            list="quick-payment-account-options" placeholder="如：招行卡·尾号1234" class="input-field text-sm py-2" />
          <datalist id="quick-payment-account-options">
            {#each paymentAccountSuggestions as account}
              <option value={account}></option>
            {/each}
          </datalist>
        </div>
      </div>

      <div class="space-y-2">
        <label class="flex items-center gap-2 text-xs text-stone-500 cursor-pointer select-none">
          <input type="checkbox" bind:checked={saveAsTemplate} class="rounded border-stone-300 text-clay-600 focus:ring-clay-500" />
          <span>同时存为常用模板（方便房贷/物业/话费等下次一键入账）</span>
        </label>
        {#if saveAsTemplate}
          <div class="flex items-center gap-2 pl-5">
            <label for="quick-recurring-day" class="text-xs text-stone-500 shrink-0">每月固定提醒</label>
            <select id="quick-recurring-day" bind:value={recurringDay} class="input-field py-1.5 text-xs flex-1">
              <option value={0}>不设提醒（仅快捷模板）</option>
              {#each Array.from({ length: 28 }, (_, i) => i + 1) as day}
                <option value={day}>每月 {day} 日首页提醒入账</option>
              {/each}
            </select>
          </div>
        {/if}
      </div>

      {#if formMsg}
        <p class="text-xs text-center {formMsg === '已保存' ? 'text-green-600 font-medium' : 'text-red-500'}">{formMsg}</p>
      {/if}

      <div class="flex gap-3 pt-1">
        <button
          type="button"
          onclick={closeQuickAdd}
          class="flex-1 py-2.5 rounded-full border border-stone-200 text-sm text-stone-600 hover:bg-stone-50"
        >
          取消
        </button>
        <button
          type="button"
          onclick={handleSave}
          disabled={formSaving}
          class="flex-1 btn-primary py-2.5 text-sm disabled:opacity-50"
        >
          {formSaving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  </div>
{/if}
