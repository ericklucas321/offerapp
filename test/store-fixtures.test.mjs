// Runs the in-page reader (readProduct) in a real browser against captured store pages.
// Amazon fixtures are real captures; Shopee fixtures are reconstructed (see the provenance
// comment in each file). Skipped when no Playwright/browser is available. No network access.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readProduct } from '../extension/store-adapters.js';
import { loadPlaywright } from '../test-ui/playwright-runtime.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
// [marketplace, file, url, expected]; coupon = [couponText pattern, pageCoupon without its label].
const cases = [
  [
    'amazon',
    'amazon-product-old-price.html',
    'https://www.amazon.com.br/dp/B0BZJDB39Z',
    {
      priceCents: 49490,
      oldPriceCents: 145990,
      couponText: /15% off com cartão Porto Bank Mastercard.*R\$20 off na primeira compra no app/,
      // Only conditional promotions on this page: kept with their condition.
      pageCoupon: {
        mode: 'percent',
        value: 15,
        cap: null,
        baseCents: 49490,
        eligibility: 'cartão Porto Bank Mastercard',
        minimumCents: null,
      },
    },
  ],
  [
    'amazon',
    'amazon-product-percent-coupon.html',
    'https://www.amazon.com.br/dp/B0HPBWZC9H',
    {
      priceCents: 3689,
      oldPriceCents: null,
      couponText: /^Aplicar Cupom de 5% · /,
      // The unconditional store coupon wins over the first-purchase ones.
      pageCoupon: {
        mode: 'percent',
        value: 5,
        cap: null,
        baseCents: 3689,
        eligibility: null,
        minimumCents: null,
      },
    },
  ],
  [
    'amazon',
    'amazon-product-old-price-unit.html',
    'https://www.amazon.com.br/dp/B0101A62JG',
    {
      priceCents: 2499,
      oldPriceCents: 3080,
      couponText: /Economize R\$10 em pedidos R\$30\+/,
      // The R$10/R$30+ and R$20/R$60+ coupons need a bigger order than R$24,99: skipped.
      pageCoupon: {
        mode: 'fixed',
        value: 20,
        cap: null,
        baseCents: 2499,
        eligibility: 'primeira compra',
        minimumCents: null,
      },
    },
  ],
  [
    'amazon',
    'amazon-product-plain.html',
    'https://www.amazon.com.br/dp/B0D1VVKWYM',
    {
      priceCents: 10440,
      oldPriceCents: null,
      couponText: /Salve o cupom R\$20 : CHEGUEI20/,
      pageCoupon: {
        mode: 'fixed',
        value: 20,
        cap: null,
        baseCents: 10440,
        eligibility: 'primeira compra',
        minimumCents: null,
      },
    },
  ],
  [
    'shopee',
    'shopee-product-old-price.html',
    'https://shopee.com.br/Fritadeira-i.1397076460.58213883228',
    { priceCents: 37905, oldPriceCents: 39900, couponText: /^$/, pageCoupon: null },
  ],
  [
    'shopee',
    'shopee-product-coupon.html',
    'https://shopee.com.br/Liquidificador-i.1397076460.58213883229',
    // Shopee pageCoupon stays null until a real logged-in recapture; the text is still read.
    {
      priceCents: 14990,
      oldPriceCents: null,
      couponText: /^Cupom de R\$ 10,00 OFF$/,
      pageCoupon: null,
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
  // Only "browser/Playwright not installed" may skip; in CI (or when required) it must fail.
  if (process.env.CI || process.env.OFFER_REQUIRE_BROWSER === '1') throw error;
  skip = `navegador de teste indisponível: ${error.message.split('\n')[0]}`;
}
test.after(() => browser?.close());

for (const [marketplace, file, url, expected] of cases) {
  test(`fixture ${file}: preço, "De" e cupom como a página mostrava`, { skip }, async () => {
    await page.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture(file) })
        : route.abort(),
    );
    await page.goto(url);
    const read = await page.evaluate(`(${readProduct.toString()})(${JSON.stringify(marketplace)})`);
    assert.equal(read.error, undefined, read.error);
    assert.equal(read.stockStatus, 'available');
    assert.deepEqual(
      { priceCents: read.priceCents, oldPriceCents: read.oldPriceCents },
      { priceCents: expected.priceCents, oldPriceCents: expected.oldPriceCents },
    );
    assert.match(read.couponText, expected.couponText);
    const { label, ...coupon } = read.pageCoupon ?? {};
    assert.deepEqual(read.pageCoupon ? coupon : null, expected.pageCoupon);
    if (expected.pageCoupon) assert.ok(label && read.couponText.includes(label));
    await page.unroute('**/*');
  });
}
