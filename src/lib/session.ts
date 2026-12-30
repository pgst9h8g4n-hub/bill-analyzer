import { writable } from 'svelte/store';
import { goto } from '$app/navigation';
import { onMount } from 'svelte';
import { initDB, getCategories, seedDefaultCategories } from '$lib/db';
import { clearSession, restoreSession, setSession } from '$lib/stores/auth';
import { db } from '$lib/db';
import { createLedger } from '$lib/db/ledgers';
import { getActiveLedger, setActiveLedger } from '$lib/stores/ledger';

// 调试期开关：自动登录，无需注册/密码。调试完成改为 false 即可恢复原流程。
const DEBUG_AUTO_LOGIN = false;
const DEBUG_USERNAME = 'debug';

export const currentUserId = writable<number>(0);
export const currentUsername = writable<string>('');
export const currentLedgerId = writable<number>(0);

// 会话检查完成标志：初始 false，useAuth 检查完（无论登录与否）才置 true，
// layout 据此决定渲染内容/跳转登录，避免未登录先闪现功能模块。
export const authReady = writable<boolean>(false);

async function autoLoginDebug(): Promise<boolean> {
  // 找到或创建本地默认用户
  let user = await db.users.where('username').equals(DEBUG_USERNAME).first();
  if (!user) {
    const id = await db.users.add({
      username: DEBUG_USERNAME,
      password_hash: 'debug-no-password',
      created_at: new Date().toISOString()
    });
    user = await db.users.get(id);
  }
  if (!user) return false;

  // 首次进入：若没有账本就建一个，避免卡在选账本页
  // 无论新建还是已存在，都确保账本里播种了默认分类（否则分类下拉框一直"加载中"）
  const active = await getActiveLedger(user.id);
  if (!active) {
    const ledger = await createLedger(user.id, '日常账本');
    await seedDefaultCategories(ledger.id);
    await setActiveLedger(ledger.id); // 保存到 IndexedDB，防止刷新后丢失
  } else {
    // 已存在的账本：种子分类是幂等的（已有默认分类则跳过），补种历史账本
    await seedDefaultCategories(active.id);
  }

  await setSession(user);
  return true;
}

export function useAuth() {
  onMount(async () => {
    await initDB();
    let session = await restoreSession();

    if (!session && DEBUG_AUTO_LOGIN) {
      const ok = await autoLoginDebug();
      if (ok) session = await restoreSession();
    }

    if (session) {
      currentUserId.set(session.userId);
      currentUsername.set(session.username);
      const active = await getActiveLedger(session.userId);
      if (active) {
        currentLedgerId.set(active.id);
      } else {
        goto('/ledger');
      }
      authReady.set(true);
    } else {
      currentUserId.set(0);
      currentUsername.set('');
      authReady.set(true);
      if (!DEBUG_AUTO_LOGIN) goto('/login');
    }
  });

  return {
    logout() {
      clearSession();
      currentUserId.set(0);
      currentUsername.set('');
      currentLedgerId.set(0);
      goto('/login');
    }
  };
}
