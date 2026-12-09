import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/infrastructure/repository.mjs';
import { publicationWindow } from '../src/domain/rules.mjs';
import { createQueueWorker } from '../src/jobs/queue.mjs';
import { fixture, GROUPS } from './helpers.mjs';

const NOW = Date.parse('2026-11-02T15:00:00Z');
const url = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';
const bothGroups = (store) =>
  store
    .prepare(`UPDATE destination_groups SET stores='["mercadolivre"]' WHERE id='456@g.us'`)
    .run();

test('migração preserva tabela de lotes arquivada sem colisão com as tabelas novas', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-legacy-batches-'));
  const legacy = new DatabaseSync(path.join(dataDir, 'offers.sqlite'));
  legacy.exec(
    "CREATE TABLE review_batches(id INTEGER PRIMARY KEY,created_at TEXT NOT NULL) STRICT; INSERT INTO review_batches VALUES(42,'2026-10-01')",
  );
  legacy.close();
  const store = new Store({ dataDir });
  t.after(() => store.close());
  assert.equal(store.db.prepare('SELECT id FROM review_batches').get().id, 42);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM platform_review_batches').get().n, 0);
});

test('grupos, temas e envios sobrevivem ao reinício', (t) => {
  const { store, platform, product } = fixture(t);
  bothGroups(store);
  product();
  platform.automation.tick();
  const reopened = new Store({ dataDir: store.dataDir });
  try {
    assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM destination_groups').get().n, 2);
    assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM topics').get().n, 1);
    assert.equal(reopened.listDeliveries().length, 2);
    assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    reopened.close();
  }
});

test('sem teto diário, janelas e intervalos são próprios do grupo, inclusive janela noturna', () => {
  const sent = Array.from({ length: 100 }, () => ({
    sent_at: new Date(NOW - 3600001).toISOString(),
  }));
  assert.equal(publicationWindow(sent, NOW).allowed, true);
  assert.equal(
    publicationWindow([{ sent_at: new Date(NOW - 120000).toISOString() }], NOW, {
      interval_minutes: 1,
    }).allowed,
    true,
  );
  assert.equal(
    publicationWindow([], Date.parse('2026-10-06T02:00:00Z'), {
      start_minute: 1320,
      end_minute: 120,
    }).allowed,
    true,
  );
});

test('envio confirmado em um grupo não bloqueia o mesmo produto em outro', async (t) => {
  const { store, platform, policy, product } = fixture(t);
  bothGroups(store);
  product();
  platform.automation.tick();
  store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  let sends = 0;
  const worker = createQueueWorker({
    store,
    publisher: { send: async () => sends++ },
    preflight: (job) => policy.preflight(job),
  });
  await worker.tick();
  await worker.tick();
  assert.equal(sends, 2);
  assert.equal(store.queueStats().sent, 2);
});

test('conexões iniciam indisponíveis; ponte exige token e validação não cria publicações', (t) => {
  const { store, platform, observation } = fixture(t);
  store.prepare("UPDATE store_connections SET state='unconfigured'").run();
  assert.equal(
    platform.status().connections.every((c) => c.state === 'unconfigured'),
    true,
  );
  const { token } = platform.pair('a'.repeat(32));
  assert.equal(platform.authenticate(token), true);
  assert.equal(platform.authenticate('b'.repeat(64)), false);
  const id = platform.validateConnection('mercadolivre', url);
  assert.equal(platform.claimJob().id, id);
  platform.completeJob(id, { observation: observation(url) });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  assert.equal(store.listDeliveries().length, 0);
});

test('link de catálogo sem wid valida pelo anúncio que a página vende', (t) => {
  const { store, platform, observation } = fixture(t);
  store.prepare("UPDATE store_connections SET state='unconfigured'").run();
  const catalog = 'https://www.mercadolivre.com.br/melatonina/p/MLB19764739#reco_item_pos=0';
  const resolved = 'https://www.mercadolivre.com.br/melatonina/p/MLB19764739?wid=MLB123456789';
  const id = platform.validateConnection('mercadolivre', catalog);
  platform.claimJob();
  platform.completeJob(id, { observation: observation(resolved) });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  // Another catalog's listing is still refused.
  const other = platform.validateConnection('mercadolivre', catalog);
  platform.claimJob();
  assert.throws(
    () =>
      platform.completeJob(other, {
        observation: observation(
          'https://www.mercadolivre.com.br/outro/p/MLB11111111?wid=MLB123456789',
        ),
      }),
    /product_marketplace_mismatch/,
  );
});

test('validação inconclusiva não habilita loja; falha suspende só a loja afetada', (t) => {
  const { platform, store, observation } = fixture(t);
  store.prepare("UPDATE store_connections SET state='unconfigured'").run();
  const id = platform.validateConnection('mercadolivre', url);
  platform.claimJob();
  assert.throws(
    () => platform.completeJob(id, { observation: observation(url, { stockStatus: 'unknown' }) }),
    /stock_confirmation_required/,
  );
  platform.completeJob(id, { error: 'Verificação necessária' });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'attention',
  );
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'amazon').state,
    'unconfigured',
  );
  assert.equal(store.listOffers().length, 0);
});

test('busca obedece temas, não se sobrepõe e gera trabalhos sem publicar', (t) => {
  const { platform, store } = fixture(t);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira', 'panela'],
    stores: ['mercadolivre', 'amazon'],
    groupIds: ['123@g.us'],
    minCents: 1000,
    maxCents: 30000,
  });
  platform.tick();
  platform.tick(true);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM browser_jobs WHERE kind='search'").get().n,
    2,
  );
  assert.equal(store.listDeliveries().length, 0);
});

test('operação pausada não inicia busca', (t) => {
  const { platform, store } = fixture(t);
  store.setOperation(false);
  platform.tick(true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM browser_jobs').get().n, 0);
});

test('busca bloqueada não inventa data de pesquisa e informa a loja que exige atenção', (t) => {
  const { platform, store } = fixture(t);
  store
    .prepare(
      "UPDATE store_connections SET state='attention',last_error='Verificação necessária' WHERE marketplace='mercadolivre'",
    )
    .run();
  platform.tick();
  assert.equal(platform.status().lastSearchAt, '');
  assert.match(platform.status().searchBlockedReason, /Mercado Livre.*Verificação necessária/);
});

test('falha transitória de busca mantém a loja e as outras pesquisas habilitadas', (t) => {
  const { platform } = fixture(t);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira', 'mesa'],
    stores: ['mercadolivre'],
    groupIds: ['123@g.us'],
    maxCents: 30000,
  });
  platform.tick();
  const job = platform.claimJob();
  platform.completeJob(job.id, { error: 'Resultados não carregaram', code: 'search_read_failed' });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  assert.equal(platform.claimJob().payload.keyword, 'mesa');
});

test('link irreconhecível no resultado da busca é ignorado sem descartar os outros nem suspender a loja', (t) => {
  const { platform, store } = fixture(t);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira'],
    stores: ['mercadolivre'],
    groupIds: ['123@g.us'],
    maxCents: 30000,
  });
  platform.tick();
  const job = platform.claimJob();
  platform.completeJob(job.id, {
    urls: ['https://www.mercadolivre.com.br/ajuda', 'https://www.amazon.com.br/dp/B000000000', url],
  });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  const products = store.db
    .prepare("SELECT payload FROM browser_jobs WHERE kind='product'")
    .all()
    .map((r) => JSON.parse(r.payload).productUrl);
  assert.deepEqual(products, [url]);
});

test('preço ambíguo em um produto não suspende as outras leituras da loja', (t) => {
  const { platform } = fixture(t);
  platform.addJob('mercadolivre', 'product', { productUrl: url });
  platform.addJob('mercadolivre', 'product', {
    productUrl: 'https://produto.mercadolivre.com.br/MLB-987654321-teste',
  });
  const job = platform.claimJob();
  platform.completeJob(job.id, { error: 'Preço ambíguo', code: 'source_browser_price_ambiguous' });
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  assert.equal(platform.claimJob().kind, 'product');
});

test('oferta exige atualização pelo navegador antes do transporte e só então chega à política', async (t) => {
  const { platform, store, policy, product, observation } = fixture(t);
  const offer = product({}, { productUrl: url });
  platform.automation.tick();
  let job = store.nextDelivery();
  let checked = await platform.preflight(job);
  assert.equal(checked.allowed, false);
  assert.match(checked.reason, /Atualizando/);
  const refresh = platform.claimJob();
  assert.equal(refresh.kind, 'refresh');
  platform.completeJob(refresh.id, { observation: observation(url, { priceCents: 9000 }) });
  job = store.nextDelivery();
  checked = await platform.preflight(job);
  assert.equal(checked.allowed, true);
  assert.equal(store.getOffer(offer.id).price_cents, 9000);
  assert.equal(policy.ready(store.getOffer(offer.id), '123@g.us').allowed, true);
});

test('aumento ou condição diferente cancela o agendamento e a oferta volta à avaliação com o preço atual', (t) => {
  for (const change of [{ priceCents: 11000 }, { priceCondition: 'Boleto' }]) {
    const { platform, store, product, observation } = fixture(t);
    product({}, { productUrl: url });
    platform.automation.tick();
    const delivery = store.listDeliveries()[0];
    const refreshId = platform.addJob(
      'mercadolivre',
      'refresh',
      { productUrl: url },
      { deliveryId: delivery.id },
    );
    platform.claimJob();
    platform.completeJob(refreshId, { observation: observation(url, change) });
    assert.equal(store.listDeliveries()[0].state, 'cancelled');
    platform.automation.tick();
    const queued = store.listDeliveries().find((d) => d.state === 'queued');
    assert.ok(queued);
    assert.equal(queued.approved_price_cents, change.priceCents || 10000);
    if (change.priceCondition) assert.match(queued.approved_message, /boleto/i);
  }
});

test('alterar regras cancela apenas a fila do grupo afetado; salvar sem mudanças preserva', (t) => {
  const { platform, store, product } = fixture(t);
  bothGroups(store);
  product();
  platform.automation.tick();
  platform.saveGroup({ id: '123@g.us', intervalMinutes: 5 }, GROUPS);
  assert.equal(store.queueStats().queued, 2);
  platform.saveGroup({ id: '123@g.us', intervalMinutes: 10 }, GROUPS);
  assert.equal(store.listDeliveries().find((d) => d.destination === '123@g.us').state, 'cancelled');
  assert.equal(store.listDeliveries().find((d) => d.destination === '456@g.us').state, 'queued');
});

test('preço enviado fica preservado por destino mesmo que a oferta mude depois', (t) => {
  const { store, product } = fixture(t);
  const offer = product();
  const delivery = store.enqueue(offer.id, '123@g.us');
  store.markSent(delivery.id, offer.id);
  store.db
    .prepare('UPDATE offers SET final_price_cents=5000,price_cents=5000 WHERE id=?')
    .run(offer.id);
  assert.equal(
    store.lastPublication(offer.product_key, offer.variant, '123@g.us', 'mercadolivre')
      .final_price_cents,
    10000,
  );
});

test('Amazon e Shopee usam o mesmo fluxo, mantendo identidade e vínculo da própria loja', (t) => {
  for (const [marketplace, productUrl, affiliateUrl] of [
    [
      'amazon',
      'https://www.amazon.com.br/dp/B012345678',
      'https://www.amazon.com.br/dp/B012345678?tag=fixture-20',
    ],
    ['shopee', 'https://shopee.com.br/product/123/456', 'https://s.shopee.com.br/fixture'],
  ]) {
    const { platform, store, complete } = fixture(t);
    store.prepare("UPDATE store_connections SET state='ready'").run();
    platform.saveTopic({
      id: 1,
      name: 'Casa',
      keywords: ['cafeteira'],
      stores: [marketplace],
      groupIds: ['123@g.us'],
      minCents: 100,
      maxCents: 20000,
    });
    platform.saveGroup({ id: '123@g.us', stores: [marketplace] }, GROUPS);
    platform.addLink({ productUrl, topicId: 1 });
    complete({ affiliateUrl });
    const offer = store.listOffers()[0];
    assert.equal(offer.marketplace, marketplace);
    platform.automation.tick();
    assert.equal(
      store.listDeliveries().filter((d) => d.destination === '123@g.us').length,
      1,
      marketplace,
    );
  }
});

test('oferta guarda o preço "De" e o cupom lidos na página', (t) => {
  const { product } = fixture(t);
  const offer = product({
    oldPriceCents: 11900,
    priceCents: 7390,
    couponText: '10% OFF',
    pageCoupon: { label: '10% OFF', mode: 'percent', value: 10, cap: null, baseCents: 7390 },
  });
  assert.equal(offer.old_price_cents, 11900);
  assert.equal(offer.price_cents, 7390);
  assert.equal(offer.final_price_cents, 6651);
  assert.equal(offer.page_coupon, '10% OFF');
  assert.equal(JSON.parse(offer.coupon_rules).priceCents, 6651);
});

test('cupom com elegibilidade não muda o "Por", mas guarda o preço com cupom', (t) => {
  const { product } = fixture(t);
  const offer = product({
    couponText: '10% OFF · Méli+',
    pageCoupon: { label: '10% OFF', mode: 'percent', value: 10, cap: null, baseCents: 10000 },
  });
  assert.equal(offer.final_price_cents, offer.price_cents);
  const rules = JSON.parse(offer.coupon_rules);
  assert.equal(rules.eligibility, 'Méli+');
  assert.equal(rules.priceCents, 9000);
});

test('cupom da página usa o valor escrito no rótulo, igual ao que a loja mostra', (t) => {
  const { product } = fixture(t);
  const offer = product({
    priceCents: 15905,
    couponText: 'R$ 143,15 com Cupom',
    pageCoupon: {
      label: 'R$ 143,15 com Cupom',
      mode: 'fixed',
      value: 10,
      cap: null,
      baseCents: 15905,
    },
  });
  assert.equal(JSON.parse(offer.coupon_rules).priceCents, 14315);
  assert.equal(offer.final_price_cents, 14315);
});

test('cupom com compra mínima acima do preço não gera preço com cupom', (t) => {
  const { product } = fixture(t);
  const offer = product({
    couponText: '10% OFF',
    pageCoupon: {
      label: '10% OFF',
      mode: 'percent',
      value: 10,
      cap: null,
      baseCents: 10000,
      minimumCents: 20000,
    },
  });
  assert.equal(offer.final_price_cents, offer.price_cents);
  assert.equal(JSON.parse(offer.coupon_rules).priceCents, null);
  assert.equal(JSON.parse(offer.coupon_rules).minimumCents, 20000);
});

test('texto de cupom sem estrutura é guardado cru e não altera o preço', (t) => {
  const { product } = fixture(t);
  const offer = product({ couponText: 'Cupom disponível' });
  assert.equal(offer.page_coupon, 'Cupom disponível');
  assert.equal(offer.coupon_rules, '{}');
  assert.equal(offer.final_price_cents, offer.price_cents);
});

test('preço antigo menor ou igual ao atual não vira "De"', (t) => {
  const { product } = fixture(t);
  assert.equal(product({ oldPriceCents: 10000 }).old_price_cents, null);
  assert.equal(product({ oldPriceCents: 9000 }).old_price_cents, null);
});

test('migração 8 preserva ofertas existentes com page_coupon vazio', (t) => {
  const { store, product } = fixture(t);
  const offer = product();
  assert.equal(offer.page_coupon, '');
  store.prepare('DELETE FROM schema_migrations WHERE version=8').run();
  const reopened = new Store({ dataDir: store.dataDir });
  try {
    assert.equal(reopened.getOffer(offer.id).page_coupon, '');
  } finally {
    reopened.close();
  }
});

test('rótulo com desconto antes de "com cupom" não vira preço escrito', (t) => {
  const { product } = fixture(t);
  for (const label of ['R$ 10 OFF com Cupom', 'R$ 10 de desconto com cupom']) {
    const offer = product({
      priceCents: 15905,
      couponText: label,
      pageCoupon: { label, mode: 'fixed', value: 10, cap: null, baseCents: 15905 },
    });
    assert.equal(JSON.parse(offer.coupon_rules).priceCents, 14905, label);
    assert.equal(offer.final_price_cents, 14905, label);
  }
});

test('reler a oferta não publicada recalcula preço, cupom e "De"', (t) => {
  const { platform, store, observation } = fixture(t);
  const productUrl = 'https://produto.mercadolivre.com.br/MLB-123456781-cafeteira';
  const read = (overrides) => {
    platform.addJob('mercadolivre', 'product', { productUrl }, { topicId: 1 });
    const job = platform.claimJob();
    platform.completeJob(job.id, { observation: observation(productUrl, overrides) });
    return store.listOffers()[0];
  };
  const first = read({
    oldPriceCents: 15000,
    priceCents: 10000,
    couponText: '10% OFF',
    pageCoupon: { label: '10% OFF', mode: 'percent', value: 10, cap: null, baseCents: 10000 },
  });
  assert.equal(first.final_price_cents, 9000);
  const again = store.getOffer(
    read({
      priceCents: 8000,
      couponText: '10% OFF',
      pageCoupon: { label: '10% OFF', mode: 'percent', value: 10, cap: null, baseCents: 8000 },
    }).id,
  );
  assert.equal(again.id, first.id);
  assert.equal(again.price_cents, 8000);
  assert.equal(again.final_price_cents, 7200);
  assert.equal(again.old_price_cents, null);
  assert.equal(JSON.parse(again.coupon_rules).priceCents, 7200);
});

const searchJobs = (store) =>
  store.db
    .prepare(
      "SELECT marketplace,payload,topic_id FROM browser_jobs WHERE kind='search' ORDER BY id",
    )
    .all()
    .map((r) => ({ marketplace: r.marketplace, topicId: r.topic_id, ...JSON.parse(r.payload) }));

test('grupo com nicho busca cada termo do nicho só nas lojas do grupo', (t) => {
  const { platform, store } = fixture(t);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira'],
    groupIds: ['123@g.us'],
    enabled: false,
  });
  platform.saveGroup({ id: '123@g.us', niches: ['casa'], stores: ['mercadolivre'] }, GROUPS);
  store.prepare("UPDATE store_connections SET state='ready' WHERE marketplace='amazon'").run();
  platform.tick();
  const jobs = searchJobs(store);
  assert.deepEqual(
    jobs.map((j) => j.keyword),
    ['air fryer', 'cafeteira', 'liquidificador', 'aspirador', 'ventilador'],
  );
  assert.ok(jobs.every((j) => j.marketplace === 'mercadolivre' && j.niche === 'casa'));
  assert.ok(jobs.every((j) => j.topicId === null));
});

test('termo repetido em dois grupos ou nos termos extras gera uma busca só', (t) => {
  const { platform, store } = fixture(t);
  bothGroups(store);
  platform.saveGroup({ id: '123@g.us', niches: ['casa'] }, GROUPS);
  platform.saveGroup({ id: '456@g.us', niches: ['casa'] }, GROUPS);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira', 'panela'],
    groupIds: ['123@g.us'],
  });
  platform.tick();
  const jobs = searchJobs(store);
  assert.equal(jobs.length, 6);
  assert.equal(jobs.filter((j) => j.keyword === 'cafeteira').length, 1);
  const extra = jobs.find((j) => j.keyword === 'panela');
  assert.equal(extra.niche, null);
  assert.equal(extra.topicId, 1);
});

test('filtro de desconto da busca: menor mínimo dos grupos da loja, menos a margem de cupom', (t) => {
  const { platform, store } = fixture(t);
  bothGroups(store);
  platform.saveGroup({ id: '123@g.us', niches: ['casa'], minDiscount: 50 }, GROUPS);
  platform.saveGroup({ id: '456@g.us', niches: ['pet'], minDiscount: 35 }, GROUPS);
  platform.tick();
  const jobs = searchJobs(store);
  // 'cafeteira' is only asked by the 50% group, but its results can reach the 35% group too.
  assert.equal(jobs.find((j) => j.keyword === 'cafeteira').minDiscount, 20);
  assert.equal(jobs.find((j) => j.keyword === 'racao').minDiscount, 20);
});

test('filtro de desconto da busca some quando um grupo da loja aceita pouco desconto', (t) => {
  const { platform, store } = fixture(t);
  bothGroups(store);
  platform.saveGroup({ id: '123@g.us', niches: ['casa'], minDiscount: 60 }, GROUPS);
  platform.saveGroup({ id: '456@g.us', niches: ['pet'], minDiscount: 10 }, GROUPS);
  platform.tick();
  for (const job of searchJobs(store)) assert.equal(job.minDiscount, 0);
});

test('termos extras usam as lojas dos grupos ativos do tema', (t) => {
  const { platform, store } = fixture(t);
  store.prepare("UPDATE store_connections SET state='ready' WHERE marketplace='amazon'").run();
  platform.saveGroup({ id: '123@g.us', enabled: false }, GROUPS);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['panela'],
    groupIds: ['123@g.us', '456@g.us'],
  });
  platform.tick();
  assert.deepEqual(
    searchJobs(store).map((j) => j.marketplace),
    ['amazon'],
  );
});

test('busca de nicho sem tema cria as leituras de produto', (t) => {
  const { platform, store } = fixture(t);
  platform.saveGroup({ id: '123@g.us', niches: ['casa'] }, GROUPS);
  platform.tick();
  const job = platform.claimJob();
  platform.completeJob(job.id, { urls: [url] });
  const products = store.db
    .prepare("SELECT payload,topic_id FROM browser_jobs WHERE kind='product'")
    .all();
  assert.equal(products.length, 1);
  assert.equal(products[0].topic_id, null);
  assert.equal(JSON.parse(products[0].payload).productUrl, url);
});

test('produto lido sem tema entra como oferta e o grupo ativo decide a repetição', (t) => {
  const { store, product, advance } = fixture(t);
  const first = product({}, { topicId: null, productUrl: url });
  assert.ok(first);
  assert.equal(store.listOffers().length, 1);
  advance(1000);
  product({}, { topicId: null, productUrl: url });
  assert.equal(store.listOffers().length, 1);
});

test('tema antigo com lojas estreitas aceita link colado de outra loja; editar não mexe nas colunas antigas', (t) => {
  const { platform, store } = fixture(t);
  store.prepare('UPDATE topics SET stores=\'["amazon"]\',min_cents=5,max_cents=9 WHERE id=1').run();
  assert.ok(platform.addLink({ productUrl: url, topicId: 1 }));
  platform.saveTopic({ id: 1, name: 'Casa', keywords: ['panela'], groupIds: ['123@g.us'] });
  const row = store.db.prepare('SELECT stores,min_cents,max_cents FROM topics WHERE id=1').get();
  assert.deepEqual({ ...row }, { stores: '["amazon"]', min_cents: 5, max_cents: 9 });
});

// Fontes de ofertas no ciclo.
const tgPost = (id, ...links) =>
  `<div class="tgme_widget_message_wrap" data-post="canal/${id}"><div class="tgme_widget_message_text js-message_text">${links
    .map((l) => `<a href="${l}">x</a>`)
    .join(' ')}</div><time datetime="2026-12-07T10:00:00+00:00"></time></div>`;
function sourceFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const r = routes[url];
    if (!r) throw new Error(`sem rede em teste: ${url}`);
    if (r.throws) throw new Error(r.throws);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, url, text: async () => r.html };
  };
  impl.calls = calls;
  return impl;
}
const ML1 = 'https://produto.mercadolivre.com.br/MLB-111111111-fone';
const ML2 = 'https://produto.mercadolivre.com.br/MLB-222222222-mouse';
const sourceJobs = (store) =>
  store
    .prepare("SELECT * FROM browser_jobs WHERE kind='product' ORDER BY id")
    .all()
    .map((j) => ({ marketplace: j.marketplace, state: j.state, ...JSON.parse(j.payload) }));
function telegramSource(platform, { enabled = true, niche = 'tech' } = {}) {
  const s = platform.addSource({ kind: 'telegram', address: 'https://t.me/canal', niche });
  if (enabled) platform.setSourceEnabled(s.id, true);
  return s;
}

test('fonte ligada vira jobs de produto com o link resolvido; Telegram passa por resolveStoreLink', async (t) => {
  const { platform, store } = fixture(t);
  const source = telegramSource(platform);
  // Link da fonte com tag de terceiros: o produto vai limpo, sem a tag.
  const html =
    tgPost(2, `${ML1}?matt_tool=terceiro&utm_source=x`) + tgPost(1, 'https://example.com/a');
  const fetchImpl = sourceFetch({ 'https://t.me/s/canal': { html } });
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 1 });
  assert.deepEqual(sourceJobs(store), [
    { marketplace: 'mercadolivre', state: 'pending', productUrl: ML1, sourceId: source.id },
  ]);
  const row = store.prepare('SELECT * FROM offer_sources WHERE id=?').get(source.id);
  assert.equal(row.last_error, '');
  assert.ok(row.last_read_at);
});

test('fonte lida há menos de 30 min ou desligada não é lida; operação parada também não', async (t) => {
  const { platform, store, advance } = fixture(t);
  telegramSource(platform);
  platform.addSource({ kind: 'telegram', address: 'outrocanal' });
  const fetchImpl = sourceFetch({ 'https://t.me/s/canal': { html: tgPost(1, ML1) } });
  await platform.readSources({ fetchImpl });
  assert.deepEqual(fetchImpl.calls, ['https://t.me/s/canal'], 'desligada não é lida');
  await platform.readSources({ fetchImpl });
  assert.equal(fetchImpl.calls.length, 1, 'lida há pouco');
  advance(31 * 60000);
  store.prepare("UPDATE browser_jobs SET state='done'").run();
  await platform.readSources({ fetchImpl });
  assert.equal(fetchImpl.calls.length, 2);
  advance(31 * 60000);
  store.setOperation(false);
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 0 });
  assert.equal(fetchImpl.calls.length, 2);
});

test('produto com job pendente ou lido nas últimas 24 h é pulado; loja não pronta ignora o link', async (t) => {
  const { platform, store, advance, observation, complete } = fixture(t);
  telegramSource(platform);
  const html =
    tgPost(3, ML1) + tgPost(2, ML2) + tgPost(1, 'https://www.amazon.com.br/dp/B0FGDKYGFS');
  const fetchImpl = sourceFetch({ 'https://t.me/s/canal': { html } });
  platform.addJob('mercadolivre', 'product', { productUrl: ML1 });
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 1 });
  assert.deepEqual(
    sourceJobs(store).map((j) => j.productUrl),
    [ML1, ML2],
    'ML1 já pendente; Amazon sem loja pronta',
  );
  // ML1 lido agora: some o job pendente e o produto fica 24 h fora.
  complete();
  complete();
  assert.ok(observation);
  advance(31 * 60000);
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 0 });
  advance(24 * 3600000);
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 2 });
});

test('erro de leitura grava last_error em português e não derruba o ciclo; tenta de novo só após 30 min', async (t) => {
  const { platform, store, advance } = fixture(t);
  const bad = telegramSource(platform);
  const good = platform.addSource({ kind: 'telegram', address: 'bomcanal' });
  platform.setSourceEnabled(good.id, true);
  const fetchImpl = sourceFetch({
    'https://t.me/s/canal': { status: 500, html: '' },
    'https://t.me/s/bomcanal': { html: tgPost(1, ML1).replaceAll('canal/', 'bomcanal/') },
  });
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 1 });
  const row = store.prepare('SELECT * FROM offer_sources WHERE id=?').get(bad.id);
  assert.match(row.last_error, /HTTP 500/);
  assert.ok(row.last_read_at, 'falha também marca a tentativa');
  await platform.readSources({ fetchImpl });
  assert.equal(fetchImpl.calls.filter((u) => u.endsWith('/canal')).length, 1);
  // Leitura boa depois limpa o erro.
  fetchImpl.calls.length = 0;
  advance(31 * 60000);
  const ok = sourceFetch({ 'https://t.me/s/canal': { html: tgPost(5, ML2) } });
  await platform.readSources({ fetchImpl: ok });
  assert.equal(
    store.prepare('SELECT last_error FROM offer_sources WHERE id=?').get(bad.id).last_error,
    '',
  );
});

test('leituras de fonte não se sobrepõem', async (t) => {
  const { platform } = fixture(t);
  telegramSource(platform);
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    await gate;
    return { ok: true, status: 200, text: async () => tgPost(1, ML1) };
  };
  const first = platform.readSources({ fetchImpl });
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 0 });
  release();
  assert.deepEqual(await first, { jobs: 1 });
  assert.equal(calls, 1);
});

test('oferta de fonte recebe o nicho da fonte além dos classificados', async (t) => {
  const { platform, store, complete } = fixture(t);
  platform.saveGroup({ id: '123@g.us', niches: [] }, GROUPS);
  telegramSource(platform, { niche: 'casa' });
  await platform.readSources({
    fetchImpl: sourceFetch({ 'https://t.me/s/canal': { html: tgPost(1, ML1) } }),
  });
  complete({ title: 'Fone bluetooth sem fio' });
  const niches = JSON.parse(store.listOffers()[0].niches);
  assert.ok(niches.includes('casa') && niches.includes('tech'), niches.join());
});

test('adicionar fonte valida o canal e nasce desligada', (t) => {
  const { platform } = fixture(t);
  assert.throws(
    () => platform.addSource({ kind: 'telegram', address: 'https://t.me/+convite' }),
    /invalid_source_channel/,
  );
  assert.throws(
    () => platform.addSource({ kind: 'telegram', address: 'canal', niche: 'nada' }),
    /invalid_source_niche/,
  );
  assert.throws(
    () => platform.addSource({ kind: 'promobit', address: 'canal' }),
    /invalid_request/,
  );
  const s = platform.addSource({ kind: 'telegram', address: '@canal', niche: 'tech' });
  assert.equal(s.enabled, false);
  assert.equal(s.address, 'canal');
  assert.throws(() => platform.addSource({ kind: 'telegram', address: 'canal' }), /source_exists/);
  assert.equal(platform.sources().find((x) => x.id === s.id).label, '@canal');
});

test('reler a oferta sem fonte não perde o nicho da fonte', async (t) => {
  const { platform, store, complete, advance } = fixture(t);
  telegramSource(platform, { niche: 'casa' });
  await platform.readSources({
    fetchImpl: sourceFetch({ 'https://t.me/s/canal': { html: tgPost(1, ML1) } }),
  });
  complete({ title: 'Fone bluetooth sem fio' });
  assert.ok(JSON.parse(store.listOffers()[0].niches).includes('casa'));
  advance(1000);
  platform.addJob('mercadolivre', 'product', { productUrl: ML1 }, { topicId: 1 });
  complete({ title: 'Fone bluetooth sem fio' });
  const niches = JSON.parse(store.listOffers()[0].niches);
  assert.ok(niches.includes('casa') && niches.includes('tech'), niches.join());
});

test('erro inesperado da fonte vira mensagem em português; job sem productUrl não derruba a leitura', async (t) => {
  const { platform, store } = fixture(t);
  const s = telegramSource(platform);
  store
    .prepare(
      "INSERT INTO browser_jobs(marketplace,kind,payload,created_at) VALUES('mercadolivre','product','{}','2026-11-02')",
    )
    .run();
  const fetchImpl = sourceFetch({ 'https://t.me/s/canal': { html: tgPost(1, ML1) } });
  assert.deepEqual(await platform.readSources({ fetchImpl }), { jobs: 1 });
  store.prepare('UPDATE offer_sources SET last_read_at=NULL').run();
  store.prepare("UPDATE browser_jobs SET state='done'").run();
  const boom = async () => {
    throw new TypeError('SQLITE_ERROR: no such column');
  };
  await platform.readSources({ fetchImpl: boom });
  assert.equal(
    store.prepare('SELECT last_error FROM offer_sources WHERE id=?').get(s.id).last_error,
    'Erro inesperado ao ler a fonte.',
  );
});

// Shopee: official affiliate API link.
const shopeeUrl = 'https://shopee.com.br/product/123/456';
const shopeeSetup = (t) => {
  const f = fixture(t);
  f.store.prepare("UPDATE store_connections SET state='ready'").run();
  f.platform.saveShopeeApi({ appId: 'APP1', secret: 'SEGREDO' });
  return f;
};
const apiOk =
  (calls = []) =>
  async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      json: async () => ({
        data: { generateShortLink: { shortLink: 'https://s.shopee.com.br/api1' } },
      }),
    };
  };
const apiFail = async () => ({
  ok: true,
  json: async () => ({ errors: [{ message: 'bad SEGREDO' }] }),
});

test('Shopee com API: job leva apiLink e o link vem da API', async (t) => {
  const { platform, store, observation } = shopeeSetup(t);
  const id = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  assert.equal(platform.addJob('mercadolivre', 'search', { keyword: 'x' }) > 0, true);
  const job = platform.claimJob();
  assert.equal(job.id, id);
  assert.equal(job.payload.apiLink, true);
  const calls = [];
  await platform.completeJobWithApi(
    id,
    {
      observation: observation(shopeeUrl, {
        affiliateUrl: undefined,
        affiliateObserved: undefined,
      }),
    },
    { fetchImpl: apiOk(calls) },
  );
  assert.equal(calls.length, 1);
  assert.equal(store.prepare('SELECT state FROM browser_jobs WHERE id=?').get(id).state, 'done');
  assert.equal(store.listOffers()[0].affiliate_url, 'https://s.shopee.com.br/api1');
});

test('Shopee sem credenciais não usa apiLink; vendas de outras lojas também não', (t) => {
  const { platform, store } = fixture(t);
  const id = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  assert.equal(
    JSON.parse(store.prepare('SELECT payload FROM browser_jobs WHERE id=?').get(id).payload)
      .apiLink,
    undefined,
  );
});

test('API da Shopee falhando falha o job e o próximo usa o gerador por 1 hora', async (t) => {
  const { platform, store, observation, advance } = shopeeSetup(t);
  const id = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  platform.claimJob();
  await platform.completeJobWithApi(
    id,
    { observation: observation(shopeeUrl, { affiliateUrl: undefined }) },
    { fetchImpl: apiFail },
  );
  const row = store.prepare('SELECT state,error FROM browser_jobs WHERE id=?').get(id);
  assert.equal(row.state, 'failed');
  assert.equal(
    row.error,
    'A API da Shopee recusou o pedido; o próximo job usa o gerador da página',
  );
  assert.ok(!JSON.stringify(store.prepare('SELECT * FROM browser_jobs').all()).includes('SEGREDO'));
  assert.equal(
    store.prepare("SELECT state FROM store_connections WHERE marketplace='shopee'").get().state,
    'ready',
  );
  const next = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  assert.equal(
    JSON.parse(store.prepare('SELECT payload FROM browser_jobs WHERE id=?').get(next).payload)
      .apiLink,
    undefined,
  );
  advance(3600001);
  const later = platform.addJob('shopee', 'refresh', { productUrl: shopeeUrl });
  assert.equal(
    JSON.parse(store.prepare('SELECT payload FROM browser_jobs WHERE id=?').get(later).payload)
      .apiLink,
    true,
  );
});

test('segredo da Shopee: vazio mantém, remover limpa, status nunca o devolve', (t) => {
  const { platform } = fixture(t);
  assert.deepEqual(platform.shopeeApiStatus(), { configured: false, appId: '' });
  platform.saveShopeeApi({ appId: 'APP1', secret: 'SEGREDO' });
  platform.saveShopeeApi({ appId: 'APP2', secret: '' });
  assert.deepEqual(platform.shopeeApiStatus(), { configured: true, appId: 'APP2' });
  assert.equal(platform.shopeeApiCredentials().secret, 'SEGREDO');
  assert.equal(JSON.stringify(platform.shopeeApiStatus()).includes('SEGREDO'), false);
  platform.saveShopeeApi({ remove: true });
  assert.deepEqual(platform.shopeeApiStatus(), { configured: false, appId: '' });
  assert.equal(platform.shopeeApiCredentials().secret, '');
});

test('jobs já na fila respeitam a queda da API da Shopee e a remoção', async (t) => {
  const { platform, store, observation } = shopeeSetup(t);
  const u2 = 'https://shopee.com.br/product/123/789';
  const first = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  const queued = platform.addJob('shopee', 'product', { productUrl: u2 });
  platform.claimJob();
  await platform.completeJobWithApi(
    first,
    { observation: observation(shopeeUrl, { affiliateUrl: undefined }) },
    { fetchImpl: apiFail },
  );
  const next = platform.claimJob();
  assert.equal(next.id, queued);
  assert.equal(next.payload.apiLink, undefined);
  assert.equal(
    JSON.parse(store.prepare('SELECT payload FROM browser_jobs WHERE id=?').get(queued).payload)
      .apiLink,
    undefined,
  );
  // Remover: a job queued with apiLink is claimed without it.
  platform.saveShopeeApi({ appId: 'APP1', secret: 'SEGREDO' });
  const q2 = platform.addJob('shopee', 'product', {
    productUrl: 'https://shopee.com.br/product/1/2',
  });
  platform.saveShopeeApi({ remove: true });
  assert.equal(platform.claimJob().payload.apiLink, undefined);
  assert.ok(q2);
});

test('API caiu durante a leitura: o produto é lido de novo pelo gerador da página', async (t) => {
  const { platform, store, observation } = shopeeSetup(t);
  const id = platform.addJob('shopee', 'product', { productUrl: shopeeUrl });
  platform.claimJob();
  platform.saveShopeeApi({ remove: true });
  let called = false;
  await platform.completeJobWithApi(
    id,
    { observation: observation(shopeeUrl, { affiliateUrl: undefined }) },
    { fetchImpl: async () => ((called = true), apiFail()) },
  );
  assert.equal(called, false);
  assert.equal(store.prepare('SELECT state FROM browser_jobs WHERE id=?').get(id).state, 'failed');
  const retry = platform.claimJob();
  assert.equal(retry.payload.productUrl, shopeeUrl);
  assert.equal(retry.payload.apiLink, undefined);
});
