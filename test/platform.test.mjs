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
