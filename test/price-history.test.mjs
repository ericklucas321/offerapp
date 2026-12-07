import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
import { runMigrations } from '../src/infrastructure/platform-schema.mjs';
import { money } from '../src/domain/messages.mjs';
import { offerScore } from '../src/domain/group-filter.mjs';

const URL1 = 'https://produto.mercadolivre.com.br/MLB-555000111-cafeteira';
const history = (store) => store.prepare('SELECT * FROM price_history ORDER BY id').all();

test('every product, refresh and validate observation writes a price_history row', async (t) => {
  const f = fixture(t);
  f.platform.addJob('mercadolivre', 'product', { productUrl: URL1 }, { topicId: 1 });
  f.complete({ priceCents: 9000 });
  f.advance(1000);
  f.platform.addJob('mercadolivre', 'validate', { productUrl: URL1 });
  f.complete({ priceCents: 9100 });
  const rows = history(f.store);
  assert.deepEqual(
    rows.map((r) => r.price_cents),
    [9000, 9100],
  );
  assert.equal(rows[0].marketplace, 'mercadolivre');
  assert.equal(rows[0].product_key, 'MLB555000111');
  // A refresh before sending, as the publication flow queues it.
  f.platform.automation.tick();
  f.advance(1000);
  await f.platform.preflight(f.store.nextDelivery());
  const refresh = f.platform.claimJob();
  assert.equal(refresh.kind, 'refresh');
  f.platform.completeJob(refresh.id, {
    observation: f.observation(refresh.payload.productUrl, { priceCents: 9000 }),
  });
  assert.equal(history(f.store).length, 3);
});

test('lowestPrice reports the history minimum and its count', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.store.lowestPrice('mercadolivre', 'MLB555000111', ''), {
    lowest: null,
    count: 0,
  });
  f.platform.addJob('mercadolivre', 'product', { productUrl: URL1 }, { topicId: 1 });
  f.complete({ priceCents: 9000 });
  assert.deepEqual(f.store.lowestPrice('mercadolivre', 'MLB555000111', ''), {
    lowest: 9000,
    count: 1,
  });
});

test('"Menor preço" scores 10 only with 2+ records and price at or below the minimum', (t) => {
  const f = fixture(t);
  const read = (priceCents) => {
    f.advance(1000);
    f.platform.addJob('mercadolivre', 'product', { productUrl: URL1 }, { topicId: 1 });
    f.complete({ priceCents });
    return f.store.listOffers()[0];
  };
  const one = read(9000);
  assert.equal(f.store.lowestPrice('mercadolivre', 'MLB555000111', '').count, 1);
  const base = one.score;
  assert.ok(base > 0);
  assert.equal(read(9000).score, base + 10);
  const higher = read(9500);
  assert.equal(higher.price_cents, 9500);
  assert.equal(higher.score, base);
});

test('the stored score and the group filter agree on "Menor preço"', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 2; i++) {
    f.advance(1000);
    f.platform.addJob('mercadolivre', 'product', { productUrl: URL1 }, { topicId: 1 });
    f.complete({ priceCents: 9000 });
  }
  const offer = f.store.listOffers()[0];
  assert.equal(offerScore(offer), offer.score);
  // An offer from before scores existed has no history either, so the fallback is "no mark".
  assert.equal(offerScore({ ...offer, score: null }), offer.score - 10);
});

const monitorUrl = 'https://produto.mercadolivre.com.br/MLB-777000222-fone';

test('monitor above target: no offer, reason says so, last price saved', (t) => {
  const f = fixture(t);
  const m = f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  f.platform.tick();
  const job = f.complete({ priceCents: 5200 });
  assert.equal(job.payload.monitorId, m.id);
  assert.equal(f.store.listOffers().length, 0);
  const read = f.store.readForJob(job.id);
  assert.equal(read.reason, `Monitor: ${money(5200)} acima do alvo ${money(5000)}`);
  assert.equal(read.decision, 'discarded');
  const row = f.platform.monitors()[0];
  assert.equal(row.lastPriceCents, 5200);
  assert.equal(row.lowestPriceCents, 5200);
  assert.ok(row.lastCheckedAt);
});

test('monitor at or below target and available creates the offer', (t) => {
  const f = fixture(t);
  f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  f.platform.tick();
  const job = f.complete({ priceCents: 4900 });
  const offers = f.store.listOffers();
  assert.equal(offers.length, 1);
  assert.equal(offers[0].price_cents, 4900);
  assert.equal(f.store.readForJob(job.id).decision, 'offer');
  assert.equal(f.platform.monitors()[0].lastPriceCents, 4900);
});

test('monitor hit still goes through the group filters', (t) => {
  const f = fixture(t);
  f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  f.platform.tick();
  // The group takes 100..20000 cents; 50 cents is a hit on the target but out of the range.
  const job = f.complete({ priceCents: 50 });
  assert.equal(f.store.readForJob(job.id).decision, 'discarded');
  assert.match(f.store.readForJob(job.id).reason, /fora da faixa/);
});

test('monitor with unavailable stock does not create an offer', (t) => {
  const f = fixture(t);
  f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  f.platform.tick();
  f.complete({ priceCents: 4000, stockStatus: 'unavailable' });
  assert.equal(f.store.listOffers().length, 0);
});

test('tick queues monitor jobs only for enabled monitors checked over 6 h ago, 12 at most', (t) => {
  const f = fixture(t);
  const ids = [];
  for (let i = 0; i < 15; i++)
    ids.push(
      f.platform.addMonitor({
        productUrl: `https://produto.mercadolivre.com.br/MLB-8000000${String(i).padStart(2, '0')}-x`,
        targetCents: 5000,
      }).id,
    );
  f.platform.disableMonitor(ids[14]);
  const monitorJobs = () =>
    f.store
      .prepare("SELECT * FROM browser_jobs WHERE json_extract(payload,'$.monitorId') IS NOT NULL")
      .all();
  f.platform.tick();
  assert.equal(monitorJobs().length, 12);
  assert.ok(monitorJobs().every((j) => j.kind === 'product'));
  f.platform.tick(true);
  // The two left are queued; the disabled one never is; nobody twice.
  assert.equal(monitorJobs().length, 14);
  assert.equal(new Set(monitorJobs().map((j) => JSON.parse(j.payload).monitorId)).size, 14);
  // Checked one hour ago: waits. Checked over 6 h ago: queued again.
  f.store.prepare("UPDATE browser_jobs SET state='done'").run();
  const checked = (ms) =>
    f.store
      .prepare('UPDATE price_monitors SET last_checked_at=?')
      .run(new Date(f.now() - ms).toISOString());
  checked(3600000);
  f.platform.tick(true);
  assert.equal(monitorJobs().length, 14);
  f.advance(7 * 3600000);
  f.platform.tick(true);
  assert.equal(monitorJobs().length, 26);
});

test('addMonitor validates the product and target; disableMonitor keeps the row', (t) => {
  const f = fixture(t);
  assert.throws(
    () => f.platform.addMonitor({ productUrl: 'https://exemplo.com/x', targetCents: 5000 }),
    /invalid_url/,
  );
  for (const targetCents of [0, -1, 1.5, '50', null])
    assert.throws(
      () => f.platform.addMonitor({ productUrl: monitorUrl, targetCents }),
      /invalid_target/,
    );
  const m = f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  assert.equal(f.platform.disableMonitor(m.id).enabled, false);
  assert.equal(f.store.prepare('SELECT count(*) n FROM price_monitors').get().n, 1);
  assert.throws(() => f.platform.disableMonitor(999), /monitor_not_found/);
});

test('migration 11 re-runs without error', (t) => {
  const f = fixture(t);
  runMigrations(f.store.db);
  assert.equal(f.store.prepare('SELECT count(*) n FROM price_monitors').get().n, 0);
});

test('re-adding a monitor updates the target and reactivates it, keeping the id', (t) => {
  const f = fixture(t);
  const m = f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  assert.equal(
    f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 4000 }).targetCents,
    4000,
  );
  f.platform.disableMonitor(m.id);
  const again = f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 3000 });
  assert.equal(again.id, m.id);
  assert.equal(again.enabled, true);
  assert.equal(again.targetCents, 3000);
  assert.equal(f.store.prepare('SELECT count(*) n FROM price_monitors').get().n, 1);
});

test('history price equals the offer price when a price condition is set', (t) => {
  const f = fixture(t);
  f.platform.addJob('mercadolivre', 'product', { productUrl: URL1 }, { topicId: 1 });
  f.complete({ priceCents: 9000, priceCondition: 'Pix com 10% off' });
  const offer = f.store.listOffers()[0];
  assert.equal(history(f.store)[0].price_cents, offer.price_cents);
});

test('monitor lowest price is per variant of the last read', (t) => {
  const f = fixture(t);
  f.platform.addMonitor({ productUrl: monitorUrl, targetCents: 5000 });
  const now = new Date(f.now()).toISOString();
  const ins = f.store.prepare(
    'INSERT INTO price_history(observed_at,marketplace,product_key,variant,price_cents) VALUES(?,?,?,?,?)',
  );
  ins.run(now, 'mercadolivre', 'MLB777000222', 'azul', 3000);
  ins.run(new Date(f.now() + 1000).toISOString(), 'mercadolivre', 'MLB777000222', 'preto', 4500);
  assert.equal(f.platform.monitors()[0].lowestPriceCents, 4500);
});
