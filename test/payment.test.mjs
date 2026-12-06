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
