<script lang="ts">
  import { onMount } from 'svelte';
  import { getExpenses } from '$lib/db/expenses';
  import { getCategories } from '$lib/db';
  import { exportCSV, exportJSON, getExpensesForExport } from '$lib/export';
  import {
    exportFullBackup,
    parseAndValidateBackup,
    importFullBackup,
    type BackupPayload,
    type BackupSummary
  } from '$lib/backup';
  import type { Expense, Category } from '$lib/db';
  import { currentUserId, currentLedgerId } from '$lib/session';

  $: userId = $currentUserId;
  $: ledgerId = $currentLedgerId;
  let expenses: Expense[] = [];
  let categories: Category[] = [];
  let loading = true;
  let filterStartDate = '';
  let filterEndDate = '';
  let filterCategoryId = 0;

  // 整库备份与恢复状态
  let backupFileInput: HTMLInputElement | null = null;
  let backupWorking = false;
  let backupMsg = '';
  let backupIsError = false;
  let pendingPayload: BackupPayload | null = null;
  let pendingSummary: BackupSummary | null = null;

  async function reloadCurrentLedger() {
    if (!userId || !ledgerId) return;
    [expenses, categories] = await Promise.all([
      getExpensesForExport(ledgerId),
      getCategories(ledgerId)
    ]);
  }

  onMount(async () => {
    if (!userId) {
      loading = false;
      return;
    }
    await reloadCurrentLedger();
    loading = false;
  });

  function getFilteredExpenses(): Expense[] {
    return expenses.filter(e => {
      if (filterCategoryId && e.category_id !== filterCategoryId) return false;
      if (filterStartDate && e.paid_at < filterStartDate) return false;
      if (filterEndDate && e.paid_at > filterEndDate + 'T23:59:59') return false;
      return true;
    });
  }

  async function downloadCSV() {
    const filtered = getFilteredExpenses();
    if (filtered.length === 0) return;
    const csv = await exportCSV(ledgerId, filtered);
    downloadFile(csv, '小六记_消费记录.csv', 'text/csv;charset=utf-8');
  }

  async function downloadJSON() {
    const filtered = getFilteredExpenses();
    if (filtered.length === 0) return;
    const json = await exportJSON(ledgerId, filtered);
    downloadFile(json, '小六记_消费记录.json', 'application/json');
  }

  function downloadFile(content: string, filename: string, mimeType: string) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleExportFullBackup() {
    if (backupWorking) return;
    backupWorking = true;
    backupMsg = '';
    backupIsError = false;
    try {
      const { json, filename, summary } = await exportFullBackup();
      downloadFile(json, filename, 'application/json;charset=utf-8');
      backupMsg = `✅ 已导出全量备份（${summary.ledgers} 个账本，${summary.expenses} 笔消费，${summary.budgets} 条预算）`;
    } catch (e) {
      backupIsError = true;
      backupMsg = '❌ 导出备份失败：' + (e instanceof Error ? e.message : '未知错误');
    } finally {
      backupWorking = false;
    }
  }

  async function handleBackupFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    backupMsg = '';
    backupIsError = false;
    try {
      const text = await file.text();
      const res = parseAndValidateBackup(text);
      if (!res.ok) {
        pendingPayload = null;
        pendingSummary = null;
        backupIsError = true;
        backupMsg = '❌ ' + res.error;
        return;
      }
      pendingPayload = res.payload;
      pendingSummary = res.summary;
    } catch {
      backupIsError = true;
      backupMsg = '❌ 读取备份文件失败';
    }
  }

  async function handleConfirmRestore() {
    if (!pendingPayload || backupWorking) return;
    backupWorking = true;
    backupMsg = '';
    backupIsError = false;
    try {
      const summary = await importFullBackup(pendingPayload);
      const firstLedgerId = pendingPayload.tables.ledgers[0]?.id;
      if (firstLedgerId) currentLedgerId.set(firstLedgerId);
      pendingPayload = null;
      pendingSummary = null;
      await reloadCurrentLedger();
      backupMsg = `✅ 恢复完成（${summary.ledgers} 个账本，${summary.expenses} 笔消费，${summary.budgets} 条预算）`;
    } catch (e) {
      backupIsError = true;
      backupMsg = '❌ 恢复失败，原数据已保留：' + (e instanceof Error ? e.message : '未知错误');
    } finally {
      backupWorking = false;
    }
  }

  function handleCancelRestore() {
    pendingPayload = null;
    pendingSummary = null;
    backupMsg = '';
  }
</script>

<div class="min-h-screen bg-paper">
  <main class="px-4 py-4 max-w-md mx-auto space-y-4 pb-20">
    {#if loading}
      <div class="text-center py-12 text-stone-400">
        <div class="text-3xl mb-2" aria-hidden="true">⏳</div>
        <p class="text-sm">加载中...</p>
      </div>
    {:else}
      <!-- 整库备份与恢复 -->
      <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
        <div>
          <h2 class="font-semibold text-ink text-base">整库备份与恢复</h2>
          <p class="text-xs text-stone-400 mt-0.5">打包所有账本、分类、预算和消费记录（不含 OCR 密钥），换机或清缓存前建议备份</p>
        </div>
        <div class="grid grid-cols-2 gap-2.5">
          <button type="button" onclick={handleExportFullBackup} disabled={backupWorking}
            class="btn-primary py-2.5 text-sm disabled:opacity-50">
            {backupWorking ? '处理中…' : '导出全量备份'}
          </button>
          <button type="button" onclick={() => backupFileInput?.click()} disabled={backupWorking}
            class="border-2 border-stone-200 text-stone-700 py-2.5 rounded-xl text-sm font-medium hover:bg-stone-50 transition-all disabled:opacity-50">
            从备份恢复
          </button>
          <input bind:this={backupFileInput} type="file" accept=".json,application/json"
            onchange={handleBackupFileSelected} class="hidden" aria-label="选择全量备份文件" />
        </div>

        {#if pendingSummary}
          <div class="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2.5 text-xs text-amber-900">
            <div class="font-semibold">⚠️ 确认覆盖恢复本地数据？</div>
            <div class="space-y-0.5 text-amber-800">
              {#if pendingSummary.exportedAt}
                <div>备份时间：{new Date(pendingSummary.exportedAt).toLocaleString()}</div>
              {/if}
              <div>将恢复：{pendingSummary.ledgers} 个账本 · {pendingSummary.expenses} 笔消费 · {pendingSummary.categories} 个分类 · {pendingSummary.budgets} 条预算</div>
              <div>当前本地数据将被完整替换（恢复失败会自动回滚）。</div>
            </div>
            <div class="flex gap-2 pt-1">
              <button type="button" onclick={handleConfirmRestore} disabled={backupWorking}
                class="flex-1 bg-amber-600 text-white py-2 rounded-lg font-medium hover:bg-amber-700 transition-colors disabled:opacity-50">
                {backupWorking ? '恢复中…' : '确认覆盖恢复'}
              </button>
              <button type="button" onclick={handleCancelRestore} disabled={backupWorking}
                class="flex-1 bg-white border border-amber-200 text-amber-800 py-2 rounded-lg font-medium hover:bg-amber-100/50 transition-colors">
                取消
              </button>
            </div>
          </div>
        {/if}

        {#if backupMsg}
          <p class="text-xs font-medium {backupIsError ? 'text-red-600' : 'text-green-600'}">{backupMsg}</p>
        {/if}
      </div>

      <!-- 筛选 -->
      <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
        <h2 class="font-semibold text-ink text-base">筛选条件</h2>
        <div class="flex gap-2">
          <input type="date" bind:value={filterStartDate}
            class="input-field text-sm py-2 flex-1" />
          <input type="date" bind:value={filterEndDate}
            class="input-field text-sm py-2 flex-1" />
        </div>
        <select bind:value={filterCategoryId}
          class="input-field text-sm py-2 select-arrow">
          <option value="0">全部分类</option>
          {#each categories as cat}
            <option value={cat.id}>{cat.icon} {cat.name}</option>
          {/each}
        </select>
      </div>

      <div class="bg-white rounded-2xl shadow-card p-4">
        <h2 class="font-semibold text-ink text-base mb-1">导出数据</h2>
        <p class="text-sm text-stone-400 mb-4">共 {expenses.length} 条记录，{getFilteredExpenses().length} 条匹配</p>
        <div class="space-y-3">
          <button onclick={downloadCSV}
            class="w-full flex items-center gap-3 px-4 py-4 bg-white border-2 border-stone-100 rounded-2xl hover:border-clay-200 hover:bg-clay-50 transition-all disabled:opacity-50">
            <div class="w-10 h-10 rounded-xl bg-green-100 flex items-center justify-center text-lg shrink-0">📄</div>
            <div class="text-left flex-1">
              <div class="font-medium text-ink">导出 CSV</div>
              <div class="text-xs text-stone-400">Excel 兼容格式，含表头</div>
            </div>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
          </button>
          <button onclick={downloadJSON}
            class="w-full flex items-center gap-3 px-4 py-4 bg-white border-2 border-stone-100 rounded-2xl hover:border-clay-200 hover:bg-clay-50 transition-all disabled:opacity-50">
            <div class="w-10 h-10 rounded-xl bg-blue-100 flex items-center justify-center text-lg shrink-0">🔧</div>
            <div class="text-left flex-1">
              <div class="font-medium text-ink">导出 JSON</div>
              <div class="text-xs text-stone-400">原始数据格式，便于程序处理</div>
            </div>
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
          </button>
        </div>
      </div>

      {#if expenses.length === 0}
        <div class="text-center py-12 bg-white rounded-2xl shadow-soft">
          <div class="text-4xl mb-2" aria-hidden="true">📭</div>
          <p class="text-sm text-stone-500 font-medium">暂无数据可导出</p>
        </div>
      {/if}
    {/if}
  </main>
</div>
