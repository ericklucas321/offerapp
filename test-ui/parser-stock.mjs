// Runs the real page reader (extractMarketDocument) in a browser against synthetic
// Mercado Livre layouts. No network access: pages are set with page.setContent.
import assert from 'node:assert/strict';
import { loadPlaywright } from './playwright-runtime.mjs';
import { extractMarketDocument } from '../src/shared/market-parser.mjs';
const { chromium } = await loadPlaywright();
const browser = await chromium.launch({
  channel: process.env.OFFER_BROWSER_CHANNEL || 'msedge',
  headless: true,
});
const page = await browser.newPage();
await page.route('**/*', (route) => route.abort());
const read = async (html) => {
  await page.setContent(`<main>${html}</main>`);
  return page.evaluate(`(${extractMarketDocument.toString()})()`);
};
const buyBox = (stockText) => `
  <h1 class="ui-pdp-title">Air Fryer 4L</h1>
  <div class="ui-pdp-container__col col-2">
    <div class="ui-pdp-buybox">
      <p>${stockText}</p>
      <button>Comprar agora</button><button>Adicionar ao carrinho</button>
    </div>`;
const others = `
    <ul class="ui-pdp-buy-box-offers"><li class="ui-pdp-buy-box-offers__offer-list-item">
      <p>Outro vendedor</p><button>Comprar agora</button></li>
    <li class="ui-pdp-buy-box-offers__offer-list-item"><button>Comprar agora</button></li></ul>
  </div>`;
const results = [];
try {
  let doc = await read(buyBox('Estoque disponível') + others);
  assert.equal(doc.buyButtonCount, 1, 'botões de outros vendedores não contam');
  assert.equal(doc.buyEnabled, true);
  assert.equal(doc.stock, true);
  results.push('catálogo com outros vendedores');

  doc = await read(buyBox('Quantidade: 1 unidade (+50 disponíveis)') + '</div>');
  assert.deepEqual(doc.stockSignals, ['Quantidade disponível']);
  assert.equal(doc.stock, true);
  results.push('"+50 disponíveis"');

  doc = await read(buyBox('Último disponível!') + '</div>');
  assert.equal(doc.stock, true);
  results.push('"Último disponível"');

  doc = await read(
    buyBox('') +
      '</div><script type="application/ld+json">{"@type":"Product","offers":{"availability":"https://schema.org/InStock"}}</script>',
  );
  assert.equal(doc.schemaInStock, true);
  assert.equal(doc.stock, true);
  results.push('schema.org InStock');

  doc = await read(
    buyBox('') +
      `<ul class="ui-pdp-buy-box-offers"><li class="ui-pdp-buy-box-offers__offer-list-item">
      <p>Outro vendedor (+50 disponíveis)</p><button>Comprar agora</button></li></ul></div>`,
  );
  assert.deepEqual(doc.stockSignals, [], 'estoque de outro vendedor não conta');
  assert.equal(doc.stock, false);
  results.push('estoque só de outro vendedor');

  doc = await read(
    buyBox('') +
      others +
      '<script type="application/ld+json">{"@type":"Product","offers":{"availability":"https://schema.org/InStock"}}</script>',
  );
  assert.equal(doc.schemaInStock, false, 'schema.org de catálogo não comprova este anúncio');
  assert.equal(doc.stock, false);
  results.push('schema.org em catálogo');

  doc = await read(
    buyBox('Estoque disponível').replace('</button>', '</button><button>Comprar agora</button>') +
      '</div>',
  );
  assert.equal(doc.buyEnabled, false, 'dois botões próprios são ambíguos');
  results.push('dois botões de compra');

  // ML (dez/2026): anúncio com voltagem não escolhida põe um aviso só para leitor de tela
  // dentro do botão.
  doc = await read(
    buyBox('Estoque disponível').replace(
      '<button>Comprar agora</button>',
      '<button><span class="andes-button__content">Comprar agora<span class="andes-visually-hidden" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">. Escolha Voltagem para continuar com sua compra.</span></span></button>',
    ) + '</div>',
  );
  assert.equal(doc.buyButtonCount, 1, 'aviso escondido no botão não muda o rótulo');
  assert.equal(doc.buyEnabled, true);
  results.push('aviso escondido no botão');

  // Text hidden with display:none (spinner) inside the button is not part of the label.
  doc = await read(
    buyBox('Estoque disponível').replace(
      '<button>Comprar agora</button>',
      '<button><span class="andes-button__content">Comprar agora</span><div class="andes-spinner" style="display:none"><span>Carregando</span></div></button>',
    ) + '</div>',
  );
  assert.equal(doc.buyButtonCount, 1, 'spinner escondido no botão não muda o rótulo');
  assert.equal(doc.buyEnabled, true);
  results.push('spinner escondido no botão');

  doc = await read(buyBox('Sem estoque') + '</div>');
  assert.equal(doc.stock, false);
  assert.equal(doc.stockUnavailable, true);
  results.push('"Sem estoque"');

  doc = await read(buyBox('') + '</div>');
  assert.equal(doc.stock, false);
  results.push('sem sinal de estoque');

  const amount = (cls, f, c) =>
    '<s class="andes-money-amount ' +
    cls +
    '"><span class="andes-money-amount__currency-symbol">R$</span><span class="andes-money-amount__fraction">' +
    f +
    '</span><span class="andes-money-amount__cents">' +
    c +
    '</span></s>';
  const priceBox = (extra) => `
    <h1 class="ui-pdp-title">Air Fryer 4L</h1>
    <div class="ui-pdp-price"><div class="ui-pdp-price__first-line">${amount('ui-pdp-price__original-value andes-money-amount--previous', 259, 90)}</div>
      <div class="ui-pdp-price__second-line"><span class="andes-money-amount"><span class="andes-money-amount__currency-symbol">R$</span><span class="andes-money-amount__fraction">189</span><span class="andes-money-amount__cents">90</span></span></div></div>
    ${extra}`;
  const ctx =
    '<script id="__NORDIC_RENDERING_CTX__">_n.ctx.r={"a":new Set(["x"]),"t":"{ \\" brace","benefits":{"original_price":{"value":259.9},"coupons":[{"label":"15% } OFF","restrictions":[]}]},"z":{"y":1}};</script>';
  doc = await read(
    priceBox(
      '<div class="ui-vpp-coupons"><span>15% OFF até R$ 30 · primeira compra</span></div><div class="ui-pdp-promotions-pill-label">Frete grátis</div>' +
        '<div class="poly-card"><s class="andes-money-amount andes-money-amount--previous"><span class="andes-money-amount__fraction">999</span></s></div>',
    ) + ctx,
  );
  assert.deepEqual(
    doc.prices.filter((p) => p.kind === 'old').map((p) => [p.fraction, p.cents]),
    [['259', '90']],
    'só o "De" do primeiro bloco de preço; recomendações são ignoradas',
  );
  assert.deepEqual(doc.couponTexts, ['15% OFF até R$ 30 · primeira compra']);
  assert.deepEqual(doc.benefits, {
    original_price: { value: 259.9 },
    coupons: [{ label: '15% } OFF', restrictions: [] }],
  });
  doc = await read(priceBox(''));
  assert.equal(doc.benefits, null);
  results.push('preço antigo, cupom e benefits');
} finally {
  await browser.close();
}
console.log(`Leitor de estoque: ${results.length}/12 cenários (${results.join(', ')})`);
