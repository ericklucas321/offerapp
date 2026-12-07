import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueWorker } from '../src/jobs/queue.mjs';
import { publicationWindow } from '../src/domain/rules.mjs';
import { normalizeOfferInput } from '../src/domain/messages.mjs';
import { fixture } from './helpers.mjs';

const url = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';

// One automatic delivery for `url`, already scheduled.
function scheduled(t) {
  const f = fixture(t);
  const offer = f.product({}, { productUrl: url });
  f.platform.automation.tick();
  return { ...f, offer };
}

test('auditoria: preço registrado é o da mensagem, mesmo com atualização durante transporte', async (t) => {
  const { store, policy, offer } = scheduled(t);
  store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  const worker = createQueueWorker({
    store,
    preflight: (j) => policy.preflight(j),
    publisher: {
      send: async () => {
        store.db
          .prepare('UPDATE offers SET price_cents=5000,final_price_cents=5000 WHERE id=?')
          .run(offer.id);
      },
    },
  });
  await worker.tick();
  const d = store.listDeliveries()[0];
  assert.equal(d.state, 'sent');
  assert.match(d.sent_message, /Por: R\$ 100 no Pix/);
  assert.equal(d.sent_price_cents, 10000);
});

test('auditoria: atualização é vinculada ao envio original, mesmo existindo oferta mais nova', (t) => {
  const { store, platform, observation } = scheduled(t);
  const newer = store.createOffer({
    title: 'Cafeteira italiana',
    productUrl: url,
    price: 90,
    affiliateUrl: 'https://meli.la/teste',
    affiliateConfirmed: true,
  });
  store.setOfferEvidence(newer.id, {
    verifiedAt: observation(url).observedAt,
    stockStatus: 'available',
  });
  const delivery = store.listDeliveries()[0],
    id = platform.addJob(
      'mercadolivre',
      'refresh',
      { productUrl: url },
      { deliveryId: delivery.id },
    );
  platform.claimJob();
  assert.doesNotThrow(() => platform.completeJob(id, { observation: observation(url) }));
});

test('auditoria: repetição de resultado após perda da resposta é idempotente', (t) => {
  const { platform, observation } = fixture(t);
  const id = platform.validateConnection('mercadolivre', url);
  platform.claimJob();
  platform.completeJob(id, { observation: observation(url) });
  assert.doesNotThrow(() => platform.completeJob(id, { observation: observation(url) }));
  assert.throws(() =>
    platform.completeJob(id, { observation: observation(url, { priceCents: 1 }) }),
  );
});

test('auditoria: suspender loja cancela leituras de produto ainda pendentes', (t) => {
  const { platform } = fixture(t);
  const id = platform.addJob('mercadolivre', 'search', { keyword: 'teste' });
  platform.addJob('mercadolivre', 'product', { productUrl: url });
  platform.claimJob();
  platform.completeJob(id, { error: 'Verificação necessária' });
  assert.equal(platform.claimJob(), null);
});

test('auditoria: autenticação rejeita caracteres multibyte sem lançar exceção', (t) => {
  const { platform } = fixture(t);
  platform.pair('a'.repeat(32));
  assert.equal(platform.authenticate('ç'.repeat(64)), false);
});

test('auditoria: histórico de horário inválido bloqueia publicação', () => {
  assert.equal(
    publicationWindow([{ sent_at: 'inválido' }], Date.parse('2026-11-02T15:00:00Z')).allowed,
    false,
  );
});

test('auditoria: imagem local ou de domínio externo não pode ser buscada pelo transporte', () => {
  const input = {
    title: 'Cafeteira',
    productUrl: url,
    price: 100,
    affiliateUrl: 'https://meli.la/teste',
    affiliateConfirmed: true,
  };
  for (const imageUrl of [
    'http://127.0.0.1/private',
    'https://localhost/private',
    'https://evil.example/pixel',
  ])
    assert.throws(() => normalizeOfferInput({ ...input, imageUrl }), /invalid_image_url/);
});

test('auditoria: verificação final bloqueia mudança durante preflight assíncrono', async (t) => {
  const { store, policy } = scheduled(t);
  store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  let sends = 0;
  const worker = createQueueWorker({
    store,
    publisher: { send: async () => sends++ },
    preflight: async (job) => {
      const result = policy.preflight(job);
      store.db.prepare("UPDATE destination_groups SET enabled=0 WHERE id='123@g.us'").run();
      return result;
    },
    finalCheck: (j) => policy.preflight(j),
  });
  await worker.tick();
  assert.equal(sends, 0);
  assert.equal(store.listDeliveries()[0].state, 'cancelled');
});

test('auditoria: parar executor durante consulta aguarda encerramento e não inicia transporte', async (t) => {
  const { store } = scheduled(t);
  store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  let release,
    sends = 0;
  const gate = new Promise((resolve) => (release = resolve)),
    worker = createQueueWorker({
      store,
      publisher: { send: async () => sends++ },
      preflight: async () => {
        await gate;
        return { allowed: true };
      },
    });
  const tick = worker.tick(),
    stopped = worker.stop();
  release();
  await Promise.all([tick, stopped]);
  assert.equal(sends, 0);
  assert.equal(store.queueStats().queued, 1);
});

test('auditoria: dados novos não sobrescrevem observação mais recente', (t) => {
  const { platform, store, product, observation, now, setNow } = fixture(t);
  product({}, { productUrl: url });
  const start = now();
  setNow(start + 30000);
  product({ priceCents: 9000 }, { productUrl: url });
  const stale = platform.addJob('mercadolivre', 'product', { productUrl: url }, { topicId: 1 });
  platform.claimJob();
  assert.throws(
    () =>
      platform.completeJob(stale, {
        observation: observation(url, { observedAt: new Date(start).toISOString() }),
      }),
    /browser_import_stale/,
  );
  assert.equal(store.evidenceFor(store.listOffers()[0]).price_cents, 9000);
});

test('auditoria: atualizar tema descarta trabalhos antigos sem suspender a conta', (t) => {
  const { platform, store } = fixture(t);
  const id = platform.addJob('mercadolivre', 'product', { productUrl: url }, { topicId: 1 });
  platform.claimJob();
  platform.saveTopic({
    id: 1,
    name: 'Casa',
    keywords: ['novo'],
    stores: ['mercadolivre'],
    groupIds: ['123@g.us'],
    enabled: false,
  });
  platform.completeJob(id, { error: 'Resposta de trabalho cancelado' });
  assert.equal(store.listOffers().length, 0);
  assert.equal(platform.status().connections[0].state, 'ready');
});

test('auditoria: queda adicional de 10% permite nova oferta antes de 72 horas', (t) => {
  const { store, product, advance } = fixture(t);
  const offer = product({}, { productUrl: url });
  const d = store.enqueue(offer.id, '123@g.us');
  store.markSent(d.id, offer.id);
  advance(1000);
  product({ priceCents: 9000 }, { productUrl: url });
  const latest = store.listOffers()[0];
  assert.notEqual(latest.id, offer.id);
  assert.equal(latest.price_cents, 9000);
});

test('auditoria: atualizar leitura conserva cálculo de cupom da oferta', (t) => {
  const { store } = fixture(t);
  const offer = store.createOffer({
    title: 'Cafeteira',
    productUrl: url,
    price: 100,
    affiliateUrl: 'https://meli.la/teste',
    affiliateConfirmed: true,
    coupon: 'TESTE',
    couponRules: { type: 'percent', value: 10 },
  });
  const updated = store.updateCapturePrice(offer.id, {
    stage: 'product',
    available: true,
    stock_status: 'available',
    price_cents: 9000,
    observed_at: new Date().toISOString(),
  });
  assert.equal(updated.final_price_cents, 8100);
});

test('auditoria: paginação permite conferir e cancelar envios anteriores aos últimos 200', (t) => {
  const { store, offer } = scheduled(t);
  const insert = store.db.prepare(
    "INSERT INTO deliveries(offer_id,destination,state,attempts,next_attempt_at,scheduled_at,mode) VALUES(?,'456@g.us','queued',0,?,?,'automatic')",
  );
  const at = new Date().toISOString();
  for (let i = 0; i < 224; i++) insert.run(offer.id, at, at);
  let cursor = null,
    ids = [];
  do {
    const page = store.deliveryPage({ filter: 'active', before: cursor });
    ids.push(...page.deliveries.map((d) => d.id));
    cursor = page.pagination.nextCursor;
  } while (cursor);
  assert.equal(ids.length, 225);
  assert.equal(new Set(ids).size, 225);
  assert.equal(store.cancelDelivery(Math.min(...ids)).state, 'cancelled');
});

test('auditoria: suspender loja bloqueia transporte mesmo após leitura recente concluída', async (t) => {
  const { platform, store, policy, observation } = scheduled(t);
  let job = store.nextDelivery();
  assert.equal((await platform.preflight(job)).allowed, false);
  const refresh = platform.claimJob();
  platform.completeJob(refresh.id, { observation: observation(url) });
  job = store.nextDelivery();
  assert.equal((await platform.preflight(job)).allowed, true);
  platform.suspendStore('mercadolivre', 'Ferramenta afiliada indisponível');
  assert.equal((await platform.preflight(job)).allowed, false);
  assert.equal(policy.preflight(job).allowed, false);
  assert.equal(store.queueStats().queued, 1);
});

test('leitura expirada isolada falha só o trabalho; três seguidas suspendem a loja', (t) => {
  const { platform, store, now, setNow } = fixture(t);
  const state = () =>
    store.prepare("SELECT state FROM store_connections WHERE marketplace='mercadolivre'").get()
      .state;
  const expireOne = () => {
    const id = platform.addJob('mercadolivre', 'product', { productUrl: url + now() });
    platform.claimJob();
    setNow(now() + 181000);
    platform.expireJobs();
    return store.prepare('SELECT state FROM browser_jobs WHERE id=?').get(id).state;
  };
  assert.equal(expireOne(), 'failed');
  assert.equal(state(), 'ready');
  assert.equal(expireOne(), 'failed');
  assert.equal(state(), 'ready');
  assert.equal(expireOne(), 'failed');
  assert.equal(state(), 'attention');
});

test('resultado recebido zera a contagem de leituras expiradas', (t) => {
  const { platform, store, now, setNow } = fixture(t);
  const expireOne = () => {
    platform.addJob('mercadolivre', 'product', { productUrl: url + now() });
    platform.claimJob();
    setNow(now() + 181000);
    platform.expireJobs();
  };
  expireOne();
  expireOne();
  const id = platform.addJob('mercadolivre', 'search', { keyword: 'teste' });
  platform.claimJob();
  platform.completeJob(id, { urls: [] });
  expireOne();
  expireOne();
  assert.equal(
    store.prepare("SELECT state FROM store_connections WHERE marketplace='mercadolivre'").get()
      .state,
    'ready',
  );
});

test('leitura de atualização expirada é refeita sem exigir nova validação da loja', async (t) => {
  const { platform, store, now, setNow } = scheduled(t);
  const job = store.nextDelivery();
  await platform.preflight(job);
  const refresh = platform.claimJob();
  assert.equal(refresh.kind, 'refresh');
  setNow(now() + 181000);
  platform.expireJobs();
  await platform.preflight(store.nextDelivery());
  const retried = platform.claimJob();
  assert.equal(retried.kind, 'refresh');
  assert.notEqual(retried.id, refresh.id);
});

test('teste de conexão expirado mostra o motivo em vez de ficar validando', (t) => {
  const { platform, store, now, setNow } = fixture(t);
  store.prepare("UPDATE store_connections SET state='unconfigured'").run();
  platform.validateConnection('mercadolivre', url);
  platform.claimJob();
  setNow(now() + 181000);
  platform.expireJobs();
  const connection = platform.status().connections.find((c) => c.marketplace === 'mercadolivre');
  assert.equal(connection.state, 'attention');
  assert.match(connection.last_error, /3 minutos/);
});

test('conexão presa em validação sem teste ativo é liberada', (t) => {
  const { platform, store } = fixture(t);
  store
    .prepare("UPDATE store_connections SET state='validating' WHERE marketplace='mercadolivre'")
    .run();
  platform.claimJob();
  assert.equal(platform.status().connections[0].state, 'attention');
  platform.validateConnection('mercadolivre', url);
  platform.claimJob();
  assert.equal(platform.status().connections[0].state, 'validating');
});

test('regra do grupo alterada depois do agendamento bloqueia o envio no preflight', async (t) => {
  const { platform, store } = scheduled(t);
  // Price range narrowed directly in the database: no save hook runs, only the preflight.
  store.prepare("UPDATE destination_groups SET max_cents=5000 WHERE id='123@g.us'").run();
  const job = store.nextDelivery();
  const check = await platform.preflight(job);
  assert.equal(check.allowed, false);
  assert.equal(store.queueStats().queued, 0);
  assert.equal(store.listDeliveries()[0].last_error, check.reason);
});

test('envio espera a atualização de preço em andamento no navegador', async (t) => {
  const { platform, store } = scheduled(t);
  await platform.preflight(store.nextDelivery());
  assert.equal(platform.claimJob().kind, 'refresh');
  const check = await platform.preflight(store.nextDelivery());
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'Aguardando atualização pelo navegador');
  assert.equal(store.queueStats().queued, 1);
});
