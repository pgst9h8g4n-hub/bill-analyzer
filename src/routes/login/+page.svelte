<script lang="ts">
  import { goto } from '$app/navigation';
  import { register, login, setSession } from '$lib/stores/auth';
  import { syncLoginAndStart } from '$lib/stores/sync';
  import { db, initDB, seedDefaultCategories } from '$lib/db';
  import { createLedger } from '$lib/db/ledgers';
  import { getActiveLedger, setActiveLedger } from '$lib/stores/ledger';
  import { currentUserId, currentUsername, currentLedgerId, authReady } from '$lib/session';
  import type { Session } from '$lib/stores/auth';
  import { onMount } from 'svelte';

  let mode = 'login' as 'login' | 'register';
  let username = '';
  let password = '';
  let confirmPassword = '';
  let error = '';
  let loading = false;

  let currentSession: Session | null = null;

  onMount(async () => {
    const stored = localStorage.getItem('xiaoliuji_session');
    if (stored) {
      try {
        currentSession = JSON.parse(stored) as Session;
        goto('/');
      } catch {}
    }
  });

  const isPhone = (v: string) => /^1\d{10}$/.test(v);

  async function enterApp(user: { id: number; username: string }) {
    await setSession(user as any);
    currentUserId.set(user.id);
    currentUsername.set(user.username);
    let active = await getActiveLedger(user.id);
    if (!active) {
      active = await createLedger(user.id, '日常账本');
      await seedDefaultCategories(active.id);
      await setActiveLedger(active.id);
    } else {
      await seedDefaultCategories(active.id);
    }
    currentLedgerId.set(active.id);
    authReady.set(true);
    goto('/');
  }

  // 仅在本机离线使用：自动创建/登录本地默认账户与默认账本，方便本地预览或无网单机记账
  async function handleLocalOfflineEnter() {
    error = '';
    loading = true;
    try {
      await initDB();
      let user = await db.users.where('username').equals('本地用户').first();
      if (!user) {
        const id = await db.users.add({
          username: '本地用户',
          password_hash: 'local-offline-only',
          created_at: new Date().toISOString()
        });
        user = await db.users.get(id);
      }
      if (!user) {
        error = '创建本地账户失败，请重试';
        return;
      }
      await enterApp(user);
    } catch (e) {
      error = '进入本地模式失败：' + (e instanceof Error ? e.message : '未知错误');
    } finally {
      loading = false;
    }
  }

  async function handleSubmit() {
    error = '';
    const account = username.trim();
    if (!account || !password.trim()) {
      error = '请填写手机号和密码';
      return;
    }
    if (mode === 'register' && password !== confirmPassword) {
      error = '两次输入的密码不一致';
      return;
    }

    loading = true;
    try {
      if (isPhone(account)) {
        // 手机号账号：云端登录/自动注册，同一账号可在另一台手机登录同步共账
        if (password.length < 8) {
          error = '密码至少8位';
          return;
        }
        const cloud = await syncLoginAndStart(account, password);
        if (!cloud.ok) {
          error = cloud.error ?? '登录失败，请检查网络后重试';
          return;
        }
        // 本地镜像用户：没有就用同一密码创建，账本/分类等本地数据挂在此用户下
        let user = await db.users.where('username').equals(account).first();
        if (!user) {
          const r = await register(account, password);
          if (!r.success) {
            error = r.error ?? '本地账号创建失败';
            return;
          }
          user = await db.users.where('username').equals(account).first();
        }
        if (user) await enterApp(user);
      } else {
        // 旧本地账号兼容：仅本机登录，不联云同步
        if (mode === 'register') {
          error = '请用11位手机号注册，以便在另一台手机登录同步';
          return;
        }
        const result = await login(account, password);
        if (!result.success) {
          error = result.error ?? '登录失败';
        } else if (result.user) {
          await enterApp(result.user);
        }
      }
    } finally {
      loading = false;
    }
  }

  function switchMode() {
    mode = mode === 'login' ? 'register' : 'login';
    error = '';
    username = '';
    password = '';
    confirmPassword = '';
  }
</script>

<div class="min-h-screen bg-paper flex items-center justify-center px-4 py-8">
  <div class="w-full max-w-sm">
    <!-- Logo -->
    <div class="text-center mb-8">
      <div class="w-16 h-16 rounded-2xl bg-clay-600 flex items-center justify-center text-3xl mx-auto mb-3 shadow-lg" style="box-shadow: 0 8px 24px rgba(180,83,9,0.3);">📒</div>
      <h1 class="text-2xl font-bold text-ink tracking-tight">小六记</h1>
      <p class="text-sm text-stone-500 mt-1">
        {mode === 'login' ? '手机号登录，另一台手机同账号同步共账' : '手机号注册，另一台手机同账号同步共账'}
      </p>
    </div>

    <!-- Card -->
    <div class="bg-white rounded-2xl shadow-card p-6 space-y-4">
      {#if error}
        <div class="bg-red-50 text-red-600 text-sm px-4 py-3 rounded-xl">
          {error}
        </div>
      {/if}

      <form onsubmit={(e) => { e.preventDefault(); handleSubmit(); }} class="space-y-3">
        <div>
          <label for="username" class="block text-sm font-medium text-ink mb-1.5">手机号</label>
          <input
            id="username"
            type="tel"
            inputmode="numeric"
            bind:value={username}
            placeholder="输入11位手机号"
            class="input-field"
            autocomplete="username"
          />
        </div>

        <div>
          <label for="password" class="block text-sm font-medium text-ink mb-1.5">密码</label>
          <input
            id="password"
            type="password"
            bind:value={password}
            placeholder="输入密码（至少8位）"
            class="input-field"
            autocomplete={mode === 'login' ? 'current-password' : 'new-password'}
          />
        </div>

        {#if mode === 'register'}
          <div>
            <label for="confirmPassword" class="block text-sm font-medium text-ink mb-1.5">确认密码</label>
            <input
              id="confirmPassword"
              type="password"
              bind:value={confirmPassword}
              placeholder="再次输入密码"
              class="input-field"
              autocomplete="new-password"
            />
          </div>
        {/if}

        <button
          type="submit"
          disabled={loading}
          class="btn-primary w-full"
        >
          {loading ? '处理中...' : (mode === 'login' ? '登录' : '注册')}
        </button>
      </form>

      <div class="pt-1 text-center space-y-2.5">
        <button
          type="button"
          onclick={switchMode}
          class="text-sm text-clay-600 hover:text-clay-700 font-medium transition-colors"
        >
          {mode === 'login'
            ? '没有账户？注册一个新账户'
            : '已有账户？返回登录'}
        </button>

        <div class="pt-2.5 border-t border-stone-100">
          <button
            type="button"
            onclick={handleLocalOfflineEnter}
            disabled={loading}
            class="w-full py-2.5 rounded-full border border-stone-200 text-xs font-medium text-stone-600 hover:bg-stone-50 hover:text-ink transition-colors disabled:opacity-50"
          >
            仅在本机离线使用（无需联网）
          </button>
        </div>
      </div>
    </div>

    <p class="text-center text-xs text-stone-400 mt-6">
      同一手机号账号可在两台手机登录，账本自动同步<br />
      旧用户名账号仅限本机使用，建议改用手机号注册
    </p>
  </div>
</div>
