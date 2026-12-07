import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotFromDocument, listingId, cleanProductUrl } from '../src/shared/market-parser.mjs';
import { fixture } from './helpers.mjs';
import { parseCouponText } from '../src/domain/page-coupon.mjs';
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
  assert.match(delivery.approved_message, /Por: R\$ 100 no Pix/);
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
const coupon = (over = {}) => ({
  benefit_type: 'product_discount',
  source: 'meli_coupon',
  status: 'available',
  label: 'R$ 669,05 com Cupom',
  restrictions: [],
  base_price: { value: 759.05 },
  discount: { mode: 'fixed', value: 100, cap: { value: 100 } },
  ...over,
});
const pixEntry = { benefit_type: 'payment_discount', source: 'pix', label: 'Desconto no Pix' };
test('benefits: "De" do estado vale antes do DOM; estado menor que o atual cai no DOM', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  const benefits = { original_price: { value: 119 }, coupons: [pixEntry] };
  const s = snapshotFromDocument({ ...doc([current, old('150')]), benefits }, url);
  assert.equal(s.oldPriceCents, 11900);
  assert.equal(s.couponText, '');
  assert.equal(s.pageCoupon, null);
  const bad = { original_price: { value: 50 } };
  assert.equal(
    snapshotFromDocument({ ...doc([current, old('150')]), benefits: bad }, url).oldPriceCents,
    15000,
  );
});
test('benefits: Pix não é cupom; cupom de produto vira couponText e pageCoupon', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  const benefits = { original_price: { value: 119 }, coupons: [pixEntry, coupon()] };
  const s = snapshotFromDocument({ ...doc([current]), benefits }, url);
  assert.equal(s.couponText, 'R$ 669,05 com Cupom');
  assert.deepEqual(s.pageCoupon, {
    label: 'R$ 669,05 com Cupom',
    mode: 'fixed',
    value: 100,
    cap: 100,
    baseCents: 75905,
  });
});
test('benefits: restrições entram no couponText para a elegibilidade', () => {
  const current = { ...total('73', 'Pix'), cents: '90' };
  const benefits = {
    original_price: { value: 119 },
    coupons: [
      coupon({ restrictions: ['primeira compra'], discount: { mode: 'percent', value: 15 } }),
    ],
  };
  const s = snapshotFromDocument({ ...doc([current]), benefits }, url);
  assert.equal(s.couponText, 'R$ 669,05 com Cupom · primeira compra');
  assert.equal(parseCouponText(s.couponText).eligibility, 'primeira compra');
  assert.deepEqual(
    [s.pageCoupon.mode, s.pageCoupon.value, s.pageCoupon.cap],
    ['percent', 15, null],
  );
});

for (const [id, priceCents, oldPriceCents, hasCoupon] of [
  ['MLB19617678', 40643, 65900, false],
  ['MLB81041922', 75905, 169900, true],
  ['MLB55034955', 71910, 104900, false],
  ['MLB33795714', 27990, 49990, false],
]) {
  test(`fixture ${id}: "De" e cupom como a página mostrava`, () => {
    const d = JSON.parse(
      readFileSync(new URL(`./fixtures/ml-product-${id}.json`, import.meta.url), 'utf8'),
    );
    const s = snapshotFromDocument(d, d.url);
    assert.equal(s.priceCents, priceCents);
    assert.equal(s.oldPriceCents, oldPriceCents);
    if (!hasCoupon) {
      assert.equal(s.couponText, '');
      assert.equal(s.pageCoupon, null);
    } else {
      assert.match(s.couponText, /com Cupom/);
      assert.equal(s.pageCoupon.value, 100);
      assert.equal(s.pageCoupon.mode, 'fixed');
      assert.equal(s.pageCoupon.cap, 100);
      assert.equal(s.pageCoupon.baseCents, 75905);
    }
  });
}
