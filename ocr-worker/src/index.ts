import { onRequestPost } from './ocr';
const ORIGIN = 'https://jizhang.chdev.dpdns.org';
function cors(resp: Response): Response {
  const h = new Headers(resp.headers);
  h.set('Access-Control-Allow-Origin', ORIGIN);
  h.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(resp.body, { status: resp.status, headers: h });
}
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
    if (request.method !== 'POST') return cors(new Response(JSON.stringify({ error: 'method not allowed' }), { status: 405, headers: { 'Content-Type': 'application/json' } }));
    return cors(await onRequestPost({ request }));
  }
};
