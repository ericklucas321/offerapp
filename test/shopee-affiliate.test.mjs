import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { shopeeShortLink } from '../src/infrastructure/shopee-affiliate.mjs';

const originUrl = 'https://shopee.com.br/product/1/2';
const respond =
  (body, ok = true) =>
  async () => ({ ok, status: ok ? 200 : 500, json: async () => body });

test('shopeeShortLink assina o pedido e devolve o link curto', async () => {
  let call;
  const link = await shopeeShortLink({
    appId: 'APP1',
    secret: 'SEGREDO',
    originUrl,
    now: () => 1_700_000_000_500,
    fetchImpl: async (url, init) => {
      call = { url, init };
      return {
        ok: true,
        json: async () => ({
          data: { generateShortLink: { shortLink: 'https://s.shopee.com.br/abc' } },
        }),
      };
    },
  });
  assert.equal(link, 'https://s.shopee.com.br/abc');
  assert.equal(call.url, 'https://open-api.affiliate.shopee.com.br/graphql');
  assert.equal(call.init.method, 'POST');
  assert.equal(
    call.init.body,
    JSON.stringify({
      query: `mutation{generateShortLink(input:{originUrl:"${originUrl}",subIds:[]}){shortLink}}`,
    }),
  );
  const sig = createHash('sha256')
    .update(`APP1${1_700_000_000}${call.init.body}SEGREDO`)
    .digest('hex');
  assert.equal(
    call.init.headers.Authorization,
    `SHA256 Credential=APP1, Timestamp=1700000000, Signature=${sig}`,
  );
  assert.ok(call.init.signal);
});

test('shopeeShortLink: errors, resposta vazia e falha de rede viram shopee_api_failed sem o segredo', async () => {
  for (const fetchImpl of [
    respond({ errors: [{ message: 'Invalid Signature SEGREDO' }] }),
    respond({ data: { generateShortLink: {} } }),
    async () => {
      throw new Error('boom SEGREDO');
    },
  ])
    await assert.rejects(
      shopeeShortLink({ appId: 'A', secret: 'SEGREDO', originUrl, fetchImpl }),
      (e) => e.message === 'shopee_api_failed' && !String(e.stack).includes('SEGREDO'),
    );
});
