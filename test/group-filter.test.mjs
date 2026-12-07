import test from 'node:test';
import assert from 'node:assert/strict';
import { groupDiscardReason } from '../src/domain/group-filter.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/infrastructure/repository.mjs';
import { checkAutomaticDelivery } from '../src/domain/automatic.mjs';
import { fixture } from './helpers.mjs';

const group = (extra = {}) => ({
  niches: '[]',
  stores: '["mercadolivre","amazon","shopee"]',
  min_cents: 0,
  max_cents: null,
  min_discount: 20,
  min_score: 0,
  ...extra,
});
const offer = (extra = {}) => ({
  title: 'Air fryer 4L digital',
  marketplace: 'mercadolivre',
  price_cents: 10000,
  old_price_cents: 20000,
  final_price_cents: null,
  niches: '["casa"]',
  score: 80,
  ...extra,
});

test('oferta que passa em tudo não tem motivo de descarte', () => {
  assert.equal(groupDiscardReason(group(), offer()), null);
});
test('nicho fora do grupo descarta; grupo sem nichos aceita qualquer um', () => {
  assert.equal(
    groupDiscardReason(group({ niches: '["tech"]' }), offer()),
    'Fora do nicho do grupo',
  );
  assert.equal(groupDiscardReason(group({ niches: '["casa"]' }), offer()), null);
  assert.equal(groupDiscardReason(group({ niches: '[]' }), offer({ niches: '["tech"]' })), null);
});
test('loja e faixa de preço do grupo', () => {
  assert.equal(groupDiscardReason(group({ stores: '["amazon"]' }), offer()), 'Loja fora do grupo');
  assert.match(
    groupDiscardReason(group({ min_cents: 20000 }), offer()),
    /^Preço R\$\s100,00 fora da faixa do grupo$/,
  );
  assert.match(groupDiscardReason(group({ max_cents: 5000 }), offer()), /fora da faixa do grupo/);
});
test('desconto usa o preço final e nota mínima barra ofertas fracas', () => {
  assert.equal(
    groupDiscardReason(group(), offer({ old_price_cents: 11000 })),
    'Desconto 9% (mínimo 20%)',
  );
  assert.equal(
    groupDiscardReason(group(), offer({ price_cents: 11000, final_price_cents: 10000 })),
    null,
  );
  assert.equal(
    groupDiscardReason(group(), offer({ old_price_cents: null })),
    'Desconto 0% (mínimo 20%)',
  );
  assert.equal(
    groupDiscardReason(group({ min_score: 50 }), offer({ score: 30 })),
    'Nota 30 (mínimo 50)',
  );
});
test('oferta antiga (nota 0, detalhe vazio) tem a nota calculada na hora', () => {
  const reason = groupDiscardReason(
    group({ min_score: 99 }),
    offer({ score: 0, score_detail: '{}', niches: '[]', image_url: '' }),
  );
  assert.match(reason, /^Nota [1-9]\d* \(mínimo 99\)$/);
  assert.equal(
    groupDiscardReason(group({ min_score: 50 }), offer({ score: 80, score_detail: '{}' })),
    null,
  );
});
test('oferta sem nota guardada tem a nota calculada na hora', () => {
  const reason = groupDiscardReason(
    group({ min_score: 99 }),
    offer({ score: null, niches: '[]', image_url: '' }),
  );
  assert.match(reason, /^Nota \d+ \(mínimo 99\)$/);
});

// Migration 9 and the group filters in the running platform.
const GROUP_COLUMNS = ['niches', 'stores', 'min_cents', 'max_cents', 'min_discount', 'min_score'];
function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-group-'));
  let store = new Store({ dataDir: dir });
  try {
    return fn(store, () => {
      store.close();
      store = new Store({ dataDir: dir });
      return store;
    });
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// Back to the schema before version 9.
function downgrade(store) {
  for (const c of GROUP_COLUMNS)
    store.prepare(`ALTER TABLE destination_groups DROP COLUMN ${c}`).run();
  store.prepare('ALTER TABLE offers DROP COLUMN niches').run();
  store.prepare('DELETE FROM schema_migrations WHERE version=9').run();
}
const addTopic = (store, t) =>
  store
    .prepare(
      'INSERT INTO topics(name,keywords,min_cents,max_cents,stores,group_ids) VALUES(?,?,?,?,?,?)',
    )
    .run(
      't',
      JSON.stringify(t.keywords),
      t.min_cents,
      t.max_cents,
      JSON.stringify(t.stores),
      JSON.stringify(t.group_ids),
    );

test('migração 9 leva faixa e lojas do tema para o grupo e mantém o tema', () =>
  withStore((store, reopen) => {
    store.prepare("INSERT INTO destination_groups(id,name) VALUES('g1','G1'),('g2','G2')").run();
    addTopic(store, {
      keywords: ['air fryer'],
      min_cents: 5000,
      max_cents: null,
      stores: ['mercadolivre', 'amazon'],
      group_ids: ['g1'],
    });
    downgrade(store);
    const migrated = reopen();
    const g1 = migrated.prepare("SELECT * FROM destination_groups WHERE id='g1'").get();
    assert.equal(g1.min_cents, 5000);
    assert.equal(g1.max_cents, null);
    assert.deepEqual(JSON.parse(g1.stores), ['mercadolivre', 'amazon']);
    assert.equal(g1.min_discount, 20);
    assert.ok(JSON.parse(g1.niches).includes('casa'));
    const g2 = migrated.prepare("SELECT * FROM destination_groups WHERE id='g2'").get();
    assert.deepEqual(JSON.parse(g2.stores), ['mercadolivre', 'amazon', 'shopee']);
    assert.equal(g2.niches, '[]');
    assert.equal(migrated.prepare('SELECT count(*) AS n FROM topics').get().n, 1);
  }));

test('migração 9: tema sem palavra classificável deixa o grupo sem nicho', () =>
  withStore((store, reopen) => {
    store.prepare("INSERT INTO destination_groups(id,name) VALUES('g1','G1')").run();
    addTopic(store, {
      keywords: ['zzqx wvut'],
      min_cents: 0,
      max_cents: null,
      stores: ['amazon'],
      group_ids: ['g1'],
    });
    downgrade(store);
    const g1 = reopen().prepare("SELECT niches FROM destination_groups WHERE id='g1'").get();
    assert.equal(g1.niches, '[]');
  }));

test('migração 9 com dois temas no grupo usa a faixa mais larga e a união das lojas', () =>
  withStore((store, reopen) => {
    store.prepare("INSERT INTO destination_groups(id,name) VALUES('g1','G1')").run();
    addTopic(store, {
      keywords: ['a'],
      min_cents: 5000,
      max_cents: 9000,
      stores: ['amazon'],
      group_ids: ['g1'],
    });
    addTopic(store, {
      keywords: ['b'],
      min_cents: 2000,
      max_cents: 30000,
      stores: ['shopee'],
      group_ids: ['g1'],
    });
    downgrade(store);
    const g1 = reopen().prepare("SELECT * FROM destination_groups WHERE id='g1'").get();
    assert.equal(g1.min_cents, 2000);
    assert.equal(g1.max_cents, 30000);
    assert.deepEqual(JSON.parse(g1.stores), ['amazon', 'shopee']);
  }));

test('migração 9 repetida não falha nem desfaz o que o usuário escolheu', () =>
  withStore((store, reopen) => {
    store
      .prepare("INSERT INTO destination_groups(id,name,min_discount) VALUES('g1','G1',35)")
      .run();
    store.prepare("UPDATE destination_groups SET niches='[\"moda\"]' WHERE id='g1'").run();
    addTopic(store, {
      keywords: ['air fryer'],
      min_cents: 0,
      max_cents: null,
      stores: ['amazon'],
      group_ids: ['g1'],
    });
    store.prepare('DELETE FROM schema_migrations WHERE version=9').run();
    const again = reopen();
    assert.equal(
      again.prepare("SELECT niches FROM destination_groups WHERE id='g1'").get().niches,
      '["moda"]',
    );
    assert.equal(
      again.prepare("SELECT min_discount FROM destination_groups WHERE id='g1'").get().min_discount,
      35,
    );
    assert.ok(again.prepare('SELECT 1 FROM schema_migrations WHERE version=9').get());
  }));

test('oferta nasce com nichos e nota; entrega não exige tema nem palavra do tema no título', (t) => {
  const { store, platform, product } = fixture(t);
  const offer = product({ title: 'Cafeteira italiana', oldPriceCents: 15000 });
  assert.deepEqual(JSON.parse(offer.niches), ['casa']);
  assert.ok(offer.score > 0);
  store.prepare('DELETE FROM offer_topics').run();
  assert.deepEqual(checkAutomaticDelivery(store, offer, '123@g.us'), { allowed: true, reason: '' });
  const other = product({ title: 'Jarra elétrica inox 1,8L' });
  platform.automation.tick();
  assert.equal(store.listDeliveries().length, 1);
  assert.ok(other);
});

test('motivo do grupo aparece na leitura e no status; grupo guarda e valida seus filtros', (t) => {
  const { store, platform, product } = fixture(t);
  platform.saveGroup({ id: '123@g.us', minDiscount: 30, minScore: 40 }, platform.groups());
  const group = platform.groups().find((g) => g.id === '123@g.us');
  assert.equal(group.min_discount, 30);
  assert.equal(group.min_score, 40);
  assert.deepEqual(group.stores, ['mercadolivre']);
  assert.throws(
    () => platform.saveGroup({ id: '123@g.us', niches: ['nada'] }, platform.groups()),
    /invalid_request/,
  );
  assert.throws(
    () => platform.saveGroup({ id: '123@g.us', stores: [] }, platform.groups()),
    /invalid_request/,
  );
  product({ oldPriceCents: 11000 });
  const [read] = platform.audit({ filter: 'discarded' }).reads;
  assert.match(read.reason, /Desconto 9% \(mínimo 30%\)/);
  const offer = store.listOffers()[0];
  assert.match(platform.offerStatus(offer, platform.statusContext()).detail, /Desconto 9%/);
});

test('migração 9 também leva a faixa de temas desligados', () =>
  withStore((store, reopen) => {
    store.prepare("INSERT INTO destination_groups(id,name) VALUES('g1','G1')").run();
    addTopic(store, {
      keywords: ['a'],
      min_cents: 5000,
      max_cents: null,
      stores: ['amazon'],
      group_ids: ['g1'],
    });
    store.prepare('UPDATE topics SET enabled=0').run();
    downgrade(store);
    const g1 = reopen().prepare("SELECT * FROM destination_groups WHERE id='g1'").get();
    assert.equal(g1.min_cents, 5000);
    assert.deepEqual(JSON.parse(g1.stores), ['amazon']);
  }));
