<script lang="ts">
  import '../app.css';
  import { onMount } from 'svelte';
  import { useAuth, currentLedgerId, authReady, currentUserId } from '$lib/session';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { syncState, restoreSyncOnBoot } from '$lib/stores/sync';
  import { manualPull } from '$lib/sync/sync';
  import { openQuickAdd } from '$lib/stores/quick-add';
  import PWA from '$lib/components/PWA.svelte';
  import QuickAddModal from '$lib/components/QuickAddModal.svelte';

  useAuth();

  onMount(() => {
    const lid = $currentLedgerId;
    restoreSyncOnBoot(lid ? [lid] : []);
  });

  $: if ($currentLedgerId && $syncState.loggedIn) {
    restoreSyncOnBoot([$currentLedgerId]);
  }

  // 登录守卫：会话检查完成且未登录时，除 /login 外一律跳登录页（/login 放行防死循环）
  $: isLoginPage = $page.url.pathname === '/login';
  $: if ($authReady && $currentUserId === 0 && !isLoginPage) {
    goto('/login');
  }
  // 未登录只渲染登录页本身，导航与功能内容不渲染，避免闪现
  $: showApp = isLoginPage || ($authReady && $currentUserId !== 0);

  // 根据当前路由展示顶栏标题
  $: pageTitle = (() => {
    const p = $page.url.pathname;
    if (p === '/') return '小六记';
    if (p.startsWith('/expenses')) return '消费明细';
    if (p.startsWith('/stats')) return '统计概览';
    if (p.startsWith('/budget')) return '预算管理';
    if (p.startsWith('/ocr')) return '拍照记账';
    if (p.startsWith('/import')) return '导入账单';
    if (p.startsWith('/export')) return '导出与备份';
    if (p.startsWith('/categories')) return '分类管理';
    if (p.startsWith('/ledger')) return '账本管理';
    if (p.startsWith('/settings')) return '设置';
    return '小六记';
  })();
</script>

<svelte:head>
  <title>小六记</title>
</svelte:head>

{#if showApp}
<div class="min-h-screen flex flex-col bg-paper">
{#if $currentUserId !== 0}
<!-- 顶部导航（柔纸毛玻璃顶栏，避免与首页主卡重色撞车） -->
<nav class="sticky top-0 z-30 bg-paper/90 backdrop-blur-md border-b border-stone-200/70 text-ink px-4 py-3 flex items-center justify-between shrink-0"
     style="padding-top: max(12px, env(safe-area-inset-top));"
     aria-label="顶部导航">
  <div class="flex items-center gap-2 min-w-0">
    <span class="font-semibold text-base tracking-tight text-ink truncate">{pageTitle}</span>
  </div>
  <div class="flex items-center gap-2.5 shrink-0">
    {#if $syncState.loggedIn}
      <button
        type="button"
        onclick={() => {
          if ($syncState.status === 'error' && $syncState.lastError.includes('过期')) {
            goto('/settings');
          } else {
            manualPull();
          }
        }}
        class="flex items-center gap-1.5 text-xs bg-white border border-stone-200/80 hover:border-clay-300 text-stone-600 px-2.5 py-1 rounded-full shadow-soft transition-colors"
        title={$syncState.lastError || ($syncState.lastSyncAt ? `最近同步：${new Date($syncState.lastSyncAt).toLocaleTimeString()}` : '点击立即同步')}
        aria-label="立即同步云端数据"
      >
        <span
          class="w-1.5 h-1.5 rounded-full {$syncState.status === 'error'
            ? 'bg-red-500'
            : $syncState.status === 'syncing'
              ? 'bg-amber-500 animate-pulse'
              : 'bg-emerald-500'}"
        ></span>
        <span>
          {$syncState.status === 'syncing'
            ? '同步中'
            : $syncState.status === 'error'
              ? ($syncState.lastError.includes('过期') ? '登录已过期' : '同步异常')
              : '已同步'}
        </span>
      </button>
    {/if}
    <a href="/settings"
       class="flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-full transition-colors
         {$page.url.pathname.startsWith('/settings') ? 'bg-clay-600 text-white' : 'text-stone-600 hover:bg-stone-200/60'}"
       aria-label="打开设置">
      <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      <span>设置</span>
    </a>
  </div>
</nav>

{/if}

<PWA />
{#if $currentUserId !== 0}
  <QuickAddModal />
{/if}

<div class="flex-1">
  <slot />
</div>

{#if $currentUserId !== 0}

<!-- 底部导航（5 栏布局：首页 | 明细 | [+] 随时记一笔 | 统计 | 预算） -->
<nav class="fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-stone-200/70 px-2 py-1.5 flex items-center justify-around shrink-0"
     style="padding-bottom: max(8px, env(safe-area-inset-bottom)); box-shadow: 0 -2px 10px rgba(28,25,23,0.04);"
     aria-label="底部导航">
  <a href="/"
     class="flex flex-col items-center py-1 px-3 rounded-xl transition-colors duration-150
       {$page.url.pathname === '/' ? 'text-clay-700 bg-clay-100/70' : 'text-stone-400 hover:text-stone-600'}"
     aria-label="首页"
     aria-current={$page.url.pathname === '/' ? 'page' : undefined}>
    <span class="leading-none" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
    </span>
    <span class="text-[10px] mt-0.5 font-medium">首页</span>
  </a>
  <a href="/expenses"
     class="flex flex-col items-center py-1 px-3 rounded-xl transition-colors duration-150
       {$page.url.pathname.startsWith('/expenses') ? 'text-clay-700 bg-clay-100/70' : 'text-stone-400 hover:text-stone-600'}"
     aria-label="消费明细"
     aria-current={$page.url.pathname.startsWith('/expenses') ? 'page' : undefined}>
    <span class="leading-none" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>
    </span>
    <span class="text-[10px] mt-0.5 font-medium">明细</span>
  </a>

  <!-- 居中“随时记一笔”主按钮 -->
  <button
    type="button"
    onclick={openQuickAdd}
    class="-mt-4 w-12 h-12 rounded-full bg-clay-600 hover:bg-clay-700 active:scale-95 text-white flex items-center justify-center shadow-lg transition-all"
    style="box-shadow: 0 4px 14px rgba(180,83,9,0.35);"
    aria-label="随时记一笔"
    title="记一笔"
  >
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
  </button>

  <a href="/stats"
     class="flex flex-col items-center py-1 px-3 rounded-xl transition-colors duration-150
       {$page.url.pathname.startsWith('/stats') ? 'text-clay-700 bg-clay-100/70' : 'text-stone-400 hover:text-stone-600'}"
     aria-label="统计概览"
     aria-current={$page.url.pathname.startsWith('/stats') ? 'page' : undefined}>
    <span class="leading-none" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="20" y2="10"/><line x1="18" x2="18" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="16"/></svg>
    </span>
    <span class="text-[10px] mt-0.5 font-medium">统计</span>
  </a>
  <a href="/budget"
     class="flex flex-col items-center py-1 px-3 rounded-xl transition-colors duration-150
       {$page.url.pathname.startsWith('/budget') ? 'text-clay-700 bg-clay-100/70' : 'text-stone-400 hover:text-stone-600'}"
     aria-label="预算管理"
     aria-current={$page.url.pathname.startsWith('/budget') ? 'page' : undefined}>
    <span class="leading-none" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/></svg>
    </span>
    <span class="text-[10px] mt-0.5 font-medium">预算</span>
  </a>
</nav>
{/if}
</div>
{/if}
