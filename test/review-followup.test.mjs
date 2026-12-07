import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOfferInput } from '../src/domain/messages.mjs';
import { findProducts } from '../extension/store-adapters.js';
import { fixture } from './helpers.mjs';

const catalog = 'https://www.mercadolivre.com.br/item/p/MLB12345678';
const input = {
  title: 'Produto de teste',
  price: 100,
  affiliateUrl: 'https://meli.la/teste',
  affiliateConfirmed: true,
};
test('normalização preserva anúncio e seletores materiais do fragmento de catálogo', () => {
  for (const id of ['MLB999999999', 'MLB888888888']) {
    const offer = normalizeOfferInput({
      ...input,
      productUrl: `${catalog}#wid=${id}&variation=123&variation_id=456&attributes=COLOR:PRETO&tracking_id=ignored`,
    });
    assert.equal(offer.productKey, id);
    const url = new URL(offer.productUrl);
    assert.equal(url.searchParams.get('wid'), id);
    assert.equal(url.searchParams.get('variation'), '123');
    assert.equal(url.searchParams.get('variation_id'), '456');
    assert.equal(url.searchParams.get('attributes'), 'COLOR:PRETO');
    assert.equal(url.hash, '');
    assert.equal(url.searchParams.has('tracking_id'), false);
  }
  const query = normalizeOfferInput({
    ...input,
    productUrl: `${catalog}?wid=MLB777777777#tracking_id=ignored`,
  });
  assert.equal(query.productKey, 'MLB777777777');
});

test('descoberta preserva o anúncio selecionado em links de catálogo', (t) => {
  const old = globalThis.document;
  t.after(() => {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  });
  globalThis.document = {
    body: { innerText: 'Resultados' },
    querySelectorAll: () => [{ href: `${catalog}#wid=MLB999999999&variation=123` }],
  };
  const [url] = findProducts('mercadolivre');
  const offer = normalizeOfferInput({ ...input, productUrl: url });
  assert.equal(offer.productKey, 'MLB999999999');
  assert.equal(new URL(offer.productUrl).searchParams.get('variation'), '123');
});

const productUrl = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';

test('leitura pelo navegador aceita wid no fragmento e conserva a identidade selecionada', (t) => {
  const { store, product } = fixture(t);
  product(
    { variant: '123' },
    {
      productUrl:
        'https://www.mercadolivre.com.br/cafeteira/p/MLB12345678#wid=MLB999999999&variation=123',
    },
  );
  assert.equal(store.listOffers()[0].product_key, 'MLB999999999');
});

test('nova leitura atualiza imagem de oferta ainda não enviada e cancela o envio agendado', (t) => {
  const { store, platform, product } = fixture(t);
  const thumbnail = 'https://http2.mlstatic.com/thumbnail.webp';
  const original = 'https://http2.mlstatic.com/original.webp';
  const offer = product({ imageUrl: thumbnail }, { productUrl });
  platform.automation.tick();
  product({ imageUrl: original }, { productUrl });
  assert.equal(store.getOffer(offer.id).image_url, original);
  const delivery = store.listDeliveries()[0];
  assert.equal(delivery.state, 'cancelled');
  assert.equal(JSON.parse(delivery.approved_metadata).image, thumbnail);
});

for (const state of ['sent', 'uncertain']) {
  test(`nova leitura não altera imagem com histórico ${state}`, (t) => {
    const { store, platform, product } = fixture(t);
    const thumbnail = 'https://http2.mlstatic.com/thumbnail.webp';
    const offer = product({ imageUrl: thumbnail }, { productUrl });
    platform.automation.tick();
    const delivery = store.listDeliveries()[0];
    store.markSending(delivery.id);
    if (state === 'sent') store.markSent(delivery.id, offer.id);
    else store.markUncertain(delivery.id, offer.id);
    product({ imageUrl: 'https://http2.mlstatic.com/original.webp' }, { productUrl });
    assert.equal(store.getOffer(offer.id).image_url, thumbnail);
    assert.equal(store.listDeliveries()[0].state, state);
  });
}

for (const change of [{ priceCents: 11000 }, { priceCondition: 'Boleto' }]) {
  test(`atualização após envio parcial cria revisão e só reagenda o destino restante: ${JSON.stringify(change)}`, (t) => {
    const { store, platform, policy, product, observation } = fixture(t);
    store
      .prepare(`UPDATE destination_groups SET stores='["mercadolivre"]' WHERE id='456@g.us'`)
      .run();
    const original = product({}, { productUrl });
    platform.automation.tick();
    const first = store.listDeliveries().find((d) => d.destination === '123@g.us');
    const second = store.listDeliveries().find((d) => d.destination === '456@g.us');
    store.markSending(first.id);
    store.markSent(first.id, original.id);
    const frozenOffer = store.getOffer(original.id),
      frozenSent = store.listDeliveries().find((d) => d.id === first.id);
    const refresh = platform.addJob(
      'mercadolivre',
      'refresh',
      { productUrl },
      { deliveryId: second.id },
    );
    assert.equal(platform.claimJob().id, refresh);
    const result = { observation: observation(productUrl, change) };
    platform.completeJob(refresh, result);
    if (store.nextDelivery()) policy.preflight(store.nextDelivery());
    assert.deepEqual(store.getOffer(original.id), frozenOffer);
    assert.deepEqual(
      store.listDeliveries().find((d) => d.id === first.id),
      frozenSent,
    );
    assert.equal(store.listDeliveries().find((d) => d.id === second.id).state, 'cancelled');
    platform.completeJob(refresh, result);
    assert.equal(store.listOffers().length, 2, 'repetir o resultado não cria revisões duplicadas');
    platform.automation.tick();
    const queued = store.listDeliveries().filter((d) => d.state === 'queued');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].destination, '456@g.us');
    assert.notEqual(queued[0].offer_id, original.id);
    assert.match(queued[0].approved_message, new RegExp(change.priceCondition ?? 'Pix', 'i'));
  });
}

test('atualizações antigas canceladas não criam revisões sucessoras', (t) => {
  const { store, platform, product, observation } = fixture(t);
  store
    .prepare(`UPDATE destination_groups SET stores='["mercadolivre"]' WHERE id='456@g.us'`)
    .run();
  const original = product({}, { productUrl });
  platform.automation.tick();
  const sent = store.listDeliveries().find((d) => d.destination === '123@g.us');
  const pending = store.listDeliveries().find((d) => d.destination === '456@g.us');
  store.markSending(sent.id);
  store.markSent(sent.id, original.id);
  const first = platform.addJob(
    'mercadolivre',
    'refresh',
    { productUrl },
    { deliveryId: pending.id },
  );
  const late = platform.addJob(
    'mercadolivre',
    'refresh',
    { productUrl },
    { deliveryId: pending.id },
  );
  assert.equal(platform.claimJob().id, first);
  assert.equal(platform.claimJob().id, late);
  platform.completeJob(first, { observation: observation(productUrl, { priceCents: 11000 }) });
  platform.completeJob(late, { observation: observation(productUrl, { priceCents: 12000 }) });
  assert.equal(store.listOffers().length, 2);
});
