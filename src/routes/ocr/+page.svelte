<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { createExpense, getPaymentAccountSuggestions, COMMON_PAYMENT_ACCOUNTS } from '$lib/db/expenses';
  import { getCategories, getUnsortedCategoryId, UNSORTED_CATEGORY_NAME } from '$lib/db';
  import { centsToYuan } from '$lib/utils/format';
  import type { Category } from '$lib/db';
  import { currentUserId, currentLedgerId } from '$lib/session';
  import { createWorker, type Worker as TesseractWorker } from 'tesseract.js';
  import { get } from 'svelte/store';
  import { ocrMode, ocrProvider, loadConfig, hasCloudConfig, getTodayCloudQuota, isCloudQuotaNearlyExhausted } from '$lib/stores/ocr-config';
  import { callCloudOCR, runCloudOCRCascade, type OCRConfig, type DualQuota, getSmartModeConfig } from '$lib/ocr/cloud';
  import {
    parseAmountFromOCR,
    collectClassifiedAmounts,
    pickPaidAmount,
    parseAmount,
    detectMerchant,
    detectCategoryName,
    parseTime,
    extractPaymentAccount
  } from '$lib/ocr/parser';
  import { lookupLearnedCategory } from '$lib/parse/merchant-memory';
  import { validateBatchItem, isSuspectedDuplicate, type ExistingExpenseLike } from '$lib/ocr/batch-review';
  import { getExpenses } from '$lib/db/expenses';

  let ocrAmount = '';
  let ocrTime = new Date().toISOString().slice(0, 16);
  let ocrMerchant = '';
  let selectedCategory = 0;
  let detectedCatName = ''; // OCR 检测到的大类名，分类加载完后回填
  let remark = '';
  let ocrPaymentAccount = ''; // OCR 识别带入的支付账户/银行卡，可手动改
  let paymentAccountSuggestions: string[] = COMMON_PAYMENT_ACCOUNTS;
  let isRefund = false;
  let loading = false;
  let success = false;
  let successCount = 0; // 批量成功记录数
  let batchAllDone = false;
  // 云端额度（双版本）
  let cloudQuota: DualQuota = { period: '', accurate: { period: '', count: 0, quotaExhausted: false }, general: { period: '', count: 0, quotaExhausted: false } };
  // 响应式剩余次数
  $: cloudAccurateRemaining = 1000 - cloudQuota.accurate.count;
  $: cloudGeneralRemaining = 1000 - cloudQuota.general.count;
  let errorMsg = '';
  let ocrProgress = 0;
  let ocrRunning = false;
  let ocrError = '';
  // 云端 OCR 相关状态
  let cloudOCRInProgress = false;
  let cloudOCRError = '';
  let cloudHasConfig = false;
  let categories: Category[] = [];
  let unsortedCategoryId = 0; // 待整理兜底分类 id，分类加载后回填
  let selectedImage: string | null = null;
  let cameraInput: HTMLInputElement | undefined;
  let batchInput: HTMLInputElement | undefined;

  // ── 批量录入 ──────────────────────────────────────────────────────────
  interface BatchItem {
    id: string;
    imageDataUrl: string;
    ocrText: string;
    amount: string;
    merchant: string;
    paymentAccount: string;
    time: string;
    categoryId: number;
    rawOcrText: string;
    ocrDone: boolean;
    ocrBusy: boolean;
    categoryOptions: Category[];
    saved: boolean;
    // 识别状态：ok = 金额+商户都识别到；partial = 只有部分字段；failed = 基本没识别到
    ocrStatus: 'ok' | 'partial' | 'failed';
    expandRaw: boolean;
    remark: string;
    duplicate: boolean;
    saveError: string;
    // 识别建议值（用于"一键应用修正"）
    suggestAmount: string;
    suggestMerchant: string;
    suggestTime: string;
  }
  let batchItems: BatchItem[] = [];
  let batchBusy = false;
  let batchTotal = 0;        // 本次共选图数
  let batchRecognized = 0;   // 已识别完张数
  let batchSavedCount = 0;   // 已入库张数
  let batchMsg = '';         // 全部确认后的提示（哪几张有问题）
  let existingExpenses: ExistingExpenseLike[] = []; // 疑似重复比对用

  // 识别填充 item.amount/merchant/time 后，直接写对应 DOM input 的 .value。
  // 用 setTimeout(0) 确保在 Svelte 完成本次 batchItems=[...] 重渲染之后执行，避免被重置。
  // 识别填充 item.amount/merchant/time 后，直接写对应 DOM input 的 .value。
  // Svelte 4 风格下 input 的 value 属性只在节点创建时设一次，之后嵌套属性变更
  // 不会同步到 DOM。这里手动写 .value。三重保险：同步写一次 + 双 rAF 再写一次，
  // 防止后续重渲染把 .value 重置回旧的初始值。
  function writeInputs(item: BatchItem) {
    const doWrite = () => {
      const card = document.querySelector(`[data-item-id="${item.id}"]`);
      if (!card) return;
      const a = card.querySelector('input[data-field="amount"]') as HTMLInputElement | null;
      const m = card.querySelector('input[data-field="merchant"]') as HTMLInputElement | null;
      const p = card.querySelector('input[data-field="paymentAccount"]') as HTMLInputElement | null;
      const t = card.querySelector('input[data-field="time"]') as HTMLInputElement | null;
      if (a && a.value !== item.amount) a.value = item.amount;
      if (m && m.value !== item.merchant) m.value = item.merchant;
      if (p && p.value !== item.paymentAccount) p.value = item.paymentAccount;
      if (t && t.value !== item.time) t.value = item.time;
    };
    doWrite(); // 同步写一次
    requestAnimationFrame(() => requestAnimationFrame(doWrite)); // 两帧后再写，对抗重渲染重置
  }

  // ── 批量 OCR FIFO 队列（串行处理，避免 worker 竞态 + 云端并发） ──────
  let ocrQueue: BatchItem[] = [];
  let ocrQueueRunning = false;

  function triggerBatchSelect() { batchInput?.click(); }

  function handleBatchSelect(e: Event) {
    const files = Array.from((e.target as HTMLInputElement).files ?? []);
    if (files.length === 0) return;
    batchMsg = '';
    if (ledgerId > 0) getExpenses(ledgerId).then(list => { existingExpenses = list; refreshDuplicates(); }).catch(() => {});
    (e.target as HTMLInputElement).value = '';
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        batchItems = [...batchItems, {
          id,
          imageDataUrl: dataUrl,
          ocrText: '',
          amount: '',
          merchant: '',
          paymentAccount: '',
          time: new Date().toISOString().slice(0, 16),
          categoryId: 0,
          rawOcrText: '',
          ocrDone: false,
          ocrBusy: true,   // 立即标记为"识别中"，避免在 runBatchItemOCR 跑起来前闪现"识别失败"
          categoryOptions: categories,
          saved: false,
          ocrStatus: 'partial',  // 初始为 partial（等待识别），而非 failed
          expandRaw: false,
          suggestAmount: '',
          suggestMerchant: '',
          suggestTime: '',
          remark: '',
          duplicate: false,
          saveError: '',
        }];
        batchTotal += 1;
        // 入队，等待串行处理
        const item = batchItems[batchItems.length - 1];
        if (item) enqueueOCR(item);
      };
      reader.readAsDataURL(file);
    }
  }

  function enqueueOCR(item: BatchItem) {
    ocrQueue.push(item);
    if (!ocrQueueRunning) pumpOCRQueue();
  }

  async function pumpOCRQueue() {
    ocrQueueRunning = true;
    // 有限并发：云端模式并发 3（百度免费 QPS=2，超限由 runOCRAndGetText 降速重试兜底）；
    // 本地 Tesseract 串行，避免多 worker 卡顿。每张识别完立即更新自己的卡片进待核对，不等全部。
    let concurrency = 1;
    if (get(ocrMode) !== 'local') {
      try {
        const cloud = await import('$lib/ocr/cloud');
        if (await cloud.hasCloudConfig()) concurrency = 3;
      } catch { /* 保持串行 */ }
    }
    const workers = Array.from({ length: concurrency }, async () => {
      while (ocrQueue.length > 0) {
        const item = ocrQueue.shift()!;
        await runBatchItemOCR(item);
      }
    });
    await Promise.all(workers);
    ocrQueueRunning = false;
    // 队列处理期间新入队的（重试识别等）再泵一次
    if (ocrQueue.length > 0) pumpOCRQueue();
  }

  async function runBatchItemOCR(item: BatchItem) {
    item.ocrBusy = true;
    ocrError = ''; // 重置上一次识别（单张/批量）留下的错误状态，避免污染本次判断
    try {
      const fullText = await runOCRAndGetText(item.imageDataUrl);
      item.ocrText = fullText;
      console.log('[BATCH OCR] 识别结果长度=', fullText.length, '前100字=', fullText.slice(0, 100));
      if (fullText) {
        const m = detectMerchant(fullText);
        if (m) item.merchant = m;
        const pa = extractPaymentAccount(fullText);
        if (pa) item.paymentAccount = pa;
        const t = parseTime(fullText);
        if (t) item.time = t;
        const a = pickPaidAmount(collectClassifiedAmounts(fullText));
        if (a !== null) item.amount = String(a);
        item.rawOcrText = fullText;
        console.log('[BATCH OCR] 解析结果: amount=', item.amount, 'merchant=', item.merchant, 'time=', item.time);

        // 设置识别状态和建议值
        const hasAmount = item.amount !== '';
        const hasMerchant = item.merchant !== '';
        if (hasAmount && hasMerchant) {
          item.ocrStatus = 'ok';
        } else if (hasAmount || hasMerchant) {
          item.ocrStatus = 'partial';
        } else {
          item.ocrStatus = 'failed';
          item.expandRaw = true; // 失败时自动展开原始文本
        }

        // 生成建议值（即使当前已有值，也存一份供"应用建议"按钮使用）
        item.suggestAmount = item.amount;
        item.suggestMerchant = item.merchant;
        item.suggestTime = item.time;
      } else {
        item.ocrStatus = 'failed';
        item.expandRaw = true;
      }

      // Auto-pick category based on learned memory first, then keyword rules
      // 不阻塞识别结果展示：getCategories 失败/卡住也不影响金额/商户已填入
      const learnedCat = item.merchant ? await lookupLearnedCategory(item.merchant) : '';
      const catName = learnedCat || detectCategoryName(fullText || '', item.merchant);
      // 分类加载加 3s 超时兜底，避免 IndexedDB 查询 pending 时卡死整个识别流程
      const catTimeout: Promise<Category[]> = new Promise(resolve =>
        setTimeout(() => resolve([]), 3000));
      try {
        item.categoryOptions = await Promise.race([getCategories(ledgerId), catTimeout]);
      } catch {
        item.categoryOptions = [];
      }
      if (catName && item.categoryOptions.length > 0) {
        const exact = item.categoryOptions.find(c => c.name === catName);
        if (exact) item.categoryId = exact.id;
        else {
          const fuzzy = item.categoryOptions.find(c => catName.includes(c.name) || c.name.includes(catName));
          if (fuzzy) item.categoryId = fuzzy.id;
        }
      }
      if (!item.ocrDone) batchRecognized += 1;
      item.ocrDone = true;
      item.duplicate = isSuspectedDuplicate(item, existingExpenses);
      // 重渲染后直接写 DOM .value，绕开 Svelte 嵌套属性不响应问题
      batchItems = [...batchItems];
      writeInputs(item);
    } catch {
      if (!item.ocrDone) batchRecognized += 1;
      item.ocrDone = true;
      item.ocrStatus = 'failed';
      item.expandRaw = true;
      batchItems = [...batchItems];
    } finally {
      item.ocrBusy = false;
    }
  }

  function applySuggestion(item: BatchItem) {
    if (item.suggestAmount) item.amount = item.suggestAmount;
    if (item.suggestMerchant) item.merchant = item.suggestMerchant;
    if (item.suggestTime) item.time = item.suggestTime;
    // 更新状态
    const hasAmount = item.amount !== '';
    const hasMerchant = item.merchant !== '';
    if (hasAmount && hasMerchant) item.ocrStatus = 'ok';
    else if (hasAmount || hasMerchant) item.ocrStatus = 'partial';
    batchItems = [...batchItems];
    writeInputs(item);
  }

  // runOCR without the progress/running state side-effects (batch mode)
  // 云端上传前自动压缩图片（最长边 <= 1600px，JPEG 0.85），防止手机大图超百度 4MB 限制并提速
  function compressImageForCloud(imageDataUrl: string, maxSide = 1600, quality = 0.8): Promise<string> {
    return new Promise((resolve) => {
      const fallback = imageDataUrl.split(',')[1] ?? '';
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = Math.max(img.width, img.height);
          const ratio = maxDim > maxSide ? maxSide / maxDim : 1;
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) { resolve(fallback); return; }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const compressed = canvas.toDataURL('image/jpeg', quality);
          resolve(compressed.split(',')[1] ?? fallback);
        } catch {
          resolve(fallback);
        }
      };
      img.onerror = () => resolve(fallback);
      img.src = imageDataUrl;
    });
  }

  async function runOCRAndGetText(imageDataUrl: string): Promise<string> {
    // 智能/云端模式优先走云端（提速 3 倍以上，不再先卡死跑本地再覆盖）；
    // 云端未配置、仅本地模式、或云端失败/耗尽时再降级本地 Tesseract。
    ocrProgress = 10;

    if ($ocrMode !== 'local') {
      try {
        const cloud = await import('$lib/ocr/cloud');
        const hasConfig = await cloud.hasCloudConfig();
        if (hasConfig) {
          cloudHasConfig = hasConfig;
          const config = await cloud.getOCRConfig();
          if (config) {
            ocrProgress = 35;
            const imageBase64 = await compressImageForCloud(imageDataUrl);
            let cloudText = await cloud.runCloudOCRCascade(imageBase64, config);
            if (!cloudText) {
              // 并发可能撞百度 QPS=2 限流：降速等 1.2s 重试一次，不因并发丢结果
              await new Promise(r => setTimeout(r, 1200));
              cloudText = await cloud.runCloudOCRCascade(imageBase64, config);
            }
            cloudQuota = await cloud.getTodayCloudQuota();
            if (cloudText) {
              ocrProgress = 0;
              return cloudText;
            }
          }
        }
      } catch (e) {
        console.error('[BATCH OCR] 云端级联异常，降级本地:', e);
      }
    }

    // 仅本地模式或云端降级兜底
    const amountCount = (t: string) => (t.match(/\d+\.\d{2}/g) || []).length;
    let local = await runOCRWithPSM(imageDataUrl, 4).catch(() => '');
    if (amountCount(local) === 0) {
      const psm11 = await runOCRWithPSM(imageDataUrl, 11).catch(() => '');
      if (amountCount(psm11) > amountCount(local)) local = psm11;
    }

    ocrProgress = 0;
    return local;
  }

  function refreshDuplicates() {
    for (const i of batchItems) i.duplicate = isSuspectedDuplicate(i, existingExpenses);
    batchItems = [...batchItems];
  }

  function removeBatchItem(id: string) {
    batchItems = batchItems.filter(i => i.id !== id);
  }

  function clearBatch() {
    batchItems = [];
    batchTotal = 0; batchRecognized = 0; batchSavedCount = 0; batchMsg = ''; batchAllDone = false;
  }

  async function saveSingleBatchItem(item: BatchItem): Promise<boolean> {
    // 幂等锁：同一张图只允许入库一次，防止连点/单张与全部确认并发导致重复记录
    if (item.saved) return true;
    item.saved = true;
    const errors = validateBatchItem(item);
    if (errors.length > 0) {
      item.saveError = errors.join('；');
      item.saved = false; // 校验未通过，允许改完再确认
      batchItems = [...batchItems];
      return false;
    }
    item.saveError = '';
    const { createExpense } = await import('$lib/db/expenses');
    // 空商户兜底：识别/手填都没商户时，落到"待整理"分类，方便事后归类
    let catId = item.categoryId;
    if (!item.merchant.trim() && unsortedCategoryId > 0) catId = unsortedCategoryId;
    try {
      await createExpense(ledgerId, {
      userId,
      amount: item.amount,
      date: item.time || new Date().toISOString(),
      categoryId: catId,
      merchant: item.merchant || undefined,
      remark: item.remark || undefined,
      payment_account: item.paymentAccount || undefined,
        isRefund: false,
      });
    } catch (e) {
      item.saved = false;
      item.saveError = '入库失败，请重试';
      batchItems = [...batchItems];
      return false;
    }
    // 入库后从待核对列表移除并计数；新账加入重复比对池
    existingExpenses = [...existingExpenses, { amount_cents: Math.round(parseFloat(item.amount) * 100), merchant: item.merchant, paid_at: item.time }];
    batchItems = batchItems.filter(i => i.id !== item.id);
    batchSavedCount += 1;
    successCount = batchSavedCount;
    refreshDuplicates();
    return true;
  }

  async function saveAllBatchItems() {
    if (batchBusy) return;
    batchBusy = true;
    batchMsg = '';
    try {
      const problems: string[] = [];
      // 快照逐张确认：校验通过才入库，未通过留在列表并报出序号
      for (const item of [...batchItems]) {
        if (item.ocrBusy) { problems.push('识别中的'); continue; }
        const idx = batchItems.indexOf(item) + 1;
        const ok = await saveSingleBatchItem(item);
        if (!ok) problems.push(`第 ${idx} 张（${item.saveError}）`);
      }
      batchAllDone = batchItems.length === 0 && batchSavedCount > 0;
      if (problems.length > 0) batchMsg = `以下未入库，请修改后再确认：${problems.join('、')}`;
      else if (batchSavedCount > 0) batchMsg = `已入库 ${batchSavedCount} 笔 ✅`;
    } finally {
      batchBusy = false;
    }
  }
  let previousOcrResult: string | null = null;
  let worker: TesseractWorker | null = null;
  // worker 串行化锁：initWorker 会 terminate 旧 worker，
  // 并发调用（如 PSM 4 + PSM 11 的 Promise.all）会互相杀掉对方的 worker，
  // 导致 "Could not establish connection. Receiving end does not exist."
  let workerLock = Promise.resolve();

  let userId = 0;
  let ledgerId = 0;

  // 分类关键词表 MERCHANT_CATEGORY / CATEGORY_ALIASES 已抽到 $lib/parse/category-keywords 共享（与账单导入复用）

  // 合法 Tesseract LSTM 参数白名单，过滤掉不支持的键以减少噪音警告
  const VALID_TESS_PARAMS = new Set([
    'tessedit_pageseg_mode',
    'tessedit_char_whitelist',
    'tessedit_char_blacklist',
    'preserve_interword_spaces',
    'classify_bln_numeric_mode',
    'min_line_height',
    'textord_tabfind_stretch_factor',
  ]);

  async function initWorker(psm = 4, whitelist = '') {
    // worker 只创建一次，切换 PSM 用 setParameters 而不是 terminate+重建。
    // 反复 terminate+createWorker 会互杀 worker（wasm 实例没释放），导致 recognize 永远 pending。
    if (!worker) {
      try {
        worker = await createWorker('chi_sim+eng', 3, {
          logger: (m) => {
            if (m.status === 'recognizing text') {
              ocrProgress = Math.round(m.progress * 100);
            }
          },
          langPath: '/',
          corePath: '/tesseract-core-lstm.wasm.js',
        });
      } catch (e: any) {
        console.error('Worker init error:', e);
        ocrError = 'OCR 库加载失败，请检查网络后重试';
        return;
      }
    }
    // 只设置 LSTM 模式支持的参数（PSM / whitelist），worker 实例复用
    try {
      const params: Record<string, unknown> = {
        tessedit_pageseg_mode: psm as unknown as Tesseract.PSM,
      };
      if (whitelist) params['tessedit_char_whitelist'] = whitelist;
      await worker.setParameters(params);
    } catch { /* setParameters 失败不影响 recognize */ }
  }

  // Parse a single number-whitelist OCR strip → clean numeric value (or null).
  // The strip OCR is constrained to digits/¥/-/., so noise is minimal.
  // 本地 Tesseract 图片预处理：合理缩放（宽限定在 1000~1600px）+ 灰度化 + 深色模式自动反色 + 轻度对比度增强
  // 取消旧版暴力黑白二值化，避免浅灰文字丢失或阴影糊成黑块。
  function preprocessImage(imageDataUrl: string): Promise<string> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let targetW = img.width;
          if (targetW < 1000) targetW = Math.min(1600, Math.round(targetW * 2));
          else if (targetW > 1600) targetW = 1600;
          const scale = targetW / img.width;
          const targetH = Math.max(1, Math.round(img.height * scale));

          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d')!;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, targetW, targetH);

          const imageData = ctx.getImageData(0, 0, targetW, targetH);
          const d = imageData.data;

          // 先算平均亮度：若 < 128 判定为深色模式截图，自动反色成白底黑字供 Tesseract 识别
          let lumSum = 0;
          const pixelCount = d.length / 4;
          for (let i = 0; i < d.length; i += 4) {
            lumSum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          }
          const isDarkBg = lumSum / pixelCount < 128;

          const contrast = 1.25;
          for (let i = 0; i < d.length; i += 4) {
            let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            if (isDarkBg) g = 255 - g;
            g = Math.min(255, Math.max(0, contrast * (g - 128) + 128));
            d[i] = d[i + 1] = d[i + 2] = g;
          }

          ctx.putImageData(imageData, 0, 0);
          resolve(canvas.toDataURL('image/png'));
        } catch (e) {
          console.error('Preprocess error:', e);
          resolve(imageDataUrl);
        }
      };
      img.onerror = () => resolve(imageDataUrl);
      img.src = imageDataUrl;
    });
  }

  // 多 PSM 尝试：不同分页模式对账单截图效果不同
  async function runOCRWithPSM(imageDataUrl: string, psm: number): Promise<string> {
    // 串行化：init + preprocess + recognize 全程持有锁，
    // 避免下一次 initWorker 的 terminate 杀掉正在 recognize 的 worker。
    const prev = workerLock;
    const next = prev.then(async () => {
      await initWorker(psm);
      if (ocrError) return '';
      if (!worker) return '';
      const processedUrl = await preprocessImage(imageDataUrl);
      const { data } = await worker!.recognize(processedUrl);
      return data.text.trim();
    }).catch(() => '');
    workerLock = next.then(() => {}, () => {});
    return await next;
  }

  async function runOCR(imageDataUrl: string) {
    ocrError = '';
    ocrRunning = true;
    ocrProgress = 5;
    errorMsg = '';
    cloudOCRError = '';

    const img = await loadImage(imageDataUrl);
    if (!img) {
      ocrRunning = false;
      errorMsg = '图片加载失败，请重试';
      return;
    }

    const currentMode = $ocrMode;
    let shouldTryCloud = false;

    if (cloudHasConfig) {
      if (currentMode === 'cloud') {
        shouldTryCloud = true;
      } else if (currentMode === 'smart' || currentMode === 'auto') {
        const { isCloudQuotaNearlyExhausted } = await import('$lib/ocr/cloud');
        const accurateNearly = await isCloudQuotaNearlyExhausted('accurate_basic');
        const generalNearly = await isCloudQuotaNearlyExhausted('general_basic');
        if (!accurateNearly || !generalNearly) {
          shouldTryCloud = true;
        }
      }
    }

    // Step 1：智能/云端模式直接先走云端（压缩后秒级出结果），失败或无额度才降级本地
    let fullText = '';
    let cloudSucceeded = false;

    if (shouldTryCloud) {
      try {
        ocrProgress = 20;
        const cloud = await import('$lib/ocr/cloud');
        const config = await cloud.getOCRConfig();
        if (config) {
          const imageBase64 = await compressImageForCloud(imageDataUrl);
          ocrProgress = 45;
          const cloudText = (await runCloudOCRCascade(imageBase64, config)) ?? '';
          cloudQuota = await cloud.getTodayCloudQuota();
          if (cloudText) {
            fullText = cloudText;
            cloudSucceeded = true;
          } else {
            cloudOCRError = '云端额度已用完或识别失败，已自动降级为本地识别';
          }
        }
      } catch (e) {
        cloudOCRError = '云端 OCR 失败，已自动降级为本地识别：' + (e as Error).message;
      }
    }

    // Step 2：未走云端或云端失败 → 降级本地 Tesseract（PSM4 优先，无金额补 PSM11）
    if (!cloudSucceeded) {
      ocrProgress = 55;
      const amountCount = (t: string) => (t.match(/\d+\.\d{2}/g) || []).length;
      fullText = await runOCRWithPSM(imageDataUrl, 4).catch(() => '');
      if (amountCount(fullText) === 0) {
        const psm11 = await runOCRWithPSM(imageDataUrl, 11).catch(() => '');
        if (amountCount(psm11) > amountCount(fullText)) fullText = psm11;
      }
    }

    // Step 3：结构化解析商户、分类、时间与金额
    const classified = collectClassifiedAmounts(fullText || '');
    if (fullText) {
      const merchant = detectMerchant(fullText);
      const learnedCat = merchant ? await lookupLearnedCategory(merchant) : '';
      const catName = learnedCat || detectCategoryName(fullText, merchant);
      const parsedTime = parseTime(fullText);
      previousOcrResult = fullText;
      if (merchant) ocrMerchant = merchant;
      const pa = extractPaymentAccount(fullText);
      if (pa) ocrPaymentAccount = pa;
      if (catName) {
        detectedCatName = catName;
        applyCategorySelection();
      }
      if (parsedTime) ocrTime = parsedTime;
    }

    if (!ocrError) {
      if (!cloudSucceeded) {
        const cleanTextMax = Math.max(
          0,
          ...classified.paid,
          ...classified.fulltextBig,
          ...classified.list,
          ...classified.discount
        );
        const biggest = await pickBiggestFontAmount(img);
        const crops = detectAmountLines(img, 4);
        for (const { canvas } of crops) {
          const amountText = await ocrAmountStrip(canvas);
          const val = parseAmountFromOCR(amountText);
          if (val !== null && !classified.bare.includes(val)) classified.bare.push(val);
        }
        const picked = pickPaidAmount(classified, biggest, cleanTextMax);
        ocrAmount = picked !== null ? String(picked) : '';
      } else {
        const picked = pickPaidAmount(classified);
        ocrAmount = picked !== null ? String(picked) : '';
      }
    }

    if (!ocrAmount) errorMsg = '未能识别到金额，请手动填写';

    ocrProgress = 100;
    ocrRunning = false;
    ocrProgress = 0;
  }

  function loadImage(src: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  // Return up to `n` crop results, each with the OCR value AND the line's font height
  // (in downsampled px). Tallest line first — that's the "biggest" amount.
  interface CropResult { canvas: HTMLCanvasElement; heightPx: number }
  function detectAmountLines(img: HTMLImageElement, n: number): CropResult[] {
    const W = img.width;
    const H = img.height;

    // Downsample for analysis (max 480px wide) to keep it fast
    const ds = document.createElement('canvas');
    const dsW = Math.min(W, 480);
    const dsH = Math.round(H * (dsW / W));
    ds.width = dsW;
    ds.height = dsH;
    const dsCtx = ds.getContext('2d')!;
    dsCtx.drawImage(img, 0, 0, W, H, 0, 0, dsW, dsH);
    const px = dsCtx.getImageData(0, 0, dsW, dsH).data;

    // Per-row dark-pixel count
    const rowDark: number[] = new Array(dsH).fill(0);
    for (let y = 0; y < dsH; y++) {
      let c = 0;
      for (let x = 0; x < dsW; x++) {
        const i = (y * dsW + x) * 4;
        const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        if (g < 110) c++;
      }
      rowDark[y] = c;
    }

    // Find contiguous text lines (runs of rows with enough dark pixels).
    const lines: { top: number; bottom: number; height: number; mass: number; cx: number }[] = [];
    const minDark = Math.max(3, dsW * 0.02);
    let y = 0;
    while (y < dsH) {
      while (y < dsH && rowDark[y] < minDark) y++;
      if (y >= dsH) break;
      const top = y;
      let bottom = y;
      while (bottom + 1 < dsH && rowDark[bottom + 1] >= minDark) bottom++;
      const mass = rowDark.slice(top, bottom + 1).reduce((a, b) => a + b, 0);
      // Estimate the horizontal center of ink on this line
      let cx = Math.floor(dsW / 2);
      if (mass > 0) {
        let sum = 0, cnt = 0;
        for (let yy = top; yy <= bottom; yy++) {
          for (let x = 0; x < dsW; x++) {
            const i = (yy * dsW + x) * 4;
            const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            if (g < 110) { sum += x; cnt++; }
          }
        }
        if (cnt > 0) cx = Math.round(sum / cnt);
      }
      lines.push({ top, bottom, height: bottom - top + 1, mass, cx });
      y = bottom + 1;
    }

    if (lines.length === 0) return [];

    // The amount is a LARGE-font line: its height should be well above the median.
    const heights = lines.map(l => l.height).sort((a, b) => a - b);
    const medianH = heights[Math.floor(heights.length / 2)];
    // Rank: height first (bigger font wins), then centered-ness (amounts are centered), then mass.
    const ranked = lines
      .map(l => ({
        l,
        // Bonus for lines significantly taller than median (real big-font lines)
        score: l.height * 2 + (l.height > medianH * 1.4 ? 20 : 0) + (Math.abs(l.cx - dsW / 2) < dsW * 0.15 ? 5 : 0),
      }))
      .sort((a, b) => b.score - a.score);

    const pick = ranked.slice(0, n).map(r => r.l);

    // Build a crop canvas for each picked line (tallest line first = biggest amount)
    const scale = H / dsH;
    const canvases: { canvas: HTMLCanvasElement; heightPx: number }[] = [];
    for (const best of pick) {
      if (best.height < 4) continue;
      const topOrig = Math.floor(best.top * scale);
      const bottomOrig = Math.ceil((best.bottom + 1) * scale);
      const margin = Math.max(4, Math.floor((bottomOrig - topOrig) * 0.6));
      const cropTop = Math.max(0, topOrig - margin);
      const cropBot = Math.min(H, bottomOrig + margin);

      const canvas = document.createElement('canvas');
      canvas.width = W * 2;
      canvas.height = (cropBot - cropTop) * 2;
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, cropTop, W, cropBot - cropTop, 0, 0, canvas.width, canvas.height);

      // Light threshold keeps anti-aliased digit edges intact
      const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = id.data;
      for (let i = 0; i < d.length; i += 4) {
        const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const v = g > 140 ? 255 : 0;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
      ctx.putImageData(id, 0, 0);

      console.log('[OCR] 金额行候选', best.top, best.bottom, 'h=', best.height);
      canvases.push({ canvas, heightPx: best.height });
    }

    return canvases;
  }

  async function ocrAmountStrip(crop: HTMLCanvasElement): Promise<string> {
    await initWorker(7, '-0123456789.¥￥, ');
    if (ocrError) return '';
    const { data } = await worker!.recognize(crop);
    return data.text.trim();
  }

  // Detect the page's largest-font digit blocks via per-row ink clustering,
  // then OCR each block with a DIGIT-WHITELIST PSM-7 pass. Tallest block = the
  // prominent 实付 (抖音 -7.90 / 违章 -149.34 / 云闪付 2,390.63) that full-page
  // Chinese OCR mangles. Returns the tallest block's clean value (or null).
  async function pickBiggestFontAmount(img: HTMLImageElement): Promise<number | null> {
    const W = img.width, H = img.height;
    // Downsample for cheap row-ink analysis
    const ds = document.createElement('canvas');
    const dsW = Math.min(W, 480);
    const dsH = Math.round(H * (dsW / W));
    ds.width = dsW; ds.height = dsH;
    const dctx = ds.getContext('2d')!;
    dctx.drawImage(img, 0, 0, W, H, 0, 0, dsW, dsH);
    const dpx = dctx.getImageData(0, 0, dsW, dsH).data;

    const rowDark = new Array(dsH).fill(0);
    for (let y = 0; y < dsH; y++) {
      let c = 0;
      for (let x = 0; x < dsW; x++) {
        const i = (y * dsW + x) * 4;
        const g = 0.299 * dpx[i] + 0.587 * dpx[i + 1] + 0.114 * dpx[i + 2];
        if (g < 110) c++;
      }
      rowDark[y] = c;
    }
    // Contiguous digit blocks (rows with enough ink)
    const blocks: { top: number; bottom: number; height: number; mass: number }[] = [];
    const minDark = Math.max(3, dsW * 0.02);
    let y = 0;
    while (y < dsH) {
      while (y < dsH && rowDark[y] < minDark) y++;
      if (y >= dsH) break;
      const top = y; let bottom = y;
      while (bottom + 1 < dsH && rowDark[bottom + 1] >= minDark) bottom++;
      const mass = rowDark.slice(top, bottom + 1).reduce((a, b) => a + b, 0);
      blocks.push({ top, bottom, height: bottom - top + 1, mass });
      y = bottom + 1;
    }
    if (blocks.length === 0) return null;
    // The 2 tallest blocks with the most ink (big fonts carry more ink)
    const ranked = [...blocks].sort((a, b) => (b.height * 3 + b.mass / 20) - (a.height * 3 + a.mass / 20));
    const picks = ranked.slice(0, 2).filter(b => b.height >= 4);

    await initWorker(7, '-0123456789.¥￥,');
    if (ocrError) return null;
    const scale = H / dsH;
    let best: number | null = null;
    for (const b of picks) {
      const topOrig = Math.floor(b.top * scale);
      const bottomOrig = Math.ceil((b.bottom + 1) * scale);
      const margin = Math.max(4, Math.floor((bottomOrig - topOrig) * 0.5));
      const y0 = Math.max(0, topOrig - margin);
      const y1 = Math.min(H, bottomOrig + margin);
      const c = document.createElement('canvas');
      c.width = W * 2; c.height = (y1 - y0) * 2;
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, y0, W, y1 - y0, 0, 0, c.width, c.height);
      const raw = await ocrAmountStrip(c);
      const v = parseAmountFromOCR(raw);
      console.log('[OCR] 大字块候选 →', raw, '=', v ?? '', '(h=', b.height + ')');
      if (v !== null && (best === null || v > best)) best = v;
    }
    return best;
  }

  function applyOCRResult(text: string) {
    const amount = parseAmount(text);
    if (amount) ocrAmount = amount;

    const merchant = detectMerchant(text);
    if (merchant) ocrMerchant = merchant;

    const pa = extractPaymentAccount(text);
    if (pa) ocrPaymentAccount = pa;

    // Try to parse payment time from OCR text
    const parsedTime = parseTime(text);
    if (parsedTime) ocrTime = parsedTime;

    // Try to find matching category by name
    const catName = detectCategoryName(text, merchant);
    if (catName) {
      const matched = categories.find(c => c.name === catName);
      if (matched) selectedCategory = matched.id;
    }

    previousOcrResult = text;
  }

  // Apply the OCR-detected category (detectedCatName) against the currently
  // loaded `categories`. Safe to call any time — no-op if nothing detected yet.
  function applyCategorySelection() {
    if (!detectedCatName || categories.length === 0) return;
    // DB category names match the MERCHANT_CATEGORY big-category names exactly,
    // so prefer an exact match; fall back to a fuzzy substring match.
    const exact = categories.find(c => c.name === detectedCatName);
    if (exact) {
      selectedCategory = exact.id;
      return;
    }
    const fuzzy = categories.find(c => detectedCatName.includes(c.name) || c.name.includes(detectedCatName));
    if (fuzzy) selectedCategory = fuzzy.id;
  }

  function takePhoto() {
    cameraInput?.click();
  }

  function handleImageSelect(e: Event) {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      selectedImage = reader.result as string;
      ocrAmount = '';
      ocrMerchant = '';
      ocrPaymentAccount = '';
      remark = '';
      previousOcrResult = null;
      errorMsg = '';
      await runOCR(reader.result as string);
    };
    reader.readAsDataURL(file);
  }

  onMount(async () => {
    // 加载保存的 OCR 配置（包括模式）
    await loadConfig();
    
    // 详细调试日志
    console.log('[OCR] onMount called, mode=', $ocrMode);
    const initUserId = get(currentUserId);
    const initLedgerId = get(currentLedgerId);
    console.log('[OCR] Initial values: userId=', initUserId, 'ledgerId=', initLedgerId);

    if (initUserId > 0) userId = initUserId;
    if (initLedgerId > 0) {
      ledgerId = initLedgerId;
      console.log('[OCR] Initial ledgerId > 0, calling loadCategoriesNow');
      loadCategoriesNow();
    } else {
      console.log('[OCR] Initial ledgerId is 0, waiting for subscription');
    }

    // 订阅变化
    currentUserId.subscribe(v => {
      console.log('[OCR] currentUserId changed to', v);
      if (v !== userId) userId = v;
    });
    currentLedgerId.subscribe(v => {
      console.log('[OCR] currentLedgerId changed to', v, 'current ledgerId=', ledgerId);
      if (v !== ledgerId && v > 0) {
        ledgerId = v;
        console.log('[OCR] ledgerId updated, calling loadCategoriesNow');
        loadCategoriesNow();
      }
    });

    // 检查云端配置
    (async () => {
      cloudHasConfig = await (await import('$lib/ocr/cloud')).hasCloudConfig();
      if (cloudHasConfig) {
        cloudQuota = await (await import('$lib/ocr/cloud')).getTodayCloudQuota();
      }
    })();
  });

  async function loadCategoriesNow() {
    console.log('[OCR] loadCategoriesNow called, ledgerId=', ledgerId, 'userId=', userId);
    if (ledgerId <= 0) {
      console.log('[OCR] loadCategories skipped: ledgerId=', ledgerId);
      return;
    }
    try {
      const cats = await getCategories(ledgerId);
      console.log('[OCR] categories loaded:', cats.length, cats.map(c => c.name).join(','));
      categories = cats;
      paymentAccountSuggestions = await getPaymentAccountSuggestions(ledgerId).catch(() => COMMON_PAYMENT_ACCOUNTS);
      unsortedCategoryId = cats.find(c => c.name === UNSORTED_CATEGORY_NAME)?.id ?? 0;
      if (cats.length > 0 && selectedCategory === 0) {
        selectedCategory = cats[0].id;
      }
      applyCategorySelection();
    } catch (e) {
      console.error('[OCR] loadCategories failed:', e);
      errorMsg = '分类加载失败，请刷新重试';
    }
  }

  // 保留原函数名以兼容其他调用点（如 OCR 结果里直接调 applyCategorySelection）
  async function ensureCategories() { loadCategoriesNow(); }

  async function handleSubmit() {
    errorMsg = '';
    if (!ocrAmount || isNaN(parseFloat(ocrAmount)) || parseFloat(ocrAmount) <= 0) {
      errorMsg = '请输入有效金额';
      return;
    }
    loading = true;
    try {
      // 空商户兜底：识别/手填都没商户时，落到"待整理"分类，方便事后归类
      let catId = selectedCategory;
      if (!ocrMerchant.trim() && unsortedCategoryId > 0) catId = unsortedCategoryId;
      await createExpense(ledgerId, {
        userId,
        amount: ocrAmount,
        date: ocrTime || new Date().toISOString(),
        categoryId: catId,
        merchant: ocrMerchant || undefined,
        remark: remark || undefined,
        payment_account: ocrPaymentAccount || undefined,
        isRefund
      });
      success = true;
    } catch {
      errorMsg = '保存失败，请重试';
    } finally {
      loading = false;
    }
  }

  function goBack() { goto('/expenses'); }

  function resetForm() {
    ocrAmount = '';
    ocrTime = new Date().toISOString().slice(0, 16);
    ocrMerchant = '';
    ocrPaymentAccount = '';
    remark = '';
    isRefund = false;
    selectedImage = null;
    previousOcrResult = null;
    errorMsg = '';
    ocrError = '';
  }
</script>

<div class="min-h-screen bg-paper">
  <main class="px-4 py-4 max-w-md mx-auto space-y-4 pb-24">
    <!-- 支付账户建议（历史用过 + 常用项），单张/批量表单共用 -->
    <datalist id="ocr-payment-account-options">
      {#each paymentAccountSuggestions as account}
        <option value={account}></option>
      {/each}
    </datalist>
    {#if success}
      <div class="bg-white rounded-2xl shadow-card p-8 text-center">
        <div class="w-16 h-16 rounded-full bg-green-100 flex items-center justify-center text-3xl mx-auto mb-4">✅</div>
        <p class="text-xl font-semibold text-ink">记账成功！</p>
        <p class="text-sm text-stone-400 mt-1">¥{centsToYuan(parseFloat(ocrAmount) * 100)}</p>
        <button onclick={goBack} class="mt-6 btn-primary w-full">返回首页</button>
      </div>
    {:else}
      <!-- 拍照按钮 -->
      <div class="bg-white rounded-2xl shadow-card p-4 text-center">
        <button type="button" onclick={takePhoto}
          class="w-full flex flex-col items-center gap-3 cursor-pointer py-4 active:scale-[0.97] transition-transform">
          <div class="w-16 h-16 rounded-2xl bg-amber-50 flex items-center justify-center text-3xl">📸</div>
          <div>
            <p class="font-medium text-ink text-sm">拍摄小票 / 账单</p>
            <p class="text-xs text-stone-400 mt-0.5">点击拍照或从相册选择</p>
          </div>
        </button>
        <button type="button" onclick={triggerBatchSelect}
          class="mt-2 w-full flex items-center justify-center gap-2 py-3 rounded-xl border-2 border-dashed border-stone-300 text-stone-500 text-sm hover:border-clay-400 hover:text-clay-600 transition">
          <span>📋 批量录入（一次多张小票）</span>
        </button>
        <input
          id="camera-input"
          bind:this={cameraInput}
          type="file"
          accept="image/*"
          class="hidden"
          onchange={handleImageSelect}
        />
        <input
          id="batch-input"
          bind:this={batchInput}
          type="file"
          accept="image/*"
          multiple
          class="hidden"
          onchange={handleBatchSelect}
        />
        {#if selectedImage}
          <div class="mt-3 relative rounded-xl overflow-hidden">
            <img src={selectedImage} class="w-full h-48 object-cover" alt="预览" />
            {#if ocrRunning}
              <div class="absolute inset-0 bg-black/50 flex flex-col items-center justify-center gap-2">
                <div class="text-white text-sm font-medium">OCR 识别中...</div>
                <div class="w-32 h-1.5 bg-white/30 rounded-full overflow-hidden">
                  <div class="h-full bg-amber-500 rounded-full transition-all" style="width:{ocrProgress}%"></div>
                </div>
              </div>
            {/if}
            <button onclick={() => { selectedImage = null; previousOcrResult = null; ocrAmount = ''; ocrMerchant = ''; errorMsg = ''; }}
              class="absolute top-2 right-2 w-7 h-7 bg-black/50 text-white rounded-full flex items-center justify-center text-sm">
              ✕
            </button>
          </div>
        {/if}
      </div>

      <!-- 批量录入待确认列表 -->
      {#if batchItems.length > 0}
        <div class="bg-white rounded-2xl shadow-card p-4 space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <span class="text-sm font-semibold text-ink">待核对（{batchItems.length}）</span>
              {#if batchAllDone}
                <span class="ml-2 text-xs text-green-600 font-medium">全部已入库 ✅</span>
              {/if}
              <div class="text-[11px] text-stone-400 mt-0.5">共 {batchTotal} 张 · 已识别 {batchRecognized} · 待核对 {batchItems.length} · 已入库 {batchSavedCount}</div>
            </div>
            <div class="flex gap-2">
              {#if !batchAllDone}
                <button onclick={saveAllBatchItems} disabled={batchBusy}
                  class="px-3 py-1.5 bg-clay-600 text-white text-xs rounded-full font-medium disabled:opacity-40">
                  {batchBusy ? '入库中...' : '全部确认入库'}
                </button>
              {/if}
              <button onclick={clearBatch} class="text-xs text-stone-400 hover:text-red-500">清空</button>
            </div>
          </div>

          {#if batchMsg}
            <div class="text-xs rounded-lg px-3 py-2 {batchItems.length > 0 ? 'bg-amber-50 border border-amber-200 text-amber-700' : 'bg-green-50 border border-green-200 text-green-700'}">{batchMsg}</div>
          {/if}

          {#each batchItems as item, idx (item.id)}
            <div data-item-id={item.id} class="border rounded-xl overflow-hidden {item.ocrStatus === 'failed' ? 'border-red-200 bg-red-50/30' :
              item.ocrDone && validateBatchItem(item).length > 0 ? 'border-red-300 bg-red-50/20' :
              item.duplicate ? 'border-amber-300 bg-amber-50/40' :
              item.ocrStatus === 'partial' ? 'border-amber-200 bg-amber-50/30' : 'border-stone-200'}">
              <div class="flex">
                <div class="w-16 shrink-0 flex items-center justify-center bg-stone-100 p-2">
                  <img src={item.imageDataUrl} class="w-14 h-14 object-contain rounded" alt="" />
                </div>
                <div class="flex-1 min-w-0 p-3 space-y-2">
                  <!-- 状态标签行 -->
                  <div class="flex items-center gap-2">
                    <span class="text-[10px] text-stone-400 font-mono">#{idx + 1}</span>
                    {#if item.ocrBusy}
                      <span class="text-[10px] text-amber-600 animate-pulse">🔍 识别中…</span>
                    {:else if item.ocrStatus === 'failed'}
                      <span class="text-[10px] text-red-500 font-medium">⚠️ 识别失败，可重试或手动填写</span>
                      <button onclick={() => enqueueOCR(item)}
                        class="text-[10px] text-clay-600 hover:underline">重试识别</button>
                    {:else if item.ocrStatus === 'partial'}
                      <span class="text-[10px] text-amber-600 font-medium">⚡ 部分识别</span>
                      <button onclick={() => applySuggestion(item)}
                        class="text-[10px] text-clay-600 hover:underline">应用建议</button>
                    {:else}
                      <span class="text-[10px] text-green-600 font-medium">✅ 识别成功</span>
                    {/if}
                    <button onclick={() => removeBatchItem(item.id)}
                      class="ml-auto text-stone-300 hover:text-red-400 text-sm leading-none">✕</button>
                  </div>

                  <!-- 建议值提示（partial 时显示） -->
                  {#if item.ocrStatus === 'partial' && (item.suggestAmount !== item.amount || item.suggestMerchant !== item.merchant)}
                    <div class="text-[11px] bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5 text-amber-700">
                      💡 建议：金额 {item.suggestAmount ? item.suggestAmount : item.amount} · 商户 {item.suggestMerchant || '—'} · 时间 {item.suggestTime ? item.suggestTime.replace('T',' ') : '—'}
                      <button onclick={() => applySuggestion(item)} class="ml-1 underline text-amber-600">应用</button>
                    </div>
                  {/if}

                  <!-- 金额/商户（第一行）+ 时间（第二行）：value 属性 + oninput 写回 item；
                       识别完成后由 writeInputs() 直接写 DOM .value，绕开 Svelte 嵌套属性不响应问题。
                       两行布局，长识别值不被截断。 -->
                  <div class="grid grid-cols-[5rem_1fr] gap-1.5">
                    <input type="text" data-field="amount" value={item.amount}
                      oninput={(e) => { item.amount = (e.currentTarget as HTMLInputElement).value; item.saveError = ''; batchItems = [...batchItems]; }}
                      class="input-field !py-1.5 !px-2.5 text-sm font-mono font-semibold {item.ocrDone && (!item.amount.trim() || isNaN(parseFloat(item.amount)) || parseFloat(item.amount) <= 0) ? '!border-red-400 !bg-red-50' : ''}" placeholder="金额（必填）" />
                    <input type="text" data-field="merchant" value={item.merchant}
                      oninput={(e) => { item.merchant = (e.currentTarget as HTMLInputElement).value; }}
                      class="input-field !py-1.5 !px-2.5 text-sm truncate" placeholder="商户" />
                    <input type="text" data-field="paymentAccount" value={item.paymentAccount}
                      list="ocr-payment-account-options"
                      oninput={(e) => { item.paymentAccount = (e.currentTarget as HTMLInputElement).value; }}
                      class="input-field !py-1.5 !px-2.5 text-sm truncate col-span-2" placeholder="支付账户（识别带入，可改）" />
                    <input type="datetime-local" data-field="time" value={item.time}
                      oninput={(e) => { item.time = (e.currentTarget as HTMLInputElement).value; batchItems = [...batchItems]; }}
                      class="input-field !py-1.5 !px-2.5 text-xs col-span-2" />
                    <input type="text" value={item.remark}
                      oninput={(e) => { item.remark = (e.currentTarget as HTMLInputElement).value; }}
                      class="input-field !py-1.5 !px-2.5 text-sm truncate col-span-2" placeholder="备注（可选）" />
                  </div>
                  {#if item.duplicate}
                    <div class="text-[11px] bg-amber-50 border border-amber-300 rounded-lg px-2 py-1.5 text-amber-700">⚠️ 疑似重复：已有同日期、同金额、同商户的账目，确认不是重复再入库</div>
                  {/if}
                  {#if item.saveError}
                    <div class="text-[11px] text-red-500 font-medium">{item.saveError}</div>
                  {:else if item.ocrDone && validateBatchItem(item).length > 0}
                    <div class="text-[11px] text-red-500 font-medium">{validateBatchItem(item).join('；')}</div>
                  {/if}

                  <!-- 分类 + 入账 -->
                  <div class="flex items-center gap-2">
                    <select bind:value={item.categoryId}
                      class="input-field !py-1.5 !px-2.5 text-xs flex-1 min-w-0">
                      {#each item.categoryOptions as cat}
                        <option value={cat.id}>{cat.name}</option>
                      {/each}
                    </select>
                    <button onclick={() => removeBatchItem(item.id)}
                      class="px-3 py-1.5 bg-stone-100 text-stone-500 text-xs rounded-full hover:bg-red-50 hover:text-red-500 shrink-0">
                      放弃这张
                    </button>
                    <button onclick={() => saveSingleBatchItem(item)} disabled={item.ocrBusy || batchBusy || item.saved}
                      class="px-3 py-1.5 bg-clay-600 text-white text-xs rounded-full font-medium hover:bg-clay-700 disabled:opacity-30 shrink-0">
                      确认入库
                    </button>
                  </div>

                  <!-- 原始 OCR 文本折叠区（failed 时自动展开） -->
                  {#if item.rawOcrText}
                    <div>
                      <button onclick={() => { item.expandRaw = !item.expandRaw; batchItems = [...batchItems]; }}
                        class="text-[10px] text-stone-400 hover:text-stone-600">
                        {item.expandRaw ? '▲ 收起原始文本' : '▼ 查看原始 OCR 文本'}
                      </button>
                      {#if item.expandRaw}
                        <p class="mt-1 text-[11px] text-stone-500 font-mono bg-stone-50 rounded-lg p-2 max-h-20 overflow-y-auto whitespace-pre-wrap">
                          {item.rawOcrText}
                        </p>
                      {/if}
                    </div>
                  {/if}
                </div>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      <!-- 识别结果显示 -->
      {#if previousOcrResult && !ocrRunning}
        <div class="bg-white rounded-2xl shadow-card p-4">
          <div class="flex items-center gap-2 mb-2">
            <span class="text-sm font-medium text-ink">识别结果</span>
            <span class="text-xs text-stone-400 ml-auto">可点击修改</span>
          </div>

          <!-- 关键字段高亮 -->
          <div class="grid grid-cols-2 gap-2 mb-3">
            <div class="rounded-xl bg-amber-50 border border-amber-100 px-3 py-2">
              <div class="text-[10px] text-amber-600 font-medium mb-0.5">金额</div>
              <div class="text-base font-mono font-semibold text-amber-700">
                {ocrAmount ? '¥' + ocrAmount : '—'}
              </div>
            </div>
            <div class="rounded-xl bg-clay-50 border border-clay-100 px-3 py-2">
              <div class="text-[10px] text-clay-600 font-medium mb-0.5">商户</div>
              <div class="text-sm font-medium text-clay-700 truncate" title={ocrMerchant}>
                {ocrMerchant || '—'}
              </div>
            </div>
            <div class="rounded-xl bg-blue-50 border border-blue-100 px-3 py-2">
              <div class="text-[10px] text-blue-600 font-medium mb-0.5">时间</div>
              <div class="text-xs font-mono font-medium text-blue-700">
                {ocrTime ? ocrTime.replace('T', ' ') : '—'}
              </div>
            </div>
            <div class="rounded-xl bg-green-50 border border-green-100 px-3 py-2">
              <div class="text-[10px] text-green-600 font-medium mb-0.5">分类</div>
              <div class="text-sm font-medium text-green-700">
                {categories.find(c => c.id === selectedCategory)?.name || '—'}
              </div>
            </div>
          </div>

          <p class="text-xs text-stone-500 leading-relaxed whitespace-pre-wrap max-h-24 overflow-y-auto">{previousOcrResult}</p>
        </div>
      {/if}

      <!-- 云端 OCR 配置入口 -->
      {#if cloudHasConfig}
      <div class="bg-white rounded-2xl shadow-card p-4">
        <div class="flex items-center gap-2 mb-2">
          <span class="text-sm font-medium text-ink">云端 OCR</span>
          <span class="text-xs text-green-600 font-medium">已配置</span>
          <span class="text-xs bg-clay-100 text-clay-700 px-2 py-0.5 rounded-full">{$ocrMode}</span>
        </div>
        <p class="text-xs text-stone-400 mb-3">
          {$ocrMode === 'smart' ? '智能模式：高精度版优先 → 标准版 → 本地识别，额度耗尽自动降级' :
           $ocrMode === 'cloud' ? '强制云端模式：始终使用云端 OCR（高精度版优先）' :
           '本地识别失败时自动使用云端 OCR（高精度版优先）'}
        </p>
        <!-- 双版本进度条 -->
        <div class="space-y-2.5 mb-3">
          <!-- 高精度版 -->
          <div>
            <div class="flex items-center justify-between text-xs mb-0.5">
              <span class="text-stone-400">高精度版</span>
              <span class={cloudQuota.accurate.quotaExhausted ? 'text-red-500 font-medium' : cloudAccurateRemaining <= 100 ? 'text-amber-600 font-medium' : 'text-stone-400'}>
                {cloudQuota.accurate.quotaExhausted ? '已耗尽' : `${cloudQuota.accurate.count} / 1000 次${cloudAccurateRemaining <= 100 ? ' ⚠️' : ''}`}
              </span>
            </div>
            <div class="w-full h-1 bg-stone-100 rounded-full overflow-hidden">
              <div class="h-full rounded-full {cloudQuota.accurate.quotaExhausted ? 'bg-red-400' : cloudAccurateRemaining <= 100 ? 'bg-amber-400' : 'bg-clay-500'}"
                   style="width:{cloudQuota.accurate.quotaExhausted ? 100 : Math.min(100, cloudQuota.accurate.count / 1000 * 100)}%"></div>
            </div>
          </div>
          <!-- 标准版 -->
          <div>
            <div class="flex items-center justify-between text-xs mb-0.5">
              <span class="text-stone-400">标准版</span>
              <span class={cloudQuota.general.quotaExhausted ? 'text-red-500 font-medium' : cloudGeneralRemaining <= 100 ? 'text-amber-600 font-medium' : 'text-stone-400'}>
                {cloudQuota.general.quotaExhausted ? '已耗尽' : `${cloudQuota.general.count} / 1000 次${cloudGeneralRemaining <= 100 ? ' ⚠️' : ''}`}
              </span>
            </div>
            <div class="w-full h-1 bg-stone-100 rounded-full overflow-hidden">
              <div class="h-full rounded-full {cloudQuota.general.quotaExhausted ? 'bg-red-400' : cloudGeneralRemaining <= 100 ? 'bg-amber-400' : 'bg-clay-500'}"
                   style="width:{cloudQuota.general.quotaExhausted ? 100 : Math.min(100, cloudQuota.general.count / 1000 * 100)}%"></div>
            </div>
          </div>
        </div>
        <a href="/settings#ocr" class="text-sm text-clay-600 font-medium hover:text-clay-700">配置 API Key →</a>
      </div>
      {:else}
      <div class="bg-white rounded-2xl shadow-card p-4">
        <div class="flex items-center gap-2 mb-2">
          <span class="text-sm font-medium text-ink">云端 OCR</span>
          <span class="text-xs text-stone-400">未配置</span>
        </div>
        <p class="text-xs text-stone-400 mb-3">配置后可在本地识别失败时自动使用云端 OCR</p>
        <a href="/settings#ocr" class="text-sm text-clay-600 font-medium hover:text-clay-700">配置 API Key →</a>
      </div>
      {/if}

      <!-- 错误提示 -->
      {#if ocrError}
        <div class="bg-red-50 text-red-600 text-sm px-4 py-3 rounded-xl">{ocrError}</div>
      {/if}

      <div class="bg-white rounded-2xl shadow-card p-4 space-y-4">
        <div>
          <label for="ocr-amount" class="block text-sm font-medium text-ink mb-1.5">金额（元）</label>
          <input id="ocr-amount" type="number" step="0.01" bind:value={ocrAmount} placeholder="0.00"
            class="input-field text-xl font-mono font-semibold" />
        </div>

        <div>
          <label for="ocr-datetime" class="block text-sm font-medium text-ink mb-1.5">时间</label>
          <input id="ocr-datetime" type="datetime-local" bind:value={ocrTime} class="input-field" />
        </div>

        <div>
          <span class="block text-sm font-medium text-ink mb-2">分类</span>
          {#if categories.length === 0}
            <p class="text-xs text-stone-400 py-2">加载中...</p>
          {:else}
          <div class="grid grid-cols-5 gap-2">
            {#each categories as cat}
              <button type="button" onclick={() => selectedCategory = cat.id}
                aria-pressed={selectedCategory === cat.id}
                class="flex flex-col items-center py-2 px-1 rounded-xl border transition-all duration-150
                  {selectedCategory === cat.id ? 'cat-pill-active' : 'cat-pill-idle'}">
                <span class="text-xl leading-none">{cat.icon}</span>
                <span class="text-[10px] mt-1 font-medium truncate max-w-full">{cat.name}</span>
              </button>
            {/each}
          </div>
          {/if}
        </div>

        <div>
          <label for="ocr-merchant" class="block text-sm font-medium text-ink mb-1.5">商户（选填）</label>
          <input id="ocr-merchant" type="text" bind:value={ocrMerchant} placeholder="如：星巴克" class="input-field" />
        </div>

        <div>
          <label for="ocr-payment-account" class="block text-sm font-medium text-ink mb-1.5">支付账户（选填）</label>
          <input id="ocr-payment-account" type="text" bind:value={ocrPaymentAccount}
            list="ocr-payment-account-options" placeholder="识别带入，如：招行卡·尾号1234" class="input-field" />
        </div>

        <div>
          <label for="ocr-remark" class="block text-sm font-medium text-ink mb-1.5">备注（选填）</label>
          <input id="ocr-remark" type="text" bind:value={remark} placeholder="添加备注" class="input-field" />
        </div>

        <label class="flex items-center gap-3 cursor-pointer py-1">
          <input type="checkbox" bind:checked={isRefund} class="w-5 h-5 rounded border-stone-300 text-clay-600 focus:ring-clay-500" />
          <span class="text-sm text-ink font-medium">这是一笔退款</span>
        </label>

        {#if errorMsg}
          <div class="bg-red-50 text-red-600 text-sm px-4 py-2.5 rounded-xl">{errorMsg}</div>
        {/if}

        <div class="flex gap-3">
          <button onclick={resetForm}
            class="flex-1 border-2 border-stone-200 text-stone-600 py-3 rounded-full font-medium hover:bg-stone-50 transition">
            重置
          </button>
          <button onclick={handleSubmit} disabled={loading}
            class="flex-1 btn-primary">
            {loading ? '保存中...' : '确认记账'}
          </button>
        </div>
      </div>
    {/if}
  </main>
</div>
