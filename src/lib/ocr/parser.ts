// OCR 文本结构化解析模块：从账单/小票文字中精准提取金额、商户、分类与时间。
// 核心抗干扰策略：
// 1) 提取金额前先剔除日期、时间、长订单号/手机号、银行卡尾号、百分比与噪声行，彻底防止金额与日期/其他数字混淆；
// 2) 负号金额必须带两位小数或货币符号（如 -38.50 / -¥38），杜绝日期片段 "-12" / "-31" 误入最高优先级；
// 3) 归类按 显式交易类别 → 商户名优先 → 去噪正文关键词 的顺序匹配。

import {
  CATEGORY_ALIASES,
  MERCHANT_CATEGORY,
  matchKeywordCategory,
  normalizeCategoryName
} from '$lib/parse/category-keywords';

export interface ClassifiedAmounts {
  paid: number[];
  list: number[];
  discount: number[];
  bare: number[];
  fulltextBig: number[];
  negPaid: number[];
}

export interface ParsedReceipt {
  amount: string;
  merchant: string;
  categoryName: string;
  time: string | null;
}

const NOISE_LINE_PREFIX =
  /^(交易单号|商户单号|商户订单号|订单单号|订单编号|订单号|流水号|卡号|银行卡号|付款时间|支付时间|交易时间|创建时间|下单时间|完成时间|入账时间|乘车时间|手机号|联系电话|客服电话|商家电话|当前余额|可用余额|账户余额|剩余余额|积分|可用积分|成长值|会员卡号)/;

// 清洗掉非金额类数字，防止日期(2026-12-31 / 2026.12.31)、时间(10:55)、订单号、尾号、百分比混入金额候选
export function stripNonAmountNoise(text: string): string {
  const lines = (text || '').split(/\r?\n/);
  const cleanedLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (NOISE_LINE_PREFIX.test(trimmed)) continue;

    let line = trimmed;
    // 1. 完整日期：2026-12-31 / 2026.12.31 / 2026/12/31 / 2026年12月31日
    line = line.replace(/\b20\d{2}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*日?\b/g, ' ');
    // 2. 月日格式：12月31日 / 12-31 10:55
    line = line.replace(/\b\d{1,2}\s*月\s*\d{1,2}\s*日\b/g, ' ');
    line = line.replace(/\b(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?=\s+\d{1,2}:\d{2})/g, ' ');
    // 3. 时间：10:55:23 / 10:55
    line = line.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ');
    // 4. 银行卡尾号/手机号/长订单号/流水号（连续 >= 8 位数字）
    line = line.replace(/(?:尾号|卡号|单号|编号|手机|电话)\s*[：:(（]?\s*\d{3,}/g, ' ');
    line = line.replace(/\b\d{8,}\b/g, ' ');
    // 5. 满减门槛（如 "满100减20" 中的 100 不应被当成实付金额，保留后面的减额给优惠逻辑处理前先标记）
    line = line.replace(/满\s*\d+(?:\.\d{1,2})?\s*元?\s*减/g, '立减');
    // 6. 百分比/电量/数量/倍数/版本号（如 98%、x2、2件、v1.2）
    line = line.replace(/\b\d+(?:\.\d+)?\s*%/g, ' ');
    line = line.replace(/[x×\*]\s*\d+\b/gi, ' ');
    line = line.replace(/\b\d+\s*(?:件|份|个|杯|瓶|张|人|天|次|小时|分钟|公里|km|ml|g|kg)\b/gi, ' ');
    line = line.replace(/\bv\d+\.\d+(?:\.\d+)?\b/gi, ' ');

    cleanedLines.push(line);
  }

  return cleanedLines.join('\n');
}

export function parseAmountFromOCR(text: string): number | null {
  if (!text) return null;
  const scrubbed = stripNonAmountNoise(text);
  const clean = scrubbed.replace(/[^\d¥￥,.\-−]/g, '');
  // Pattern 1: 带小数的标准金额 — 如 "-7.90", "¥2,390.54", "149.34"
  const m = clean.match(/([+\-−])?\s*[¥￥]?\s*(\d[\d,]*\.\d{2})/);
  if (m) {
    const val = parseFloat(m[2].replace(/,/g, ''));
    if (!isNaN(val) && val >= 0.01 && val <= 999999) return Math.abs(val);
  }
  // Pattern 2: 千分位数字无小数点 — 如 "2,390" → 2390
  const m3 = clean.match(/(\d{1,3}(?:,\d{3})+)/);
  if (m3) {
    const val = parseFloat(m3[1].replace(/,/g, ''));
    if (!isNaN(val) && val >= 1 && val <= 999999) return val;
  }
  // Pattern 3: 带货币符号的整数
  const m2 = clean.match(/[¥￥]\s*(\d{1,6})\b/);
  if (m2) {
    const val = parseFloat(m2[1]);
    if (!isNaN(val) && val >= 1 && val <= 999999) return val;
  }
  return null;
}

function mergeCrossLineLabels(text: string, out: { list: number[]; discount: number[] }) {
  const valid = (v: number) => !isNaN(v) && v >= 0.01 && v <= 999999;
  const amtNear = (label: RegExp, pool: number[]) => {
    for (const m of text.matchAll(label)) {
      const after = text.slice(m.index! + m[0].length, m.index! + m[0].length + 60);
      const am = after.match(/[¥￥]\s*([\d,]+(?:\.\d{1,2})?)/);
      if (am) {
        const v = parseFloat(am[1].replace(/,/g, ''));
        if (valid(v)) pool.push(v);
      }
    }
  };
  amtNear(/原价|零售价|门市价|建议价|市场价/g, out.list);
  amtNear(/优惠|立减|减金|已享|已减|红包/g, out.discount);
}

export function collectClassifiedAmounts(rawText: string): ClassifiedAmounts {
  const text = stripNonAmountNoise(rawText);
  const out: ClassifiedAmounts = {
    paid: [],
    list: [],
    discount: [],
    bare: [],
    fulltextBig: [],
    negPaid: []
  };
  const valid = (v: number) => !isNaN(v) && v >= 0.01 && v <= 999999;
  const push = (arr: number[], m: RegExpExecArray | RegExpMatchArray, group: number) => {
    const v = parseFloat(m[group].replace(/,/g, ''));
    if (valid(v)) arr.push(v);
  };

  for (const line of text.split(/\n/)) {
    // 1. 明确实付/应付/合计类标签
    for (const m of line.matchAll(
      /(实付款|实付金额|实付|应付金额|应付|支付金额|付款金额|应扣|实收|实缴金额|实缴|实退|订单金额|交易金额|应还|应缴|合计金额|合计|总计)\s*[：:]?\s*[¥￥\-−]?\s*([\d,]+(?:\.\d{1,2})?)(?!\d)/g
    )) {
      push(out.paid, m, 2);
    }
    // 2. 划线原价 / 参考价
    for (const m of line.matchAll(
      /(原价|零售价|门市价|建议价|市场价|商品总价)\s*[：:]?\s*[¥￥\-−]?\s*([\d,]+(?:\.\d{1,2})?)(?!\d)/g
    )) {
      push(out.list, m, 2);
    }
    // 3. 优惠 / 立减 / 红包
    for (const m of line.matchAll(
      /(优惠金额|优惠|立减金|立减|减金|已享|共省|已省|已减|红包抵扣|红包)\s*[：:]?\s*[-−]?\s*[¥￥]?\s*([\d,]+(?:\.\d{1,2})?)(?!\d)/g
    )) {
      push(out.discount, m, 2);
    }
  }

  // 带 ¥/￥ 符号的金额
  for (const m of text.matchAll(/(?<![¥￥\d.,])([¥￥]\s*[\d,]+(?:\.\d{1,2})?)(?!\d)/g)) {
    const v = parseFloat(m[1].replace(/[¥￥\s,]/g, ''));
    if (valid(v)) {
      out.bare.push(v);
      out.fulltextBig.push(v);
    }
  }

  // 负号金额（如 -149.34、−7.90、-¥38）：必须带两位小数或货币符号，绝不抓日期里的 "-12" / "-31"
  for (const m of text.matchAll(
    /(?:^|\s)[−\-]\s*(?:[¥￥]\s*(\d{1,6}(?:,\d{3})*(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{3})*\.\d{2}))(?!\d)/g
  )) {
    const rawNum = m[1] || m[2];
    if (!rawNum) continue;
    const v = Math.abs(parseFloat(rawNum.replace(/,/g, '')));
    if (valid(v)) out.negPaid.push(v);
  }

  // 独立的两位小数或千分位金额（已先剔除日期/时间/单号）
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,6}\.\d{2})(?!\d)/g)) {
    const before = text.substring(Math.max(0, m.index! - 6), m.index!).trim();
    if (/[:：]$/.test(before)) continue;
    const v = parseFloat(m[1].replace(/,/g, ''));
    if (valid(v)) out.bare.push(v);
  }

  // 明确带 "元" 后缀的金额（如 "56元"、"38.5元"）
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,6}(?:\.\d{1,2})?)\s*元(?!\d)/g)) {
    const v = parseFloat(m[1]);
    if (valid(v) && !out.bare.includes(v)) out.bare.push(v);
  }

  mergeCrossLineLabels(text, out);

  // 去重并把优惠额从 negPaid 中排除（防止 "立减 -5.00" 混入 negPaid）
  const discountSet = new Set(out.discount);
  out.paid = [...new Set(out.paid)];
  out.list = [...new Set(out.list)];
  out.discount = [...new Set(out.discount)];
  out.bare = [...new Set(out.bare)];
  out.fulltextBig = [...new Set(out.fulltextBig)];
  out.negPaid = [...new Set(out.negPaid)].filter((v) => !discountSet.has(v));
  return out;
}

export function pickPaidAmount(
  classified: ClassifiedAmounts,
  biggestCrop: number | null = null,
  cleanTextMax: number = 0
): number | null {
  // 1. 最高优先：明确带负号的两位小数支出金额（如微信/支付宝详情页顶部的 -149.34）
  if (classified.negPaid.length > 0) {
    return Math.max(...classified.negPaid);
  }

  // 2. 明确"实付/应付/合计"标签（优先于裁剪估算）
  if (classified.paid.length > 0) {
    if (classified.discount.length > 0 || classified.list.length > 0) {
      return Math.min(...classified.paid);
    }
    return Math.max(...classified.paid);
  }

  // 3. 本地大图字体裁剪守卫
  if (biggestCrop !== null) {
    const isReasonable = cleanTextMax === 0 || biggestCrop <= cleanTextMax * 10 || biggestCrop <= 999;
    if (isReasonable) return biggestCrop;
  }

  // 4. 全页 ¥ 大字实付
  if (classified.fulltextBig.length > 0) {
    if (classified.list.length > 0 && classified.discount.length > 0) {
      const calc = Number((Math.max(...classified.list) - Math.max(...classified.discount)).toFixed(2));
      if (calc > 0.01) return calc;
    }
    return Math.max(...classified.fulltextBig);
  }

  // 5. 原价 − 优惠
  if (classified.list.length > 0 && classified.discount.length > 0) {
    const result = Number((Math.max(...classified.list) - Math.max(...classified.discount)).toFixed(2));
    if (result > 0.01) return result;
    return Math.max(...classified.discount);
  }

  // 6. 原价单独出现
  if (classified.list.length > 0) return Math.max(...classified.list);

  // 7. 兜底裸金额（剔除已知优惠额）
  const discountSet = new Set(classified.discount);
  const pool = classified.bare.filter((v) => !discountSet.has(v)).sort((a, b) => b - a);
  if (pool.length === 0) return null;
  return pool[0];
}

export function parseAmount(text: string): string {
  const classified = collectClassifiedAmounts(text);
  const picked = pickPaidAmount(classified);
  return picked !== null ? String(picked) : '';
}

export function detectMerchant(text: string): string {
  if (!text) return '';

  // Pattern 1: 商户全称 / 收款方 / 商家名称
  const m1 = text.match(/(?:商户全称|收款方|商家名称|收款商户)\s*[：:\s]*([一-龥A-Za-z0-9（）()·\-]{2,24})/);
  if (m1 && m1[1]) return m1[1].trim();

  // Pattern 2: 政府/财政/交警票据
  const m2 = text.match(/四川.*?(财政厅|税务局|交警)/);
  if (m2 && m2[1]) return '四川省' + m2[1];

  // Pattern 3: 保险公司
  const m3 = text.match(/[一-龥]+财产保险|[一-龥]+保险股份/);
  if (m3) return m3[0].trim();

  const allLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const isPageHeader =
    /^(账单|账单详情|交易记录|付款记录|支出明细|收入明细|订单详情|支付详情|支付宝账单|微信支付账单|云闪付账单|支付成功|付款成功)$/;

  // 微信/支付宝详情页特征：顶部跳过状态/标题行与纯数字/金额行，紧邻金额上方的短中文名常为商户名
  const amountLineIdx = allLines.findIndex((l) => /^[−\-+]?\s*[¥￥]?\s*\d[\d,]*\.\d{2}$/.test(l));
  if (amountLineIdx > 0) {
    for (let i = amountLineIdx - 1; i >= Math.max(0, amountLineIdx - 2); i--) {
      const cand = allLines[i];
      if (
        cand.length >= 2 &&
        cand.length <= 24 &&
        !isPageHeader.test(cand) &&
        !/^(全部账单|微信支付|支付宝|云闪付|支出|收入|已支付|支付方式)$/.test(cand) &&
        !/^\d+$/.test(cand) &&
        /[一-龥A-Za-z]{2,}/.test(cand)
      ) {
        return cand;
      }
    }
  }

  const searchText = allLines.filter((l) => !isPageHeader.test(l)).join('\n');

  // 常见品牌/机构名直配
  const appPatterns = [
    /抖音生活服务|美团外卖|饿了么|盒马鲜生|山姆会员商店|瑞幸咖啡|霸王茶姬|蜜雪冰城|麦当劳|肯德基|星巴克|海底捞/,
    /高德打车|滴滴出行|哈啰出行|特来电|星星充电|中铁网络/,
    /平安财产|平安保险|中国人保|太平洋保险/,
    /[一-龥]{3,20}(?:公司|中心|局|站|支行|分行|商店|门店|超市|餐厅|药房|医院|旗舰店)/
  ];
  for (const p of appPatterns) {
    const m = searchText.match(p);
    if (m && m[0].length >= 2) return m[0].trim();
  }

  // 兜底：匹配最长的已知品牌关键词（长度 >= 2）
  let bestKeyword = '';
  for (const [keyword] of MERCHANT_CATEGORY) {
    if (keyword.length >= 2 && searchText.includes(keyword) && keyword.length > bestKeyword.length) {
      bestKeyword = keyword;
    }
  }
  return bestKeyword;
}

export function extractExplicitCategory(text: string): string {
  const m = text.match(/(?:交易类别|交易分类|消费类别|消费分类|商品类别|账单分类|类别|分类)\s*[:：]?\s*([一-龥]{2,6})/);
  if (m) {
    const raw = m[1];
    if (/^(交易|消费|商品|类别|分类|账单|记录|详情|金额|时间|商户|订单|请选择|未分类)$/.test(raw)) {
      return '';
    }
    return raw;
  }
  return '';
}

export function detectCategoryName(text: string, merchant?: string): string {
  // 1. 显式交易类别字段（最可靠）
  const explicit = extractExplicitCategory(text);
  if (explicit) {
    const normalized = normalizeCategoryName(explicit);
    if (normalized) return normalized;
  }
  // 2. 商户名优先 + 去噪正文关键词匹配
  const matched = matchKeywordCategory(text, merchant);
  if (matched) return matched;
  // 3. 退回显式标签原值（若用户自定义了同名分类）
  if (explicit && CATEGORY_ALIASES[explicit]) return CATEGORY_ALIASES[explicit];
  return explicit || '';
}

export function parseTime(text: string, now: Date = new Date()): string | null {
  const curYear = String(now.getFullYear());
  const curMonth = String(now.getMonth() + 1).padStart(2, '0');
  const curDay = String(now.getDate()).padStart(2, '0');

  // 优先从带时间标签的行里提取，避免抓到手机状态栏顶部时间（如 "10:55"）
  const lines = (text || '').split(/\r?\n/);
  const labeledLine = lines.find((l) => /(支付时间|交易时间|付款时间|创建时间|下单时间|乘车时间)/.test(l));
  const timeSource = labeledLine || text;

  const mTime = timeSource.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/) || text.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
  let timePart = '';
  if (mTime) {
    const h = parseInt(mTime[1], 10);
    const mn = parseInt(mTime[2], 10);
    if (h <= 23 && mn <= 59) {
      timePart = `${String(h).padStart(2, '0')}:${String(mn).padStart(2, '0')}`;
    }
  }

  let year = curYear;
  let month = curMonth;
  let day = curDay;
  const mDate =
    timeSource.match(/(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?/) ||
    text.match(/(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?/);
  if (mDate) {
    year = mDate[1];
    month = String(parseInt(mDate[2], 10)).padStart(2, '0');
    day = String(parseInt(mDate[3], 10)).padStart(2, '0');
  } else {
    const mMd = timeSource.match(/\b(\d{1,2})月(\d{1,2})日/);
    if (mMd) {
      month = String(parseInt(mMd[1], 10)).padStart(2, '0');
      day = String(parseInt(mMd[2], 10)).padStart(2, '0');
    }
  }

  if (!timePart) {
    // 即使没读到时分，读到了明确日期也回填 12:00 兜底
    return mDate ? `${year}-${month}-${day}T12:00` : null;
  }
  return `${year}-${month}-${day}T${timePart}`;
}

export function parseReceiptText(text: string, now: Date = new Date()): ParsedReceipt {
  const merchant = detectMerchant(text);
  const categoryName = detectCategoryName(text, merchant);
  const amount = parseAmount(text);
  const time = parseTime(text, now);
  return { amount, merchant, categoryName, time };
}
