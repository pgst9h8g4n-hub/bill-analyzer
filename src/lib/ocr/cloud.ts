/**
 * 云端 OCR 客户端
 * 支持百度 OCR 和腾讯云 OCR
 * API Key 存储在 IndexedDB 中，不暴露给第三方
 */

export type OCRProvider = 'baidu' | 'tencent';
export type OCRMode = 'local' | 'cloud' | 'auto' | 'smart';
export type BaiduOCRVersion = 'accurate_basic' | 'general_basic';

export interface OCRConfig {
  provider: OCRProvider;
  apiKey: string;
  secretKey: string; // 仅腾讯云需要
}

export interface OCRResult {
  text: string;
  confidence: number;
  provider: OCRProvider;
}

// 本地存储的配额信息（按自然月）
interface QuotaInfo {
  period: string;  // YYYY-MM
  count: number;
  lastError?: string;
  quotaExhausted?: boolean;
}

// 双版本额度容器（高精度版 + 标准版，各自独立 1000 次/月）
export interface DualQuota {
  period: string;
  accurate: QuotaInfo;
  general: QuotaInfo;
}

// 智能模式配置（保留兼容旧代码）
export interface SmartModeConfig {
  cloudFirst: boolean;
  cloudFailLocal: boolean;
  localFailCloud: boolean;
  maxCloudAttempts: number;
  quotaKey: string;
}

export const DEFAULT_SMART_CONFIG: SmartModeConfig = {
  cloudFirst: true,
  cloudFailLocal: true,
  localFailCloud: false,
  maxCloudAttempts: 10,
  quotaKey: 'xiaoliuji_cloud_quota',
};

// 获取当前自然月
function currentPeriod(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

// 从 IndexedDB 获取 OCR 配置
export async function getOCRConfig(): Promise<OCRConfig | null> {
  const { db } = await import('$lib/db');
  const stored = await db.settings.get('ocr_config');
  if (stored?.value) {
    try {
      return JSON.parse(stored.value) as OCRConfig;
    } catch {
      return null;
    }
  }
  return null;
}

// 保存 OCR 配置到 IndexedDB，并异步推送到云端随账号同步（失败不阻塞本地保存）
export async function saveOCRConfig(config: OCRConfig): Promise<void> {
  const { db } = await import('$lib/db');
  const updatedAt = new Date().toISOString();
  await db.settings.put({ key: 'ocr_config', value: JSON.stringify(config) });
  await db.settings.put({ key: 'ocr_config_updated_at', value: updatedAt });
  void pushOCRConfigToCloud(config, updatedAt).catch(() => { /* 云端推送失败静默，下次对账补推 */ });
}

// ─── OCR 配置随账号同步 ──────────────────────────────────────────
// 登录态存 localStorage（见 src/lib/stores/sync.ts 的 LS_KEY）；未登录则全程 no-op。
const SYNC_LS_KEY = 'xiaoliuji_sync';
const DEFAULT_SYNC_BASE_URL = 'https://sync.chdev.dpdns.org';

function syncAuth(): { baseUrl: string; token: string } | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SYNC_LS_KEY);
    if (!raw) return null;
    const st = JSON.parse(raw) as { baseUrl?: string; token?: string; loggedIn?: boolean };
    if (!st.loggedIn || !st.token) return null;
    return { baseUrl: (st.baseUrl || DEFAULT_SYNC_BASE_URL).replace(/\/+$/, ''), token: st.token };
  } catch { return null; }
}

async function pushOCRConfigToCloud(config: OCRConfig, updatedAt: string): Promise<void> {
  const auth = syncAuth();
  if (!auth) return;
  await fetch(`${auth.baseUrl}/ocr-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}`, 'x-token': auth.token },
    body: JSON.stringify({ config, updated_at: updatedAt })
  });
}

// 与云端对账：云端新（或本地无配置）→ 写本地；本地新（或云端无配置）→ 推云端。
// 写本地直接走 settings.put，不经 saveOCRConfig，避免循环推送。失败静默。
export async function syncOCRConfigWithCloud(): Promise<void> {
  const auth = syncAuth();
  if (!auth) return;
  try {
    const resp = await fetch(`${auth.baseUrl}/ocr-config`, {
      headers: { Authorization: `Bearer ${auth.token}`, 'x-token': auth.token }
    });
    if (!resp.ok) return;
    const data = await resp.json() as { config: OCRConfig | null; updated_at?: string };
    const { db } = await import('$lib/db');
    const local = await getOCRConfig();
    const localUpdatedAt = (await db.settings.get('ocr_config_updated_at'))?.value ?? '';
    const cloudUpdatedAt = data.updated_at ?? '';
    if (data.config && (!local || cloudUpdatedAt > localUpdatedAt)) {
      await db.settings.put({ key: 'ocr_config', value: JSON.stringify(data.config) });
      await db.settings.put({ key: 'ocr_config_updated_at', value: cloudUpdatedAt });
    } else if (local && (!data.config || localUpdatedAt > cloudUpdatedAt)) {
      const ts = localUpdatedAt || new Date().toISOString();
      if (!localUpdatedAt) await db.settings.put({ key: 'ocr_config_updated_at', value: ts });
      await pushOCRConfigToCloud(local, ts);
    }
  } catch { /* 离线/未部署新版 Worker 时静默 */ }
}

// ─── OCR 用量账号级计数（双手机合计）──────────────────────────────
// 本地计数只作兜底：每次调用异步 POST 云端自增；设置页显示前 GET 云端与本地取 max 合并，
// 本地>云端（历史计数/云端漏记）时带 base 乐观锁补报差额，防两台手机重复补报。
export interface OcrUsageCounts { accurate: number; general: number }
export interface OcrUsageBackfill { delta: number; base: number }

// 纯合并逻辑（可测）：merged=max(本地,云端)；本地>云端时给出补报差额与乐观锁 base=云端值
export function mergeOcrUsage(
  local: OcrUsageCounts,
  cloud: OcrUsageCounts
): { merged: OcrUsageCounts; backfill: { accurate: OcrUsageBackfill | null; general: OcrUsageBackfill | null } } {
  const one = (l: number, c: number) => ({
    merged: Math.max(l, c),
    backfill: l > c ? { delta: l - c, base: c } : null
  });
  const a = one(local.accurate, cloud.accurate);
  const g = one(local.general, cloud.general);
  return {
    merged: { accurate: a.merged, general: g.merged },
    backfill: { accurate: a.backfill, general: g.backfill }
  };
}

async function postOcrUsage(
  auth: { baseUrl: string; token: string },
  version: 'accurate' | 'general',
  period: string,
  delta: number,
  base?: number
): Promise<Response> {
  return fetch(`${auth.baseUrl}/ocr-usage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}`, 'x-token': auth.token },
    body: JSON.stringify(base === undefined ? { version, period, delta } : { version, period, delta, base })
  });
}

async function fetchCloudOcrUsage(
  auth: { baseUrl: string; token: string },
  period: string
): Promise<OcrUsageCounts | null> {
  const resp = await fetch(`${auth.baseUrl}/ocr-usage?period=${encodeURIComponent(period)}`, {
    headers: { Authorization: `Bearer ${auth.token}`, 'x-token': auth.token }
  });
  if (!resp.ok) return null;
  const data = await resp.json() as { accurate?: unknown; general?: unknown };
  return {
    accurate: typeof data.accurate === 'number' ? data.accurate : 0,
    general: typeof data.general === 'number' ? data.general : 0
  };
}

// 与云端用量对账并返回合并后的双版本额度（设置页显示用）。
// 未登录/请求失败 → 返回本地计数；合并结果写回本地，防云端漏记时显示回退。
export async function syncOcrUsageWithCloud(): Promise<DualQuota> {
  const dual = await getTodayCloudQuota();
  const auth = syncAuth();
  if (!auth) return dual;
  try {
    const cloud = await fetchCloudOcrUsage(auth, dual.period);
    if (!cloud) return dual;
    const local: OcrUsageCounts = { accurate: dual.accurate.count, general: dual.general.count };
    let { merged, backfill } = mergeOcrUsage(local, cloud);
    let conflict = false;
    for (const version of ['accurate', 'general'] as const) {
      const bf = backfill[version];
      if (!bf) continue;
      const resp = await postOcrUsage(auth, version, dual.period, bf.delta, bf.base);
      if (resp.status === 409) conflict = true; // 另一台已补报/自增，下面重新拉取合并
    }
    if (conflict) {
      const fresh = await fetchCloudOcrUsage(auth, dual.period);
      if (fresh) merged = mergeOcrUsage(local, fresh).merged;
    }
    dual.accurate.count = merged.accurate;
    dual.general.count = merged.general;
    await putDualQuota(dual);
    return dual;
  } catch {
    return dual; // 离线/未部署新版 Worker 时静默用本地
  }
}

// 获取智能模式配置
export async function getSmartModeConfig(): Promise<SmartModeConfig> {
  const { db } = await import('$lib/db');
  const stored = await db.settings.get('ocr_smart_config');
  if (stored?.value) {
    try {
      return JSON.parse(stored.value) as SmartModeConfig;
    } catch {
      return DEFAULT_SMART_CONFIG;
    }
  }
  return DEFAULT_SMART_CONFIG;
}

// 保存智能模式配置
export async function saveSmartModeConfig(config: SmartModeConfig): Promise<void> {
  const { db } = await import('$lib/db');
  await db.settings.put({
    key: 'ocr_smart_config',
    value: JSON.stringify(config)
  });
}

// 获取本自然月的双版本云端调用次数
export async function getTodayCloudQuota(): Promise<DualQuota> {
  const { db } = await import('$lib/db');
  const period = currentPeriod();
  const empty: DualQuota = {
    period,
    accurate: { period, count: 0, quotaExhausted: false },
    general:  { period, count: 0, quotaExhausted: false },
  };
  const stored = await db.settings.get('ocr_cloud_quota');
  if (!stored?.value) return empty;
  try {
    const raw = JSON.parse(stored.value);
    // 新双版本格式：有 accurate + general 键
    if (raw.accurate && raw.general) {
      if (raw.period === period) return raw as DualQuota;
      // 月份切换，重置计数
      const fresh: DualQuota = {
        period,
        accurate: { period, count: 0, quotaExhausted: false },
        general:  { period, count: 0, quotaExhausted: false },
      };
      await db.settings.put({ key: 'ocr_cloud_quota', value: JSON.stringify(fresh) });
      return fresh;
    }
    // 旧单版本格式（QuotaInfo）→ 迁移：归入 accurate（标准版计数归 general）
    const oldInfo: QuotaInfo = {
      period: raw.period ?? period,
      count: raw.count ?? 0,
      lastError: raw.lastError,
      quotaExhausted: raw.quotaExhausted ?? false,
    };
    const migrated: DualQuota = {
      period,
      accurate: { ...oldInfo, period },
      general:  { period, count: 0, quotaExhausted: false },
    };
    await db.settings.put({ key: 'ocr_cloud_quota', value: JSON.stringify(migrated) });
    return migrated;
  } catch {
    return empty;
  }
}

// 保存双版本额度
async function putDualQuota(d: DualQuota): Promise<void> {
  const { db } = await import('$lib/db');
  await db.settings.put({ key: 'ocr_cloud_quota', value: JSON.stringify(d) });
}

// 增加指定版本的本月云端调用计数（本地兜底 + 异步上报账号级云端计数，失败静默）
export async function incrementCloudQuota(version: BaiduOCRVersion, error?: string): Promise<void> {
  const dual = await getTodayCloudQuota();
  const key = version === 'accurate_basic' ? 'accurate' : 'general';
  dual[key].count++;
  if (error) dual[key].lastError = error;
  const quotaCodes = ['17', '18', '19', '23'];
  if (error && quotaCodes.some(c => error.includes(c))) {
    dual[key].quotaExhausted = true;
  }
  await putDualQuota(dual);
  const auth = syncAuth();
  if (auth) {
    void postOcrUsage(auth, key, dual.period, 1).catch(() => { /* 云端漏记由设置页对账补报 */ });
  }
}

// 标记指定版本本月额度已耗尽
export async function markQuotaExhausted(version: BaiduOCRVersion): Promise<void> {
  const dual = await getTodayCloudQuota();
  dual[version === 'accurate_basic' ? 'accurate' : 'general'].quotaExhausted = true;
  await putDualQuota(dual);
}

// 指定版本本月额度是否已耗尽
export async function isCloudQuotaExhausted(version: BaiduOCRVersion): Promise<boolean> {
  const dual = await getTodayCloudQuota();
  return !!dual[version === 'accurate_basic' ? 'accurate' : 'general'].quotaExhausted;
}

// 指定版本本月额度是否即将耗尽（≥80% 或已标记耗尽）
export async function isCloudQuotaNearlyExhausted(version: BaiduOCRVersion, maxMonthly: number = 1000): Promise<boolean> {
  const dual = await getTodayCloudQuota();
  const q = dual[version === 'accurate_basic' ? 'accurate' : 'general'];
  if (q.quotaExhausted) return true;
  return q.count >= maxMonthly * 0.8;
}

// 获取云端错误状态（用于判断是否触发降级）
export async function getCloudErrorStatus(): Promise<{ failed: boolean; lastError?: string }> {
  const { db } = await import('$lib/db');
  const stored = await db.settings.get('ocr_cloud_error');
  if (stored?.value) {
    try {
      return JSON.parse(stored.value) as { failed: boolean; lastError?: string };
    } catch {}
  }
  return { failed: false };
}

// 保存云端错误状态
export async function saveCloudError(error: string): Promise<void> {
  const { db } = await import('$lib/db');
  await db.settings.put({
    key: 'ocr_cloud_error',
    value: JSON.stringify({ failed: true, lastError: error, timestamp: Date.now() })
  });
}

// 清除云端错误状态
export async function clearCloudError(): Promise<void> {
  const { db } = await import('$lib/db');
  await db.settings.delete('ocr_cloud_error');
}

// 统一调用入口：始终走 /api/ocr 服务端代理（Cloudflare Pages Functions，functions/api/ocr.ts），
// 避免浏览器直接跨域请求 aip.baidubce.com 被 CORS 拦截。
// 单版本调用（保留兼容），version 可选，默认 accurate_basic
export async function callCloudOCR(
  imageBase64: string,
  config: OCRConfig,
  version: BaiduOCRVersion = 'accurate_basic'
): Promise<OCRResult> {
  const resp = await fetch('https://ocr.chdev.dpdns.org/api/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: config.provider,
      apiKey: config.apiKey,
      secretKey: config.secretKey,
      imageBase64,
      version,
    })
  });

  const data = await resp.json();
  if (data.error) {
    throw new Error(data.details || data.error);
  }
  return {
    text: data.text,
    confidence: data.confidence ?? 0,
    provider: config.provider
  };
}

// 级联调用：先试高精度版，额度耗尽或失败自动降级到标准版，
// 标准版也失败则返回 null（调用方使用本地 Tesseract 结果）
export async function runCloudOCRCascade(
  imageBase64: string,
  config: OCRConfig
): Promise<string | null> {
  const CLOUD_TIMEOUT_MS = 15_000; // 单次云端请求 15s 超时，避免百度 API 卡住导致批量识别永远 pending
  for (const version of ['accurate_basic', 'general_basic'] as const) {
    const q = await getTodayCloudQuota();
    const qInfo = version === 'accurate_basic' ? q.accurate : q.general;
    if (qInfo.quotaExhausted) continue;  // 本地已知耗尽，跳过该版本

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);
      const resp = await fetch('https://ocr.chdev.dpdns.org/api/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: config.provider,
          apiKey: config.apiKey,
          secretKey: config.secretKey,
          imageBase64,
          version,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const data = await resp.json();
      if (data.error) {
        if (data.quotaExhausted) await markQuotaExhausted(version);
        continue;  // 降级到下一版本
      }
      await incrementCloudQuota(version);
      return data.text as string;
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        console.warn('[CLOUD] OCR 超时（15s），降级下一版本');
      }
      continue;  // 网络错误/超时，降级到下一版本
    }
  }
  return null;  // 两级均失败 → 调用方使用本地结果
}

// 检查是否有云端配置
export async function hasCloudConfig(): Promise<boolean> {
  const config = await getOCRConfig();
  return config !== null && config.apiKey.length > 0;
}
