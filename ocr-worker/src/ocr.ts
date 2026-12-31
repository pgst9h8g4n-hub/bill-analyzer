// Cloudflare Pages Functions：云端 OCR 代理（随站点一起部署，路径 /api/ocr）。
// 由原 SvelteKit 服务端路由 src/routes/api/ocr/+server.ts 移植：
// 静态部署没有服务端，百度 Key/Secret 经此转发，避免浏览器跨域被 CORS 拦截。
// 安全：绝不打印含 client_secret / access_token 的 URL 与响应。

const VALID_VERSIONS = new Set(['accurate_basic', 'general_basic']);
// 约 6MB 原始图片对应的 Base64 长度上限，防止大包滥用打爆 Worker
const MAX_IMAGE_BASE64_LEN = 8 * 1024 * 1024;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

interface OcrRequestBody {
  provider?: string;
  apiKey?: string;
  secretKey?: string;
  imageBase64?: string;
  version?: string;
}

export async function onRequestPost(context: { request: Request }): Promise<Response> {
  let body: OcrRequestBody;
  try {
    body = (await context.request.json()) as OcrRequestBody;
  } catch {
    return json({ error: '请求格式错误' }, 400);
  }
  const { provider, apiKey, secretKey, imageBase64 } = body;
  const version = VALID_VERSIONS.has(body.version ?? '') ? body.version! : 'accurate_basic';

  if (provider === 'tencent') {
    return json({ error: '腾讯云 OCR 暂不支持，请使用百度 OCR' }, 400);
  }
  if (provider !== 'baidu') {
    return json({ error: '不支持的提供商' }, 400);
  }
  if (!apiKey || !secretKey || !imageBase64) {
    return json({ error: '缺少 API Key / Secret Key / 图片数据' }, 400);
  }
  if (typeof imageBase64 !== 'string' || imageBase64.length > MAX_IMAGE_BASE64_LEN) {
    return json({ error: '图片体积过大（请控制在 6MB 以内）' }, 413);
  }

  try {
    // 获取 access token（URL 含 secret，禁止打日志）
    const tokenUrl =
      'https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials' +
      `&client_id=${encodeURIComponent(apiKey)}&client_secret=${encodeURIComponent(secretKey)}`;
    const tokenResp = await fetch(tokenUrl);
    const tokenData = (await tokenResp.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    const accessToken = tokenData.access_token;
    if (!accessToken) {
      return json(
        { error: 'Token 获取失败', details: tokenData.error_description || tokenData.error },
        400
      );
    }

    // 调用 OCR API（带一次重试，应对偶发网络超时）
    const ocrUrl = `https://aip.baidubce.com/rest/2.0/ocr/v1/${version}?access_token=${encodeURIComponent(accessToken)}`;
    let data: {
      error_code?: number | string;
      error_msg?: string;
      words_result?: Array<{ words: string; confidence?: number }>;
      result?: Array<{ words: string; confidence?: number }>;
    } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(ocrUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `image=${encodeURIComponent(imageBase64)}&detect_direction=true`,
          signal: AbortSignal.timeout(15000)
        });
        data = await resp.json();
        break;
      } catch (netErr) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw netErr;
      }
    }
    if (!data) return json({ error: 'OCR 请求失败' }, 502);

    if (data.error_code) {
      // 百度额度/频率类错误码（17/18/19/23）→ 标记 quotaExhausted
      const isQuotaError = ['17', '18', '19', '23'].includes(String(data.error_code));
      return json(
        { error: 'OCR 失败', details: `${data.error_code}: ${data.error_msg}`, quotaExhausted: isQuotaError },
        400
      );
    }

    const wordsResult = data.words_result || data.result;
    if (!Array.isArray(wordsResult)) {
      return json({ error: 'OCR 返回格式错误', details: '缺少 words_result 字段' }, 500);
    }

    const text = wordsResult.map((item) => item.words).join('\n');
    const confidence =
      wordsResult.length > 0
        ? wordsResult.reduce((sum, item) => sum + (item.confidence ?? 0), 0) / wordsResult.length
        : 0;

    return json({ text, confidence, provider: 'baidu' });
  } catch (e) {
    return json({ error: '请求失败', details: e instanceof Error ? e.message : String(e) }, 500);
  }
}
