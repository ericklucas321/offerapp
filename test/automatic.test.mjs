import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/infrastructure/repository.mjs';
import { createQueueWorker } from '../src/jobs/queue.mjs';
import { fixture } from './helpers.mjs';

test('operação pausada não agenda; ativa agenda uma entrega por grupo do tema sem duplicar', (t) => {
  const { store, platform, product } = fixture(t);
  product();
  product();
  store.setOperation(false);
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 0);
  store.setOperation(true);
  platform.automation.tick();
  platform.automation.tick();
  const rows = store.listDeliveries();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, 'automatic');
  assert.equal(rows[0].destination, '123@g.us');
  assert.match(rows[0].approved_message, /Cafeteira/);
  assert.equal(platform.status().operationActive, true);
});

test('automático respeita nicho, faixa e origem do grupo, e não exige tema', (t) => {
  const { store, platform, product } = fixture(t);
  store.prepare(`UPDATE destination_groups SET niches='["tech"]' WHERE id='123@g.us'`).run();
  product({ title: 'Geladeira nova' });
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 0);
  store.prepare(`UPDATE destination_groups SET niches='["casa"]' WHERE id='123@g.us'`).run();
  product();
  store.prepare("UPDATE destination_groups SET max_cents=5000 WHERE id='123@g.us'").run();
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 0);
  store.prepare("UPDATE destination_groups SET max_cents=20000 WHERE id='123@g.us'").run();
  store.prepare("UPDATE offers SET source='manual'").run();
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 0);
});

test('pausa, desconexão, navegador ausente, grupo desabilitado e janela impedem agendamento', (t) => {
  for (const mode of ['paused', 'offline', 'bridge', 'group', 'night']) {
    const f = fixture(t);
    f.product();
    if (mode === 'paused') f.store.setOperation(false);
    if (mode === 'offline') f.offline();
    if (mode === 'bridge') f.store.setSetting('bridge_last_seen', '0');
    if (mode === 'group')
      f.platform.saveGroup({ id: '123@g.us', enabled: false }, f.platform.groups());
    if (mode === 'night') f.advance(12 * 3600000);
    f.platform.automation.tick();
    assert.equal(f.store.listDeliveries().length, 0, mode);
  }
});

test('regras alteradas cancelam na verificação final e a oferta volta a ser avaliada', (t) => {
  const { store, platform, policy, product } = fixture(t);
  product();
  platform.automation.tick();
  const job = store.nextDelivery();
  store.prepare("UPDATE destination_groups SET max_cents=50 WHERE id='123@g.us'").run();
  assert.equal(policy.preflight(job).allowed, false);
  assert.equal(store.listDeliveries()[0].state, 'cancelled');
  store.prepare("UPDATE destination_groups SET max_cents=20000 WHERE id='123@g.us'").run();
  platform.automation.tick();
  assert.equal(store.listDeliveries().filter((d) => d.state === 'queued').length, 1);
});

test('automático não repete outro registro do mesmo produto com envio incerto ou falha esgotada', (t) => {
  for (const state of ['uncertain', 'failed', 'failed-approved']) {
    const { store, platform, product } = fixture(t);
    const offer = product();
    platform.automation.tick();
    store
      .prepare('UPDATE deliveries SET state=?,mode=?')
      .run(
        state === 'failed-approved' ? 'failed' : state,
        state === 'failed-approved' ? 'approved' : 'automatic',
      );
    store.prepare("UPDATE offers SET published_at='2026-10-01T15:00:00Z' WHERE id=?").run(offer.id);
    const duplicate = store.createOffer({
      title: 'Cafeteira italiana',
      price: 100,
      productUrl: offer.product_url,
      affiliateUrl: 'https://meli.la/novo',
      affiliateConfirmed: true,
    });
    store.setOfferEvidence(duplicate.id, {
      verifiedAt: offer.verified_at,
      stockStatus: 'available',
    });
    store.prepare('INSERT INTO offer_topics VALUES(?,1)').run(duplicate.id);
    platform.automation.tick();
    assert.equal(store.listDeliveries().length, 1, state);
  }
});

test('pausar depois de agendar segura o envio; desabilitar o grupo cancela', (t) => {
  const { store, platform, policy, product } = fixture(t);
  product();
  platform.automation.tick();
  const job = store.nextDelivery();
  store.setOperation(false);
  assert.equal(policy.preflight(job).allowed, false);
  assert.equal(store.listDeliveries()[0].state, 'queued');
  store.setOperation(true);
  platform.saveGroup({ id: '123@g.us', enabled: false }, platform.groups());
  assert.equal(policy.preflight(job).allowed, false);
  assert.equal(store.listDeliveries()[0].state, 'cancelled');
});

test('falha de preço em atualização cancela só a oferta e não paralisa a loja nem reencadeia o snapshot', async (t) => {
  const { store, platform, product } = fixture(t);
  const offer = product();
  platform.automation.tick();
  await platform.preflight(store.nextDelivery());
  const refresh = platform.claimJob();
  platform.completeJob(refresh.id, {
    error: 'Preço ambíguo',
    code: 'source_browser_price_ambiguous',
  });
  assert.equal(store.listDeliveries()[0].state, 'cancelled');
  assert.equal(
    platform.status().connections.find((c) => c.marketplace === 'mercadolivre').state,
    'ready',
  );
  assert.equal(store.evidenceFor(offer).stock_status, 'unknown');
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 1);
});

test('ciclo automático atualiza pelo navegador antes do transporte e respeita intervalo e histórico', async (t) => {
  const f = fixture(t);
  f.product();
  f.platform.automation.tick();
  const sent = [];
  const worker = createQueueWorker({
    store: f.store,
    publisher: { isReady: () => true, send: async (...args) => sent.push(args) },
    preflight: (job) => f.platform.preflight(job),
    finalCheck: (job) => f.policy.preflight(job),
  });
  // The production queue uses wall time, so make this isolated delivery immediately due.
  f.store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  await worker.tick();
  assert.equal(sent.length, 0);
  const refresh = f.platform.claimJob();
  assert.equal(refresh.kind, 'refresh');
  f.platform.completeJob(refresh.id, {
    observation: f.observation(refresh.payload.productUrl),
  });
  f.store.prepare("UPDATE deliveries SET next_attempt_at='2020-01-01'").run();
  await worker.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], '123@g.us');
  assert.match(sent[0][1], /Pix/);
  f.platform.automation.tick();
  assert.equal(f.store.listDeliveries().length, 1);
});

test('link + tema passa pela mesma leitura e chega à fila sem segunda aprovação', (t) => {
  const { store, platform, complete } = fixture(t);
  const url = 'https://produto.mercadolivre.com.br/MLB-555555555-cafeteira';
  platform.addLink({ productUrl: url, topicId: 1 });
  assert.equal(platform.links()[0].state, 'waiting');
  complete();
  platform.automation.tick();
  const [delivery] = store.listDeliveries();
  assert.equal(delivery.mode, 'automatic');
  assert.equal(delivery.destination, '123@g.us');
  const [link] = platform.links();
  assert.equal(link.state, 'queued');
  assert.equal(link.title, 'Cafeteira italiana');
});

test('link não contorna nicho, faixa de preço nem estoque do grupo', (t) => {
  const { store, platform, complete } = fixture(t);
  store.prepare(`UPDATE destination_groups SET niches='["casa"]' WHERE id='123@g.us'`).run();
  const url = (n) => `https://produto.mercadolivre.com.br/MLB-55555555${n}-produto`;
  platform.addLink({ productUrl: url(1), topicId: 1 });
  complete({ title: 'Notebook gamer Dell' });
  platform.addLink({ productUrl: url(2), topicId: 1 });
  complete({ priceCents: 50000 });
  platform.addLink({ productUrl: url(3), topicId: 1 });
  complete({ stockStatus: 'unavailable' });
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 0);
  const links = platform.links();
  assert.deepEqual(
    links.map((l) => l.state),
    ['blocked', 'blocked', 'blocked'],
  );
  assert.match(links[2].detail, /Fora do nicho do grupo/);
  assert.match(links[1].detail, /fora da faixa do grupo/);
  assert.equal(links[0].detail, 'Produto indisponível na página');
  assert.throws(
    () =>
      platform.addLink({
        productUrl: 'https://www.amazon.com.br/dp/B0ABCDEFGH',
        topicId: 1,
      }),
    /link_store_not_in_topic/,
  );
  assert.throws(() => platform.addLink({ productUrl: url(4), topicId: 99 }), /link_topic_required/);
  assert.throws(
    () => platform.addLink({ productUrl: 'https://example.com/x', topicId: 1 }),
    /invalid_url/,
  );
});

test('pausa impede novas leituras de busca e link, mas não o teste de conexão', (t) => {
  const { store, platform, complete, observation } = fixture(t);
  store.setOperation(false);
  platform.addLink({
    productUrl: 'https://produto.mercadolivre.com.br/MLB-555555555-cafeteira',
    topicId: 1,
  });
  platform.tick(true);
  assert.equal(platform.claimJob(), null);
  assert.match(platform.links()[0].detail, /pausada/);
  const testUrl = 'https://produto.mercadolivre.com.br/MLB-999999999-teste';
  const validate = platform.validateConnection('mercadolivre', testUrl);
  assert.equal(platform.claimJob().id, validate);
  platform.completeJob(validate, { observation: observation(testUrl) });
  assert.equal(platform.claimJob(), null);
  store.setOperation(true);
  complete();
  assert.equal(platform.links()[0].state, 'waiting');
  assert.match(platform.links()[0].detail, /horário|fila/i);
});

test('migração para operação única preserva a condição mais restritiva e não amplia destinos', () => {
  const cases = [
    {
      settings: { automatic_enabled: 'true', search_enabled: 'true', publication_paused: 'false' },
      groups: ['123@g.us'],
      active: true,
      enabled: { '123@g.us': 1, '456@g.us': 0 },
    },
    {
      settings: { automatic_enabled: 'true', search_enabled: 'false', publication_paused: 'false' },
      groups: ['123@g.us', '456@g.us'],
      active: false,
      enabled: { '123@g.us': 1, '456@g.us': 1 },
    },
    {
      settings: { automatic_enabled: 'false', search_enabled: 'true', publication_paused: 'false' },
      groups: null,
      active: false,
      enabled: { '123@g.us': 0, '456@g.us': 0 },
    },
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-migrate-'));
    let store = new Store({ dataDir: dir });
    store.prepare('DELETE FROM schema_migrations WHERE version=4').run();
    store.prepare("DELETE FROM settings WHERE key='operation_active'").run();
    for (const [k, v] of Object.entries(c.settings)) store.setSetting(k, v);
    if (c.groups) store.setSetting('automatic_groups', JSON.stringify(c.groups));
    for (const id of ['123@g.us', '456@g.us'])
      store.prepare('INSERT INTO destination_groups(id,name) VALUES(?,?)').run(id, id);
    const offer = store.createOffer({
      title: 'Cafeteira',
      price: 100,
      productUrl: 'https://produto.mercadolivre.com.br/MLB-123456789-x',
      affiliateUrl: 'https://meli.la/x',
      affiliateConfirmed: true,
    });
    const manual = store.prepare(
      "INSERT INTO deliveries(offer_id,destination,state,attempts,next_attempt_at,scheduled_at,mode) VALUES(?,?,?,0,'2026-01-01','2026-01-01',?)",
    );
    manual.run(offer.id, '123@g.us', 'queued', 'approved');
    manual.run(offer.id, '456@g.us', 'uncertain', 'approved');
    store.close();
    store = new Store({ dataDir: dir });
    try {
      assert.equal(store.operationActive(), c.active);
      for (const g of store.prepare('SELECT id,enabled FROM destination_groups').all())
        assert.equal(g.enabled, c.enabled[g.id], g.id);
      const states = store
        .prepare('SELECT state,last_error FROM deliveries ORDER BY id')
        .all()
        .map((d) => d.state);
      assert.deepEqual(states, ['cancelled', 'uncertain']);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('instalação nova começa pausada', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-fresh-'));
  const store = new Store({ dataDir: dir });
  try {
    assert.equal(store.operationActive(), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('link de loja não validada é recusado e não trava as buscas das outras lojas', (t) => {
  const { store, platform } = fixture(t);
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['cafeteira'],
    stores: ['mercadolivre', 'amazon'],
    groupIds: ['123@g.us'],
    minCents: 100,
    maxCents: 20000,
  });
  assert.throws(
    () => platform.addLink({ productUrl: 'https://www.amazon.com.br/dp/B0ABCDEFGH', topicId: 1 }),
    /link_store_not_ready/,
  );
  // A read left pending for a store that is no longer validated (e.g. suspended
  // after it was queued) must not stop the searches of a validated store.
  platform.addJob(
    'amazon',
    'product',
    { productUrl: 'https://www.amazon.com.br/dp/B0ABCDEFGH' },
    { topicId: 1 },
  );
  platform.tick(true);
  const searches = store
    .prepare("SELECT marketplace FROM browser_jobs WHERE kind='search' AND state='pending'")
    .all();
  assert.deepEqual(
    searches.map((s) => s.marketplace),
    ['mercadolivre'],
  );
});

test('link expirado volta para a fila uma vez; na segunda expiração pede para adicionar de novo', (t) => {
  const { store, platform, setNow, now } = fixture(t);
  const url = 'https://produto.mercadolivre.com.br/MLB-555555555-cafeteira';
  const id = platform.addLink({ productUrl: url, topicId: 1 });
  assert.equal(platform.claimJob().id, id);
  setNow(now() + 181000);
  platform.expireJobs();
  assert.equal(store.prepare('SELECT state FROM browser_jobs WHERE id=?').get(id).state, 'pending');
  assert.equal(platform.links()[0].state, 'waiting');
  assert.equal(platform.claimJob().id, id);
  setNow(now() + 181000);
  platform.expireJobs();
  const [link] = platform.links();
  assert.equal(link.state, 'blocked');
  assert.match(link.detail, /adicione o link de novo/);
});

test('produto de busca expirado não promete repetição que não acontece', (t) => {
  const { store, platform, setNow, now } = fixture(t);
  const id = platform.addJob(
    'mercadolivre',
    'product',
    { productUrl: 'https://produto.mercadolivre.com.br/MLB-555555555-cafeteira' },
    { topicId: 1 },
  );
  platform.claimJob();
  setNow(now() + 181000);
  platform.expireJobs();
  const job = store.prepare('SELECT state,error FROM browser_jobs WHERE id=?').get(id);
  assert.equal(job.state, 'failed');
  assert.doesNotMatch(job.error, /será repetida/);
  assert.match(job.error, /próxima busca/);
});

test('mesmo produto não volta ao grupo em 72 h, salvo queda de 10% no preço', (t) => {
  const { store, platform, product, advance, now } = fixture(t);
  const url = 'https://produto.mercadolivre.com.br/MLB-555555555-cafeteira';
  product({}, { productUrl: url });
  platform.automation.tick();
  const [first] = store.listDeliveries();
  store.markSent(first.id, first.offer_id);
  // markSent stamps the wall clock; align it with the simulated clock of this test.
  store
    .prepare('UPDATE deliveries SET sent_at=? WHERE id=?')
    .run(new Date(now()).toISOString(), first.id);
  // Next day, 5% cheaper: still a repeat inside 72 h.
  advance(24 * 3600000);
  product({ priceCents: 9500 }, { productUrl: url });
  platform.automation.tick();
  assert.equal(store.listDeliveries().filter((d) => d.state !== 'sent').length, 0);
  // 10% below the price that was sent: a new offer for the group.
  advance(3600000);
  product({ priceCents: 9000 }, { productUrl: url });
  platform.automation.tick();
  assert.equal(store.listDeliveries().filter((d) => d.state === 'queued').length, 1);
});
