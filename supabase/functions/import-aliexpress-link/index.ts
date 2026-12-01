import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const CATEGORIES = ['בית ומטבח', 'גאדג׳טים', 'ארגון ואחסון', 'רכב', 'טיפוח ופנאי', 'כלי עבודה'];
const ORIGIN = Deno.env.get('SHOP_ORIGIN') || 'https://g43095-tech.github.io';
function response(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' } });
}
function number(value: unknown) { return Number.parseFloat(String(value ?? '').replace(/[^\d.]/g, '')) || 0; }
function idFromUrl(raw: string) {
  if (raw.length > 2048) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !/(^|\.)aliexpress\.(com|us|ru)$/.test(url.hostname)) return '';
    return url.pathname.match(/\/item\/(\d{10,20})(?:\.html|\/|$)/i)?.[1] || '';
  } catch { return ''; }
}
async function sign(params: Record<string, string>, secret: string) {
  const bytes = new TextEncoder().encode(Object.keys(params).sort().map((key) => key + params[key]).join(''));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes))).map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}
async function productFromAliExpress(id: string) {
  const key = Deno.env.get('ALIEXPRESS_APP_KEY') || '';
  const secret = Deno.env.get('ALIEXPRESS_APP_SECRET') || '';
  if (!key || !secret) throw new Error('missing_aliexpress_keys');
  const params: Record<string, string> = { app_key: key, method: 'aliexpress.affiliate.productdetail.get', sign_method: 'sha256', timestamp: String(Date.now()), tracking_id: Deno.env.get('ALIEXPRESS_TRACKING_ID') || 'levtov', product_ids: id, ship_to_country: 'IL', target_currency: 'ILS', target_language: 'EN', fields: 'product_id,product_title,product_main_image_url,product_small_image_urls,target_sale_price,target_original_price,discount,evaluate_rate,lastest_volume,commission_rate,hot_product_commission_rate,promotion_link,first_level_category_name,second_level_category_name' };
  params.sign = await sign(params, secret);
  const result = await fetch('https://api-sg.aliexpress.com/sync', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body: new URLSearchParams(params), signal: AbortSignal.timeout(20000) });
  if (!result.ok) throw new Error('aliexpress_http_' + result.status);
  const data = await result.json();
  const body = data?.aliexpress_affiliate_productdetail_get_response?.resp_result;
  if (Number(body?.resp_code) !== 200) throw new Error('aliexpress_response');
  return body?.result?.products?.product?.find((item: { product_id: number }) => String(item.product_id) === id);
}
async function copyFromGemini(product: Record<string, unknown>) {
  const key = Deno.env.get('GEMINI_API_KEY');
  if (!key) throw new Error('missing_gemini_key');
  const prompt = `כתוב בעברית כרטיס מוצר מדויק ללא עובדות מומצאות. החזר JSON בלבד: title עד 6 מילים, description שני משפטים קצרים, why משפט אחד, category אחת מ-${CATEGORIES.join(', ')}. שם המוצר: ${String(product.product_title).slice(0, 300)}; קטגוריה: ${String(product.second_level_category_name || product.first_level_category_name || '').slice(0, 100)}.`;
  for (const model of ['gemini-2.5-flash-lite', 'gemini-flash-lite-latest']) {
    try {
      const result = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.5 } }), signal: AbortSignal.timeout(20000) });
      if (!result.ok) continue;
      const data = await result.json();
      const copy = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
      if (copy.title && copy.description) return copy;
    } catch { /* Try the next model. */ }
  }
  throw new Error('gemini_failed');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return response({ ok: true });
  if (req.method !== 'POST') return response({ error: 'method_not_allowed' }, 405);
  const token = req.headers.get('Authorization') || '';
  if (!token.toLowerCase().startsWith('bearer ')) return response({ error: 'unauthorized' }, 401);
  const client = createClient(Deno.env.get('SUPABASE_URL') || '', Deno.env.get('SUPABASE_ANON_KEY') || '', { global: { headers: { Authorization: token } }, auth: { persistSession: false } });
  const { data: auth, error: authError } = await client.auth.getUser();
  if (authError || !auth.user?.email) return response({ error: 'unauthorized' }, 401);
  const { data: admin } = await client.from('admins').select('email').eq('email', auth.user.email).maybeSingle();
  if (!admin) return response({ error: 'forbidden' }, 403);
  let input: { url?: string };
  try { input = await req.json(); } catch { return response({ error: 'bad_json' }, 400); }
  const id = idFromUrl(String(input.url || ''));
  if (!id) return response({ error: 'invalid_product_url' }, 400);
  const externalId = 'aliexpress:' + id;
  const { data: existing } = await client.from('shop_products').select('id').eq('external_id', externalId).maybeSingle();
  if (existing) return response({ error: 'already_exists', id: existing.id }, 409);
  try {
    const product = await productFromAliExpress(id);
    if (!product?.product_title || !product?.product_main_image_url || !product?.promotion_link) return response({ error: 'product_unavailable' }, 422);
    const words = `${product.product_title} ${product.first_level_category_name || ''} ${product.second_level_category_name || ''}`.toLowerCase();
    if (/\b(sexy|lingerie|bikini|bras|underwear|swimsuit|erotic|vape|cigarette|tobacco|knife|weapon|gun|tattoo|wine|alcohol|porn)\b/.test(words)) return response({ error: 'product_unsuitable' }, 422);
    const price = number(product.target_sale_price);
    const rating = number(product.evaluate_rate) <= 5 ? number(product.evaluate_rate) * 20 : number(product.evaluate_rate);
    const orders = Number(product.lastest_volume || 0);
    const commission = Math.max(number(product.commission_rate), number(product.hot_product_commission_rate));
    if (price <= 0 || price > 400 || orders < 100 || rating < 92 || commission < 4) return response({ error: 'quality_threshold', price, rating, orders, commission }, 422);
    const affiliate = new URL(String(product.promotion_link));
    if (affiliate.protocol !== 'https:' || !/(^|\.)aliexpress\.com$|(^|\.)s\.click\.aliexpress\.com$/.test(affiliate.hostname)) throw new Error('invalid_affiliate_link');
    affiliate.searchParams.set('sub_id', id);
    const copy = await copyFromGemini(product);
    const image = String(product.product_main_image_url).replace(/^\/\//, 'https:');
    const rawGallery = product.product_small_image_urls;
    const gallery = Array.isArray(rawGallery) ? rawGallery : Array.isArray(rawGallery?.string) ? rawGallery.string : [];
    const images = [{ url: image, approved: true }, ...gallery.map((value: unknown) => ({ url: String(value).replace(/^\/\//, 'https:'), approved: false }))].filter((item, index, all) => /^https:\/\//.test(item.url) && all.findIndex((other) => other.url === item.url) === index).slice(0, 12);
    const record = { external_id: externalId, title: String(copy.title).slice(0, 120), description: String(copy.description).slice(0, 600), why: String(copy.why || '').slice(0, 300), category: CATEGORIES.includes(copy.category) ? copy.category : CATEGORIES[0], image_url: image, images, price, original_price: number(product.target_original_price), discount_percent: Math.round(number(product.discount)), rating: Math.round(rating * 10) / 10, orders, commission_rate: commission, affiliate_url: affiliate.toString(), sub_id: id, source_query: 'manual_url', status: 'pending', ai_written: true };
    const { data: inserted, error } = await client.from('shop_products').insert(record).select('id').single();
    if (error) return response({ error: error.code === '23505' ? 'already_exists' : 'save_failed' }, error.code === '23505' ? 409 : 500);
    return response({ id: inserted.id }, 201);
  } catch (error) {
    console.error('import-aliexpress-link:', error instanceof Error ? error.message : 'unknown');
    return response({ error: error instanceof Error ? error.message : 'import_failed' }, 502);
  }
});
