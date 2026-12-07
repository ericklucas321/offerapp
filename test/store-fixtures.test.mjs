// Runs the in-page reader (readProduct) in a real browser against captured store pages.
// Amazon fixtures are real captures; Shopee fixtures are reconstructed (see the provenance
// comment in each file). Skipped when no Playwright/browser is available. No network access.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readProduct } from '../extension/store-adapters.js';
import { loadPlaywright } from '../test-ui/playwright-runtime.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const cases = [
  [
    'amazon',
    'amazon-product-old-price.html',
    'https://www.amazon.com.br/dp/B0BZJDB39Z',
    { priceCents: 49490, oldPriceCents: 145990, couponText: '', pageCoupon: null },
  ],
  [
    'amazon',
    'amazon-product-percent-coupon.html',
    'https://www.amazon.com.br/dp/B0HPBWZC9H',
    {
      priceCents: 3689,
      oldPriceCents: null,
      couponText: 'Aplicar Cupom de 5%',
      pageCoupon: {
        label: 'Aplicar Cupom de 5%',
        mode: 'percent',
        value: 5,
        cap: null,
        baseCents: 3689,
      },
    },
  ],
  [
    'amazon',
    'amazon-product-old-price-unit.html',
    'https://www.amazon.com.br/dp/B0101A62JG',
    { priceCents: 2499, oldPriceCents: 3080, couponText: '', pageCoupon: null },
  ],
  [
    'amazon',
    'amazon-product-plain.html',
    'https://www.amazon.com.br/dp/B0D1VVKWYM',
    { priceCents: 10440, oldPriceCents: null, couponText: '', pageCoupon: null },
  ],
  [
    'shopee',
    'shopee-product-old-price.html',
    'https://shopee.com.br/Fritadeira-i.1397076460.58213883228',
    { priceCents: 37905, oldPriceCents: 39900, couponText: '', pageCoupon: null },
  ],
  [
    'shopee',
    'shopee-product-coupon.html',
    'https://shopee.com.br/Liquidificador-i.1397076460.58213883229',
    {
      priceCents: 14990,
      oldPriceCents: null,
      couponText: 'Cupom de R$ 10,00 OFF',
      pageCoupon: {
        label: 'Cupom de R$ 10,00 OFF',
        mode: 'fixed',
        value: 10,
        cap: null,
        baseCents: 14990,
      },
    },
  ],
];

let browser;
let page;
let skip;
try {
  const { chromium } = await loadPlaywright();
  browser = await chromium.launch({
    channel: process.env.OFFER_BROWSER_CHANNEL || 'msedge',
    headless: true,
  });
  page = await browser.newPage();
} catch (error) {
  skip = `navegador de teste indisponível: ${error.message.split('\n')[0]}`;
}
test.after(() => browser?.close());

for (const [marketplace, file, url, expected] of cases) {
  test(`fixture ${file}: preço, "De" e cupom como a página mostrava`, { skip }, async () => {
    await page.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({ contentType: 'text/html', body: fixture(file) })
        : route.abort(),
    );
    await page.goto(url);
    const read = await page.evaluate(`(${readProduct.toString()})(${JSON.stringify(marketplace)})`);
    assert.equal(read.error, undefined, read.error);
    assert.equal(read.stockStatus, 'available');
    assert.deepEqual(
      {
        priceCents: read.priceCents,
        oldPriceCents: read.oldPriceCents,
        couponText: read.couponText,
        pageCoupon: read.pageCoupon,
      },
      expected,
    );
    await page.unroute('**/*');
  });
}
