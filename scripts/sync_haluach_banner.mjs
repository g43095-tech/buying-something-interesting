import crypto from 'node:crypto';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SECRET_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
const ALIEXPRESS_APP_KEY = (process.env.ALIEXPRESS_APP_KEY || '').trim();
const ALIEXPRESS_APP_SECRET = (process.env.ALIEXPRESS_APP_SECRET || '').trim();
const ALIEXPRESS_TRACKING_ID = (process.env.ALIEXPRESS_TRACKING_ID || 'Uriel').trim();
const BANNER_LIMIT = Math.max(1, Number(process.env.HALUACH_BANNER_LIMIT || 20));
const DRY_RUN = String(process.env.DRY_RUN || '0') === '1';

function signParams(params) {
  const sorted = Object.keys(params).sort().map((key) => key + params[key]).join('');
  return crypto.createHmac('sha256', ALIEXPRESS_APP_SECRET).update(sorted, 'utf8').digest('hex').toUpperCase();
}

function productIdFromExternalId(externalId) {
  const value = String(externalId || '');
  return value.startsWith('aliexpress:') ? value.slice('aliexpress:'.length) : '';
}

function withSubId(rawUrl, subId) {
  try {
    const url = new URL(String(rawUrl || '').trim());
    url.searchParams.set('sub_id', subId);
    return url.toString();
  } catch {
    return '';
  }
}

async function fetchApprovedChannelProducts() {
  const query = new URLSearchParams({
    select: 'id,external_id,channel_affiliate_url,channel_sub_id',
    status: 'eq.approved',
    channel_status: 'eq.approved',
    channel_enabled: 'eq.true',
    order: 'channel_approved_at.desc',
    limit: String(BANNER_LIMIT)
  });
  const res = await fetch(SUPABASE_URL + '/rest/v1/shop_products?' + query, {
    headers: { apikey: SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + SUPABASE_SECRET_KEY },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('Supabase read failed (' + res.status + '): ' + await res.text());
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function queryAffiliateLinks(productIds) {
  const params = {
    app_key: ALIEXPRESS_APP_KEY,
    method: 'aliexpress.affiliate.productdetail.get',
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    tracking_id: ALIEXPRESS_TRACKING_ID,
    product_ids: productIds.join(','),
    ship_to_country: 'IL',
    target_currency: 'ILS',
    target_language: 'EN',
    fields: 'product_id,promotion_link'
  };
  params.sign = signParams(params);
  const res = await fetch('https://api-sg.aliexpress.com/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('AliExpress API HTTP ' + res.status);
  const data = await res.json();
  const result = data?.aliexpress_affiliate_productdetail_get_response?.resp_result;
  if (!result) throw new Error('Unexpected AliExpress response');
  if (Number(result.resp_code) !== 200) throw new Error('AliExpress resp_code ' + result.resp_code);
  const products = result?.result?.products?.product;
  return Array.isArray(products) ? products : [];
}

async function patchProduct(id, values) {
  const res = await fetch(SUPABASE_URL + '/rest/v1/shop_products?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: 'Bearer ' + SUPABASE_SECRET_KEY,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(values),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error('Supabase update failed for ' + id + ' (' + res.status + '): ' + await res.text());
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY.');
  if (!ALIEXPRESS_APP_KEY || !ALIEXPRESS_APP_SECRET) throw new Error('Missing ALIEXPRESS_APP_KEY or ALIEXPRESS_APP_SECRET.');
  const rows = await fetchApprovedChannelProducts();
  const ids = rows.map((row) => productIdFromExternalId(row.external_id)).filter(Boolean);
  if (!ids.length) {
    console.log('No approved channel products need a link sync.');
    return;
  }
  const links = await queryAffiliateLinks(ids);
  const byId = new Map(links.map((product) => [String(product.product_id), product]));
  let updated = 0;
  for (const row of rows) {
    const productId = productIdFromExternalId(row.external_id);
    const affiliateUrl = withSubId(byId.get(productId)?.promotion_link, 'haluach-' + productId);
    if (!affiliateUrl) {
      console.warn('[banner] No affiliate link returned for ' + productId + '; leaving row unchanged.');
      continue;
    }
    if (DRY_RUN) {
      console.log('[DRY RUN] ' + row.id + ': link generated');
      continue;
    }
    await patchProduct(row.id, {
      channel_affiliate_url: affiliateUrl,
      channel_sub_id: 'haluach-' + productId,
      channel_published_at: new Date().toISOString()
    });
    updated++;
  }
  console.log('[banner] synced ' + updated + ' channel affiliate link(s) with tracking_id=' + ALIEXPRESS_TRACKING_ID);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
