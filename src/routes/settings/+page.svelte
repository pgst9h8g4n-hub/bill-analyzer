<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { changePassword, changeUsername, deleteUser, clearSession } from '$lib/stores/auth';
  import { currentUserId, currentUsername, currentLedgerId } from '$lib/session';
  import { ocrMode, ocrProvider, loadConfig, saveConfig, clearConfig, setMode } from '$lib/stores/ocr-config';
  import { getOCRConfig, syncOcrUsageWithCloud, syncOCRConfigWithCloud, type DualQuota } from '$lib/ocr/cloud';
  import { syncState, setBaseUrl, syncLoginAndStart, syncLogout, syncShareLedger } from '$lib/stores/sync';
  import { manualPull } from '$lib/sync/sync';
  import { getCreatorName, setCreatorName } from '$lib/db/creator-name';

  $: userId = $currentUserId;
  $: username = $currentUsername;

  // 云同步
  $: sync = $syncState;
  let syncPassword = '';
  let syncMsg = '';
  let syncing = false;
  let pullMsg = '';
  let sharePhone = '';
  let shareMsg = '';
  let sharing = false;

  let oldPassword = '';
  let newPassword = '';
  let confirmNewPassword = '';
  let passwordMsg = '';
  let passwordSaving = false;
  // 账户名
  let newName = '';
  let nameMsg = '';
  let nameSaving = false;
  let deleting = false;
  // 本机记账人昵称（区分同账号两台手机谁记的账）
  let creatorName = '';
  let creatorMsg = '';
  let creatorSaving = false;

  // OCR 配置
  let ocrProviderName = 'baidu';
  let apiKey = '';
  let secretKey = '';
  let ocrMsg = '';
  let ocrSaving = false;
  let ocrModeValue: 'local' | 'cloud' | 'smart' = 'smart';
  let hasConfig = false;
  let todayQuota: DualQuota = { period: '', accurate: { period: '', count: 0, quotaExhausted: false }, general: { period: '', count: 0, quotaExhausted: false } };

  // 页面折叠面板状态（减少视觉冗余，低频配置默认收起）
  let showAccountEdit = false;
  let showSyncServer = false;
  let showOcrKeys = false;
  let showDanger = false;

  // 订阅 mode 变化，保持本地状态与 store 同步
  ocrMode.subscribe(v => { if (v !== 'auto') ocrModeValue = v; })();
  ocrProvider.subscribe(v => { ocrProviderName = v; })();

  onMount(async () => {
    // 预填当前账户名，便于"小改"场景（如补全昵称）直接编辑
    newName = $currentUsername;
    creatorName = await getCreatorName();
    await syncOCRConfigWithCloud(); // 先与云端对账，再回填（另一台手机填的 Key 自动带过来）
    const config = await getOCRConfig();
    if (config) {
      ocrProviderName = 'baidu'; // 腾讯云未实现，旧配置一律回百度
      apiKey = config.apiKey;
      secretKey = config.secretKey;
      hasConfig = true;
      showOcrKeys = false;
    } else {
      showOcrKeys = true;
    }
    // 加载本月额度：与账号级云端计数对账合并（双手机合计），未登录/失败用本地
    todayQuota = await syncOcrUsageWithCloud();
    // 从识别页切回来/页面重新可见时刷新额度，避免显示旧数字
    const refreshQuota = async () => { if (!document.hidden) todayQuota = await syncOcrUsageWithCloud(); };
    document.addEventListener('visibilitychange', refreshQuota);
    window.addEventListener('focus', refreshQuota);
    // Load saved mode from IndexedDB
    const modeStored = await (await import('$lib/db')).db.settings.get('ocr_mode');
    if (modeStored?.value) {
      try {
        ocrModeValue = JSON.parse(modeStored.value);
        ocrMode.set(ocrModeValue);
      } catch {}
    }
  });

  async function handleSaveCreatorName() {
    if (creatorSaving) return;
    creatorSaving = true;
    try {
      creatorName = await setCreatorName(creatorName);
      creatorMsg = creatorName ? `✅ 已保存，新记的账会标注「${creatorName}」` : '已清除昵称，新记的账不再标注记账人';
    } catch {
      creatorMsg = '❌ 保存失败，请重试';
    } finally {
      creatorSaving = false;
    }
  }

  async function handleChangePassword() {
    passwordMsg = '';
    if (passwordSaving) return;
    if (!oldPassword || !newPassword || !confirmNewPassword) {
      passwordMsg = '请填写所有字段';
      return;
    }
    if (newPassword !== confirmNewPassword) {
      passwordMsg = '两次密码不一致';
      return;
    }
    if (newPassword.length < 4) {
      passwordMsg = '新密码至少4位';
      return;
    }
    if (!userId) {
      passwordMsg = '请先登录';
      return;
    }
    passwordSaving = true;
    try {
      const result = await changePassword(userId, oldPassword, newPassword);
      if (result.success) {
        passwordMsg = '✅ 密码修改成功';
        oldPassword = '';
        newPassword = '';
        confirmNewPassword = '';
      } else {
        passwordMsg = '❌ ' + (result.error ?? '修改失败');
      }
    } finally {
      passwordSaving = false;
    }
  }

  async function handleChangeUsername() {
    nameMsg = '';
    if (nameSaving) return;
    if (!userId) {
      nameMsg = '请先登录';
      return;
    }
    nameSaving = true;
    try {
      const result = await changeUsername(userId, newName);
      if (result.success) {
        // 同步显示层 + 会话存储里的 username（restoreSession 按 userId 查，不依赖存储名，
        // 此处只更新展示缓存；不能 clearSession，那会清掉登录态导致下次要重登）
        const trimmed = newName.trim();
        currentUsername.set(trimmed);
        const { db } = await import('$lib/db');
        const sessionRow = await db.settings.get('session');
        if (sessionRow?.value) {
          try {
            const s = JSON.parse(sessionRow.value);
            if (s.userId === userId) s.username = trimmed;
            await db.settings.put({ key: 'session', value: JSON.stringify(s) });
          } catch {}
        }
        localStorage.setItem('xiaoliuji_session', JSON.stringify({ ...JSON.parse(localStorage.getItem('xiaoliuji_session') ?? '{}'), username: trimmed }));
        nameMsg = '✅ 账户名已更新';
      } else {
        nameMsg = '❌ ' + (result.error ?? '修改失败');
      }
    } finally {
      nameSaving = false;
    }
  }

  async function handleSaveOCRConfig() {
    ocrMsg = '';
    if (ocrSaving) return;
    if (!apiKey || apiKey.length < 10) {
      ocrMsg = '❌ 请输入有效的 API Key';
      return;
    }
    if (!secretKey || secretKey.length < 10) {
      ocrMsg = '❌ 请输入有效的 Secret Key';
      return;
    }
    ocrSaving = true;
    try {
      await saveConfig({mode: ocrModeValue,
        provider: ocrProviderName as 'baidu' | 'tencent',
        apiKey,
        secretKey
      });
      // 同步模式到 store
      setMode(ocrModeValue as 'local' | 'cloud' | 'auto' | 'smart');
      hasConfig = true;
      ocrMsg = '✅ 配置保存成功！';
      // 更新 OCR 页面状态
      ocrProvider.set(ocrProviderName as 'baidu' | 'tencent');
    } catch (e) {
      ocrMsg = '❌ 保存失败: ' + (e as Error).message;
    } finally {
      ocrSaving = false;
    }
  }

  async function handleSyncLogin() {
    syncMsg = '';
    if (syncing) return;
    if (!sync.baseUrl.trim()) { syncMsg = '请先填写同步服务器地址'; return; }
    if (!sync.phone.trim() || !syncPassword) { syncMsg = '请填写手机号和密码'; return; }
    if (syncPassword.length < 8) { syncMsg = '同步密码至少 8 位'; return; }
    syncing = true;
    try {
      const r = await syncLoginAndStart(sync.phone.trim(), syncPassword, $currentLedgerId ? [$currentLedgerId] : []);
      if (r.ok) { syncMsg = '✅ 登录成功，已开始自动同步'; syncPassword = ''; }
      else syncMsg = '❌ ' + (r.error ?? '登录失败');
    } catch { syncMsg = '❌ 网络错误，请检查服务器地址'; }
    finally { syncing = false; }
  }

  async function handleSyncPullNow() {
    pullMsg = '拉取中…';
    await manualPull();
    pullMsg = '✅ 已手动刷新';
    setTimeout(() => { pullMsg = ''; }, 2000);
  }

  function handleSyncLogout() {
    syncLogout();
    syncPassword = '';
    sharePhone = '';
    shareMsg = '';
    syncMsg = '已退出云同步（本地数据保留）';
  }

  async function handleShareLedger() {
    shareMsg = '';
    if (sharing) return;
    if (!sharePhone.trim()) {
      shareMsg = '❌ 请输入对方手机号';
      return;
    }
    sharing = true;
    try {
      const r = await syncShareLedger($currentLedgerId, sharePhone.trim());
      if (r.ok) {
        shareMsg = `✅ 已将当前账本共享给 ${sharePhone.trim()}，对方点一下“手动刷新”即可同步`;
        sharePhone = '';
      } else {
        shareMsg = '❌ ' + (r.error ?? '共享失败');
      }
    } finally {
      sharing = false;
    }
  }

  async function handleClearOCRConfig() {
    try {
      await clearConfig();
      apiKey = '';
      secretKey = '';
      hasConfig = false;
      ocrMsg = '✅ 配置已清除';
    } catch (e) {
      ocrMsg = '❌ 清除失败: ' + (e as Error).message;
    }
  }

  function handleAppLogout() {
    syncLogout();
    clearSession();
    currentUserId.set(0);
    currentUsername.set('');
    currentLedgerId.set(0);
    goto('/login');
  }

  async function handleDeleteAccount() {
    if (!confirm('确定要删除账户吗？此操作不可恢复，所有消费记录将被清空！')) return;
    if (!userId) return;
    deleting = true;
    try {
      await deleteUser(userId);
      clearSession();
      localStorage.removeItem('xiaoliuji_session');
      goto('/login');
    } catch {
      passwordMsg = '❌ 删除失败，请重试';
    } finally {
      deleting = false;
    }
  }
</script>

<div class="min-h-screen bg-paper">
  <main class="px-4 py-4 max-w-md mx-auto space-y-4 pb-24">

    <!-- 第 1 层：我的账户（状态 + 退出登录 + 可折叠改名/改密） -->
    <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
      <div class="flex items-center gap-3">
        <div class="w-11 h-11 rounded-full bg-clay-100 flex items-center justify-center text-lg font-semibold text-clay-700 shrink-0"
             style="font-family:'JetBrains Mono',monospace;">
          {username?.[0]?.toUpperCase() ?? '用'}
        </div>
        <div class="flex-1 min-w-0">
          <div class="font-semibold text-ink text-base truncate">{username || '用户'}</div>
          <div class="flex items-center gap-1.5 mt-0.5 text-xs text-stone-400">
            <span class="w-1.5 h-1.5 rounded-full {sync.loggedIn ? 'bg-emerald-500' : 'bg-stone-300'}"></span>
            <span>{sync.loggedIn ? `已开启云同步 · ${sync.phone}` : '仅本设备存储'}</span>
          </div>
        </div>
        <button type="button" onclick={handleAppLogout}
          class="px-3 py-1.5 rounded-full border border-stone-200 text-xs font-medium text-stone-600 hover:bg-stone-50 transition-colors shrink-0">
          退出登录
        </button>
      </div>

      <button type="button" onclick={() => showAccountEdit = !showAccountEdit}
        class="w-full flex items-center justify-between pt-2.5 border-t border-stone-100 text-xs text-stone-500 hover:text-ink transition-colors">
        <span>修改账户名 / 密码</span>
        <span class="transition-transform {showAccountEdit ? 'rotate-180' : ''}">▾</span>
      </button>

      {#if showAccountEdit}
        <div class="space-y-4 pt-2 border-t border-stone-100">
          <form onsubmit={(e) => { e.preventDefault(); handleChangeUsername(); }} class="space-y-2.5">
            <label for="account-name" class="block text-xs font-medium text-ink">修改账户名</label>
            <div class="flex gap-2">
              <input id="account-name" type="text" bind:value={newName} placeholder="新账户名（至少2字符）"
                class="input-field py-2 text-sm flex-1" />
              <button type="submit" disabled={nameSaving}
                class="px-4 py-2 rounded-xl bg-clay-600 text-white text-xs font-medium hover:bg-clay-700 disabled:opacity-50 shrink-0">
                {nameSaving ? '保存中…' : '保存'}
              </button>
            </div>
            {#if nameMsg}
              <p class="text-xs font-medium {nameMsg.includes('更新') ? 'text-green-600' : 'text-red-600'}">{nameMsg}</p>
            {/if}
          </form>

          <form onsubmit={(e) => { e.preventDefault(); handleChangePassword(); }} class="space-y-2.5 pt-3 border-t border-stone-100">
            <span class="block text-xs font-medium text-ink">修改登录密码</span>
            <input type="password" bind:value={oldPassword} placeholder="当前密码" class="input-field py-2 text-sm" />
            <input type="password" bind:value={newPassword} placeholder="新密码" class="input-field py-2 text-sm" />
            <input type="password" bind:value={confirmNewPassword} placeholder="确认新密码" class="input-field py-2 text-sm" />
            {#if passwordMsg}
              <p class="text-xs font-medium {passwordMsg.includes('成功') ? 'text-green-600' : 'text-red-600'}">{passwordMsg}</p>
            {/if}
            <button type="submit" disabled={passwordSaving}
              class="btn-primary w-full py-2.5 text-sm disabled:opacity-50">
              {passwordSaving ? '修改中…' : '确认修改密码'}
            </button>
          </form>
        </div>
      {/if}
    </div>

    <!-- 记账人昵称：本机专属，两台手机各设自己的 -->
    <div class="bg-white rounded-2xl shadow-card p-4 space-y-2.5">
      <div>
        <h2 class="font-semibold text-ink text-base">记账人昵称</h2>
        <p class="text-xs text-stone-400 mt-0.5">两台手机同账号记账时，靠昵称区分谁记的。每台手机各设自己的（如陈航 / 妻子），只存本机。</p>
      </div>
      <form onsubmit={(e) => { e.preventDefault(); handleSaveCreatorName(); }} class="flex gap-2">
        <input type="text" bind:value={creatorName} placeholder="如：陈航" maxlength="12" aria-label="记账人昵称"
          class="input-field py-2 text-sm flex-1" />
        <button type="submit" disabled={creatorSaving}
          class="px-4 py-2 rounded-xl bg-clay-600 text-white text-xs font-medium hover:bg-clay-700 disabled:opacity-50 shrink-0">
          {creatorSaving ? '保存中…' : '保存'}
        </button>
      </form>
      {#if creatorMsg}
        <p class="text-xs font-medium {creatorMsg.startsWith('❌') ? 'text-red-600' : 'text-green-600'}">{creatorMsg}</p>
      {:else if !creatorName}
        <p class="text-xs text-amber-600">还没设置昵称，新记的账会归到「未标注」。</p>
      {/if}
    </div>

    <!-- 第 2 层：常用管理（一屏直达：账本、分类、导出备份） -->
    <div class="bg-white rounded-2xl shadow-card overflow-hidden">
      <div class="px-4 pt-3.5 pb-1 text-xs font-medium text-stone-400">常用管理</div>
      <div class="divide-y divide-stone-100">
        <a href="/ledger" class="flex items-center gap-3 px-4 py-3.5 hover:bg-stone-50 transition-colors">
          <div class="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>
          </div>
          <div class="flex-1 min-w-0">
            <div class="font-medium text-ink text-sm">账本管理</div>
            <div class="text-xs text-stone-400">新建账本 / 切换账本 / 邀请码</div>
          </div>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
        </a>
        <a href="/categories" class="flex items-center gap-3 px-4 py-3.5 hover:bg-stone-50 transition-colors">
          <div class="w-9 h-9 rounded-xl bg-amber-50 text-clay-600 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/></svg>
          </div>
          <div class="flex-1 min-w-0">
            <div class="font-medium text-ink text-sm">分类管理</div>
            <div class="text-xs text-stone-400">新增 / 编辑 / 删除消费分类</div>
          </div>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
        </a>
        <a href="/export" class="flex items-center gap-3 px-4 py-3.5 hover:bg-stone-50 transition-colors">
          <div class="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
          </div>
          <div class="flex-1 min-w-0">
            <div class="font-medium text-ink text-sm">导出与全量备份</div>
            <div class="text-xs text-stone-400">CSV / JSON 导出与整库备份恢复</div>
          </div>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
        </a>
      </div>
    </div>

    <!-- 第 3 层：云同步与双手机共账 -->
    <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
      <div class="flex items-center justify-between">
        <div>
          <h2 class="font-semibold text-ink text-sm">云同步与双手机共账</h2>
          <p class="text-xs text-stone-400 mt-0.5">
            {sync.loggedIn ? `已连接 ${sync.phone} · 前台每 30 秒自动同步` : '登录手机号开启多设备实时同步'}
          </p>
        </div>
        <button type="button" onclick={() => showSyncServer = !showSyncServer}
          class="text-xs text-stone-400 hover:text-clay-600 transition-colors">
          {showSyncServer ? '收起地址' : '服务器设置'}
        </button>
      </div>

      {#if showSyncServer}
        <div class="bg-stone-50 rounded-xl p-3 space-y-1.5">
          <label for="sync-base-url" class="block text-xs font-medium text-ink">同步服务器地址（高级）</label>
          <input id="sync-base-url" type="text" oninput={(e) => setBaseUrl((e.target as HTMLInputElement).value)}
            value={sync.baseUrl} placeholder="https://sync.chdev.dpdns.org" class="input-field py-2 text-sm" />
          <p class="text-[11px] text-stone-400">已默认配置好线上地址，两台手机保持一致即可</p>
        </div>
      {/if}

      {#if !sync.loggedIn}
        <div class="space-y-2.5">
          <div>
            <label for="sync-phone" class="block text-xs font-medium text-ink mb-1">手机号</label>
            <input id="sync-phone" type="tel" oninput={(e) => syncState.update(s => ({...s, phone: (e.target as HTMLInputElement).value}))}
              value={sync.phone} placeholder="输入你的手机号" class="input-field py-2.5 text-sm" />
          </div>
          <div>
            <label for="sync-password" class="block text-xs font-medium text-ink mb-1">同步密码</label>
            <input id="sync-password" type="password" bind:value={syncPassword} placeholder="登录或首次自动注册密码" class="input-field py-2.5 text-sm" />
          </div>
          {#if syncMsg}
            <p class="text-xs font-medium {syncMsg.includes('✅') ? 'text-green-600' : 'text-red-600'}">{syncMsg}</p>
          {/if}
          <button onclick={handleSyncLogin} disabled={syncing} class="btn-primary w-full py-2.5 text-sm disabled:opacity-50">
            {syncing ? '连接中…' : '开启云同步'}
          </button>
        </div>
      {:else}
        <div class="flex gap-2">
          <button onclick={handleSyncPullNow} class="flex-1 border border-stone-200 text-stone-700 py-2 rounded-xl text-xs font-medium hover:bg-stone-50 transition-all">
            立即同步
          </button>
          <button onclick={handleSyncLogout} class="flex-1 border border-red-200 text-red-600 py-2 rounded-xl text-xs font-medium hover:bg-red-50 transition-all">
            断开同步
          </button>
        </div>
        {#if pullMsg}
          <p class="text-xs text-stone-500 text-center">{pullMsg}</p>
        {/if}
        <div class="pt-3 border-t border-stone-100 space-y-2">
          <label for="sync-share-phone" class="block text-xs font-medium text-ink">共享当前账本给另一台手机</label>
          <div class="flex gap-2">
            <input id="sync-share-phone" type="tel" bind:value={sharePhone}
              placeholder="输入对方已登录的手机号" class="input-field text-sm py-2 flex-1" />
            <button type="button" onclick={handleShareLedger} disabled={sharing}
              class="px-3.5 py-2 rounded-xl bg-clay-600 text-white text-xs font-medium hover:bg-clay-700 transition-colors disabled:opacity-50 shrink-0">
              {sharing ? '共享中…' : '共享'}
            </button>
          </div>
          <p class="text-[11px] text-stone-400">对方手机登录云同步后，在这里输入对方手机号即可双向共账</p>
          {#if shareMsg}
            <p class="text-xs font-medium {shareMsg.includes('✅') ? 'text-green-600' : 'text-red-600'}">{shareMsg}</p>
          {/if}
        </div>
      {/if}
    </div>

    <!-- 第 3 层（续）：拍照识别（OCR）配置（已配置密钥默认折叠） -->
    <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
      <div class="flex items-center justify-between">
        <div>
          <h2 class="font-semibold text-ink text-sm">拍照识别（OCR）</h2>
          <p class="text-xs text-stone-400 mt-0.5">
            {hasConfig ? '已配置百度云端密钥 · 免费额度高精度+标准版各1000次/月' : '未配置云端密钥，当前使用本地离线识别'}
          </p>
        </div>
        <button type="button" onclick={() => showOcrKeys = !showOcrKeys}
          class="text-xs text-clay-600 font-medium hover:underline shrink-0">
          {showOcrKeys ? '收起' : (hasConfig ? '修改密钥' : '配置密钥')}
        </button>
      </div>

      <div>
        <label for="ocr-mode-select" class="block text-xs font-medium text-ink mb-1">识别模式</label>
        <select id="ocr-mode-select" bind:value={ocrModeValue} class="input-field py-2.5 text-sm">
          <option value="smart">智能切换（高精度 → 标准版 → 本地）</option>
          <option value="cloud">仅云端（百度 OCR）</option>
          <option value="local">仅本地离线</option>
        </select>
      </div>

      {#if hasConfig}
        {@const accRemaining = 1000 - todayQuota.accurate.count}
        {@const genRemaining = 1000 - todayQuota.general.count}
        <div class="bg-stone-50 rounded-xl p-3 space-y-2">
          <p class="text-xs text-stone-400">本月已用（双手机合计）</p>
          <div>
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="text-stone-500">百度高精度版</span>
              <span class={todayQuota.accurate.quotaExhausted ? 'text-red-500 font-medium' : accRemaining <= 100 ? 'text-amber-600 font-medium' : 'text-stone-500'}>
                {todayQuota.accurate.quotaExhausted ? '已耗尽' : `${todayQuota.accurate.count} / 1000 次`}
              </span>
            </div>
            <div class="w-full h-1.5 bg-stone-200/80 rounded-full overflow-hidden">
              <div class="h-full rounded-full transition-all duration-300 {todayQuota.accurate.quotaExhausted ? 'bg-red-400' : accRemaining <= 100 ? 'bg-amber-400' : 'bg-clay-500'}"
                   style="width:{todayQuota.accurate.quotaExhausted ? 100 : Math.min(100, Math.round(todayQuota.accurate.count / 1000 * 100))}%"></div>
            </div>
          </div>
          <div>
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="text-stone-500">百度标准版</span>
              <span class={todayQuota.general.quotaExhausted ? 'text-red-500 font-medium' : genRemaining <= 100 ? 'text-amber-600 font-medium' : 'text-stone-500'}>
                {todayQuota.general.quotaExhausted ? '已耗尽' : `${todayQuota.general.count} / 1000 次`}
              </span>
            </div>
            <div class="w-full h-1.5 bg-stone-200/80 rounded-full overflow-hidden">
              <div class="h-full rounded-full transition-all duration-300 {todayQuota.general.quotaExhausted ? 'bg-red-400' : genRemaining <= 100 ? 'bg-amber-400' : 'bg-clay-500'}"
                   style="width:{todayQuota.general.quotaExhausted ? 100 : Math.min(100, Math.round(todayQuota.general.count / 1000 * 100))}%"></div>
            </div>
          </div>
        </div>
      {/if}

      {#if showOcrKeys}
        <div class="space-y-2.5 pt-2 border-t border-stone-100">
          <div>
            <label for="ocr-api-key" class="block text-xs font-medium text-ink mb-1">百度 API Key</label>
            <input id="ocr-api-key" type="text" bind:value={apiKey} placeholder="输入百度 API Key" class="input-field py-2 text-sm" />
          </div>
          <div>
            <label for="ocr-secret-key" class="block text-xs font-medium text-ink mb-1">百度 Secret Key</label>
            <input id="ocr-secret-key" type="password" bind:value={secretKey} placeholder="输入百度 Secret Key" class="input-field py-2 text-sm" />
          </div>
          {#if ocrMsg}
            <p class="text-xs font-medium {ocrMsg.includes('成功') || ocrMsg.includes('✅') ? 'text-green-600' : 'text-red-600'}">{ocrMsg}</p>
          {/if}
          <div class="flex gap-2">
            <button onclick={handleSaveOCRConfig} disabled={ocrSaving} class="btn-primary flex-1 py-2.5 text-sm disabled:opacity-50">
              {ocrSaving ? '保存中…' : '保存 OCR 配置'}
            </button>
            {#if hasConfig}
              <button onclick={handleClearOCRConfig} class="px-3 py-2.5 rounded-full border border-stone-200 text-xs text-stone-500 hover:bg-stone-50">
                清除
              </button>
            {/if}
          </div>
          <p class="text-[11px] text-stone-400">
            在 <a href="https://console.bce.baidu.com/ai/" target="_blank" class="text-clay-600 hover:underline">百度智能云控制台</a> 创建文字识别应用即可获取免费密钥
          </p>
        </div>
      {/if}
    </div>

    <!-- 危险操作（默认折叠，防止误触） -->
    <div class="bg-white rounded-2xl shadow-card p-4">
      <button type="button" onclick={() => showDanger = !showDanger}
        class="w-full flex items-center justify-between text-xs font-medium text-stone-400 hover:text-red-600 transition-colors">
        <span>危险操作（删除本地账户）</span>
        <span class="transition-transform {showDanger ? 'rotate-180' : ''}">▾</span>
      </button>
      {#if showDanger}
        <div class="mt-3 pt-3 border-t border-stone-100 space-y-2.5">
          <p class="text-xs text-stone-500">删除账户将永久清除本设备上的全部账本与消费记录，操作前请先导出全量备份。</p>
          <button onclick={handleDeleteAccount} disabled={deleting}
            class="w-full border border-red-200 text-red-600 py-2.5 rounded-full text-sm font-medium hover:bg-red-50 transition-all disabled:opacity-50">
            {deleting ? '删除中...' : '永久删除账户'}
          </button>
        </div>
      {/if}
    </div>

    <div class="text-center text-xs text-stone-300 py-2">
      小六记 · 柔纸记账本
    </div>
  </main>
</div>
