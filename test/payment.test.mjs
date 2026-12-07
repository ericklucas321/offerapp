import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotFromDocument, listingId, cleanProductUrl } from '../src/shared/market-parser.mjs';
import { fixture } from './helpers.mjs';
const url = 'https://produto.mercadolivre.com.br/MLB-123456789-fixture';
test('seletor de vendedor em pdp_filters mantém identidade e variante no link', () => {
  const url =
    'https://www.mercadolivre.com.br/cafeteira/p/MLB15295245?pdp_filters=item_id%3AMLB1774504462&attributes=VOLTAGE%3A127V';
  assert.equal(listingId(url), 'MLB1774504462');
  assert.equal(new URL(cleanProductUrl(url)).searchParams.get('wid'), 'MLB1774504462');
  assert.equal(new URL(cleanProductUrl(url)).searchParams.get('attributes'), 'VOLTAGE:127V');
});
const total = (fraction, condition, context = '') => ({
  fraction,
  cents: '',
  currency: 'R$',
  kind: 'total',
  condition,
  context,
});
const doc = (prices) => ({
  url,
  title: 'Produto de teste',
  identityIds: [],
  schemas: [],
  prices,
  priceContext: '20% OFF com Saldo no Mercado Pago',
  variants: [],
  hasVariants: false,
  stock: true,
  buyEnabled: true,
  image: '',
});
test('menor total confirmado usa Pix e ignora parcelas, preço antigo e promoção sem valor final', () => {
  const snapshot = snapshotFromDocument(
    doc([
      total('999', 'Pix'),
      total('1.051', 'Parcelado em 10x sem juros (preço total)'),
      { ...total('105', ''), kind: 'installment' },
      { ...total('1.499', ''), kind: 'old' },
    ]),
    url,
  );
  assert.equal(snapshot.priceCents, 99900);
  assert.equal(snapshot.priceCondition, 'Pix');
});
test('boleto mais barato vence Pix e mantém meio de pagamento', () => {
  const snapshot = snapshotFromDocument(doc([total('99', 'Pix'), total('95', 'Boleto')]), url);
  assert.equal(snapshot.priceCents, 9500);
  assert.equal(snapshot.priceCondition, 'Boleto');
});
test('preço condicionado a elegibilidade não vira preço geral', () => {
  const snapshot = snapshotFromDocument(
    doc([total('80', 'Pix', '80 com cupom para primeira compra'), total('99', 'Pix')]),
    url,
  );
  assert.equal(snapshot.priceCents, 9900);
  assert.throws(
    () => snapshotFromDocument(doc([total('80', 'Pix', 'somente Meli+ com cupom')]), url),
    /price_ambiguous/,
  );
});
test('valores sem associação a pagamento não são escolhidos apenas por serem menores', () => {
  assert.throws(
    () =>
      snapshotFromDocument(
        doc([
          { fraction: '80', currency: 'R$' },
          { fraction: '100', currency: 'R$' },
        ]),
        url,
      ),
    /price_ambiguous/,
  );
});
test('troca de vendedor sem atualizar URL não associa preço ao anúncio original', () => {
  assert.throws(
    () =>
      snapshotFromDocument(
        { ...doc([total('999', 'Pix')]), selectedSellerId: 'MLB999999999' },
        url,
      ),
    /identity_unknown/,
  );
});
test('catálogo confirma identidade pelo número público do anúncio', () => {
  const catalog = 'https://www.mercadolivre.com.br/produto/p/MLB222222222?wid=MLB123456789';
  assert.equal(
    snapshotFromDocument(
      { ...doc([total('999', 'Pix')]), url: catalog, publicListingId: 'MLB123456789' },
      catalog,
    ).productKey,
    'MLB123456789',
  );
});
test('catálogo sem wid usa o anúncio único da página e devolve o link com wid', () => {
  const catalog = 'https://www.mercadolivre.com.br/produto/p/MLB222222222#reco_item_pos=0';
  const snapshot = snapshotFromDocument(
    { ...doc([total('999', 'Pix')]), url: catalog, publicListingId: 'MLB123456789' },
    catalog,
  );
  assert.equal(snapshot.productKey, 'MLB123456789');
  assert.equal(new URL(snapshot.productUrl).searchParams.get('wid'), 'MLB123456789');
  assert.throws(
    () =>
      snapshotFromDocument(
        {
          ...doc([total('999', 'Pix')]),
          url: catalog,
          identityIds: ['MLB123456789', 'MLB987654321'],
        },
        catalog,
      ),
    /identity_unknown/,
  );
});
test('mensagem agendada carrega a condição de pagamento lida pelo navegador', (t) => {
  const { store, platform, product } = fixture(t);
  product({ priceCondition: 'Pix' });
  platform.automation.tick();
  const [delivery] = store.listDeliveries();
  assert.match(delivery.approved_message, /Pix/);
  assert.match(delivery.approved_message, /100,00/);
  assert.equal(JSON.parse(delivery.approved_metadata).priceCondition, 'Pix');
});

const old = (fraction, cents = '') => ({ ...total(fraction, ''), cents, kind: 'old' });
test('preço antigo: menor "De" riscado maior que o preço atual', () => {
  const snapshot = snapshotFromDocument(
    doc([{ ...total('73', 'Pix'), cents: '90' }, old('119'), old('150')]),
    url,
  );
  assert.equal(snapshot.priceCents, 7390);
  assert.equal(snapshot.oldPriceCents, 11900);
});
test('preço antigo menor ou igual ao atual vira null', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  assert.equal(snapshotFromDocument(doc([current, old('70')]), url).oldPriceCents, null);
  assert.equal(
    snapshotFromDocument(doc([current, { ...old('73'), cents: '90' }]), url).oldPriceCents,
    null,
  );
  assert.equal(snapshotFromDocument(doc([current]), url).oldPriceCents, null);
});
test('cupom: texto da página, vazio sem cupom', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  assert.equal(snapshotFromDocument(doc([current]), url).couponText, '');
  assert.equal(
    snapshotFromDocument({ ...doc([current]), couponTexts: ['Frete grátis', '10% OFF'] }, url)
      .couponText,
    '10% OFF',
  );
});
test('estado embutido vale antes do DOM e DOM é plano B', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  const state = {
    components: { price: { original_price: { value: 119 } }, coupon: { text: 'R$ 20 OFF' } },
  };
  const fromState = snapshotFromDocument({ ...doc([current, old('150')]), state }, url);
  assert.equal(fromState.oldPriceCents, 11900);
  assert.equal(fromState.couponText, 'R$ 20 OFF');
  // Estado com "De" que não é maior que o atual: cai no DOM.
  const bad = { components: { price: { original_price: { value: 50 } } } };
  assert.equal(
    snapshotFromDocument({ ...doc([current, old('150')]), state: bad }, url).oldPriceCents,
    15000,
  );
});

for (const [name, oldPriceCents, couponText, priceCents] of [
  ['ml-product-old-price.json', 25990, '', 18990],
  ['ml-product-percent-coupon.json', null, '10% OFF', 34900],
  ['ml-product-conditional-coupon.json', 12900, '15% OFF até R$ 30 · primeira compra', 8990],
]) {
  test(`fixture ${name}: "De" e cupom como a página mostrava`, () => {
    const d = JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
    const snapshot = snapshotFromDocument(d, d.url);
    assert.equal(snapshot.priceCents, priceCents);
    assert.equal(snapshot.oldPriceCents, oldPriceCents);
    assert.equal(snapshot.couponText, couponText);
  });
}
