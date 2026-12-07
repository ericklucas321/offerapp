import { createHash } from 'node:crypto';

// Baseado em pega-oferta (MIT): src/lib/shopee-api.ts
// Shopee affiliate Open API (Brasil): the short link (s.shopee.com.br) carries the user's tag.
export const SHOPEE_API_ENDPOINT = 'https://open-api.affiliate.shopee.com.br/graphql';
export const SHOPEE_API_TIMEOUT_MS = 15000;
// A fixed public product used only by the panel's "Testar" button.
export const SHOPEE_TEST_PRODUCT_URL = 'https://shopee.com.br/product/1062146464/20086864625';

// Only a Shopee short link may become the affiliate link.
function validShortLink(link) {
  try {
    const u = new URL(link);
    return u.protocol === 'https:' && ['s.shopee.com.br', 'shope.ee'].includes(u.hostname);
  } catch {
    return false;
  }
}

// The secret goes only into the signature; no error text carries it.
export async function shopeeShortLink({
  appId,
  secret,
  originUrl,
  fetchImpl = globalThis.fetch,
  now = Date.now,
}) {
  if (!appId || !secret || typeof originUrl !== 'string') throw new Error('shopee_api_failed');
  const payload = JSON.stringify({
    query: `mutation{generateShortLink(input:{originUrl:${JSON.stringify(originUrl)},subIds:[]}){shortLink}}`,
  });
  const timestamp = Math.floor(now() / 1000);
  const signature = createHash('sha256')
    .update(`${appId}${timestamp}${payload}${secret}`)
    .digest('hex');
  let data;
  try {
    const res = await fetchImpl(SHOPEE_API_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(SHOPEE_API_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `SHA256 Credential=${appId}, Timestamp=${timestamp}, Signature=${signature}`,
      },
      body: payload,
    });
    data = await res.json();
  } catch {
    throw new Error('shopee_api_failed');
  }
  const link = data?.data?.generateShortLink?.shortLink;
  if (data?.errors?.length || !validShortLink(link)) throw new Error('shopee_api_failed');
  return link;
}
