import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/infrastructure/repository.mjs';
import { createQueueWorker } from '../src/jobs/queue.mjs';
import { snapshotFromDocument } from '../src/shared/market-parser.mjs';
import { captureStock } from '../src/shared/capture-contract.mjs';
import { RULES } from '../src/domain/rules.mjs';
import { fixture } from './helpers.mjs';
import { SCHEMA_VERSION } from '../src/infrastructure/platform-schema.mjs';

// Schedules one automatic delivery and makes it due for the wall-clock queue.
function scheduled(t) {
  const f = fixture(t);
  const offer = f.product();
  f.platform.automation.tick();
  f.store
    .prepare("UPDATE deliveries SET scheduled_at='2020-01-01',next_attempt_at='2020-01-01'")
    .run();
  return { ...f, offer };
}

test('executor exige política; preço que envelhece na fila não chega ao transporte', async (t) => {
  assert.throws(
    () => createQueueWorker({ store: {}, publisher: {} }),
    /publication_policy_required/,
  );
  const { store, policy, advance } = scheduled(t);
  advance(RULES.freshnessMs + 1);
  let sends = 0;
  const worker = createQueueWorker({
    store,
    publisher: { send: async () => sends++ },
    preflight: (job) => policy.preflight(job),
  });
  await worker.tick();
  assert.equal(sends, 0);
  assert.equal(store.listDeliveries()[0].state, 'queued');
  assert.match(store.listDeliveries()[0].last_error, /Preço antigo/);
});

test('pausa durante revalidação impede início do transporte', async (t) => {
  const { store, policy } = scheduled(t);
  let sends = 0;
  const worker = createQueueWorker({
    store,
    publisher: { send: async () => sends++ },
    preflight: async (job) => {
      const result = policy.preflight(job);
      store.setOperation(false);
      return result;
    },
  });
  await worker.tick();
  assert.equal(sends, 0);
  assert.equal(store.listDeliveries()[0].state, 'queued');
});

test('reinício preserva oferta, entrega agendada, grupo e mensagem', (t) => {
  const { store } = scheduled(t);
  const job = store.listDeliveries()[0];
  // A second connection simulates startup against the persisted database.
  const restarted = new Store({ dataDir: store.dataDir });
  try {
    const saved = restarted.listDeliveries()[0];
    assert.equal(saved.id, job.id);
    assert.equal(saved.approved_message, job.approved_message);
    assert.equal(saved.state, 'queued');
    assert.equal(restarted.operationActive(), true);
    assert.equal(
      restarted.prepare('SELECT enabled FROM destination_groups WHERE id=?').get('123@g.us')
        .enabled,
      1,
    );
    assert.equal(
      restarted.db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,
      SCHEMA_VERSION,
    );
    assert.equal(restarted.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    restarted.close();
  }
});

test('falha de preparação anterior ao transporte permite tentativa segura sem marcar resultado incerto', async (t) => {
  const { store, policy } = scheduled(t);
  store.messageFor = () => {
    throw new Error('message_preparation_failed');
  };
  let sends = 0;
  const worker = createQueueWorker({
    store,
    publisher: { send: async () => sends++ },
    preflight: (job) => policy.preflight(job),
    logger: { error() {} },
  });
  await worker.tick();
  assert.equal(sends, 0);
  assert.equal(store.listDeliveries()[0].state, 'queued');
  assert.equal(store.listDeliveries()[0].attempts, 1);
});

test('estoque distingue disponível, indisponível e desconhecido sem inventar falta de estoque', () => {
  const row = (available, stock_status) => ({ stage: 'product', available, stock_status });
  assert.equal(captureStock(row(1, 'available')), 'available');
  assert.equal(captureStock(row(0, 'unavailable')), 'unavailable');
  assert.equal(captureStock(row(0, 'unknown')), 'unknown');
  assert.equal(captureStock(row(0, null)), 'unknown');
  assert.equal(captureStock({ ...row(1, 'available'), stage: 'card' }), 'unknown');
  assert.equal(captureStock(undefined), 'unknown');
});

test('parser só afirma indisponibilidade quando observou evidência explícita', () => {
  const url = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';
  const doc = {
    url,
    identityIds: [],
    schemas: [],
    title: 'Cafeteira',
    prices: [{ currency: 'R$', fraction: '69', cents: '90' }],
    priceContext: '',
    hasVariants: false,
    variants: [],
    variationId: '',
    stock: false,
    buyEnabled: true,
    image: '',
  };
  const now = Date.parse('2026-11-02T15:00:00Z');
  assert.equal(snapshotFromDocument(doc, url, now).stockStatus, 'unknown');
  assert.equal(
    snapshotFromDocument({ ...doc, stockUnavailable: true }, url, now).stockStatus,
    'unavailable',
  );
  assert.equal(snapshotFromDocument({ ...doc, stock: true }, url, now).stockStatus, 'available');
});

test('URL observada com tracking diferente mantém a identidade do produto', (t) => {
  const { platform, policy, store, product, complete } = fixture(t);
  const url = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';
  const offer = product({}, { productUrl: url });
  assert.equal(policy.ready(offer, '123@g.us').allowed, true);
  platform.addJob('mercadolivre', 'product', { productUrl: url }, { topicId: 1 });
  complete({ productUrl: url + '?tracking=changed' });
  assert.equal(policy.ready(store.getOffer(offer.id), '123@g.us').allowed, true);
  platform.addJob('mercadolivre', 'product', { productUrl: url }, { topicId: 1 });
  assert.throws(
    () => complete({ productUrl: url.replace('123456789', '987654321') }),
    /product_marketplace_mismatch/,
  );
});
