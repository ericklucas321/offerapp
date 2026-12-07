import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/infrastructure/repository.mjs';
import { Platform } from '../src/application/platform.mjs';
import { PublicationPolicy } from '../src/domain/publication.mjs';

export const GROUPS = [
  { id: '123@g.us', name: 'Teste' },
  { id: '456@g.us', name: 'Outro' },
];

// A configured operation: two enabled groups, one topic for the first group, Mercado Livre
// validated, the extension connected and the operation started.
export function fixture(t, { now: start = Date.parse('2026-11-02T15:00:00Z') } = {}) {
  let now = start,
    connected = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-test-'));
  const store = new Store({ dataDir: dir });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const policy = new PublicationPolicy({ store, now: () => now });
  const platform = new Platform({
    store,
    policy,
    now: () => now,
    publisherReady: () => connected,
  });
  // The first group takes the Mercado Livre offers; the second takes only Amazon until a test opens it.
  GROUPS.forEach((g, i) =>
    platform.saveGroup(
      {
        ...g,
        intervalMinutes: 5,
        minDiscount: 0,
        stores: i ? ['amazon'] : ['mercadolivre'],
        minCents: 100,
        maxCents: 20000,
      },
      GROUPS,
    ),
  );
  platform.saveTopic({
    name: 'Casa',
    keywords: ['cafeteira'],
    stores: ['mercadolivre'],
    groupIds: ['123@g.us'],
    minCents: 100,
    maxCents: 20000,
  });
  store.setOperation(true);
  store.setSetting('bridge_last_seen', String(now));
  store
    .prepare("UPDATE store_connections SET state='ready' WHERE marketplace='mercadolivre'")
    .run();
  let seq = 0;
  const observation = (productUrl, overrides = {}) => ({
    title: 'Cafeteira italiana',
    productUrl,
    priceCents: 10000,
    stockStatus: 'available',
    priceCondition: 'Pix',
    observedAt: new Date(now).toISOString(),
    affiliateUrl: 'https://meli.la/teste',
    affiliateObserved: true,
    ...overrides,
  });
  // Runs the next pending browser job with an observation, as the extension would.
  const complete = (overrides = {}) => {
    const job = platform.claimJob();
    assert.ok(job, 'expected a pending browser job');
    platform.completeJob(job.id, { observation: observation(job.payload.productUrl, overrides) });
    return job;
  };
  // A product found by the topic search and read by the browser.
  const product = (overrides = {}, { topicId = 1, productUrl } = {}) => {
    const url =
      productUrl || `https://produto.mercadolivre.com.br/MLB-${123456780 + ++seq}-cafeteira`;
    const id = platform.addJob('mercadolivre', 'product', { productUrl: url }, { topicId });
    const job = complete(overrides);
    assert.equal(job.id, id);
    return store.listOffers()[0];
  };
  return {
    store,
    platform,
    policy,
    product,
    complete,
    observation,
    now: () => now,
    setNow: (value) => {
      now = value;
      store.setSetting('bridge_last_seen', String(now));
    },
    advance: (ms) => {
      now += ms;
      store.setSetting('bridge_last_seen', String(now));
    },
    offline: () => {
      connected = false;
    },
  };
}
