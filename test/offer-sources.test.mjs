import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture } from './helpers.mjs';
import { runMigrations } from '../src/infrastructure/platform-schema.mjs';
import { NICHES } from '../src/domain/niches.mjs';
import {
  readSource,
  resolveStoreLink,
  telegramChannel,
} from '../src/infrastructure/offer-sources.mjs';

const read = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const TELEGRAM = read('telegram-preview.html');
const PROMOBIT = read('promobit-category.html');

// A fake fetch: each entry maps a URL to { url?, status?, html }. `url` is where a followed
// redirect ends up.
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`sem rede em teste: ${url}`);
    return {
      ok: (route.status ?? 200) < 400,
      status: route.status ?? 200,
      url: route.url ?? url,
      text: async () => route.html ?? '',
    };
  };
  impl.calls = calls;
  return impl;
}

test('telegramChannel normalizes public channels and rejects invites', () => {
  for (const v of [
    'https://t.me/canal',
    '@canal',
    't.me/s/canal',
    'canal',
    'https://t.me/s/canal/123',
  ])
    assert.equal(telegramChannel(v), 'canal', v);
  for (const v of ['t.me/+abc', 'https://t.me/joinchat/abc', '', null, 'https://exemplo.com/canal'])
    assert.equal(telegramChannel(v), null, String(v));
});

test('readSource lists store links of a Telegram preview, newest first, at most 10', async () => {
  const fetchImpl = fakeFetch({ 'https://t.me/s/ofertasdecomputador': { html: TELEGRAM } });
  const links = await readSource(
    { kind: 'telegram', address: 'ofertasdecomputador' },
    { fetchImpl },
  );
  assert.equal(links.length, 10);
  assert.deepEqual(fetchImpl.calls, ['https://t.me/s/ofertasdecomputador']);
  for (const { url, postedAt } of links) {
    assert.match(url, /^https:\/\/(s\.shopee\.com\.br|link\.amazon|amzn\.to|meli\.la)\//);
    assert.ok(!Number.isNaN(Date.parse(postedAt)), postedAt);
  }
  const dates = links.map((l) => Date.parse(l.postedAt));
  assert.deepEqual(
    dates,
    [...dates].sort((a, b) => b - a),
  );
  assert.equal(new Set(links.map((l) => l.url)).size, 10);
  assert.ok(!links.some((l) => /nerdofertas|ofertou|t\.me/.test(l.url)));
});

test('readSource fails loudly on HTTP errors and invalid channels', async () => {
  const fetchImpl = fakeFetch({ 'https://t.me/s/canal': { status: 500 } });
  await assert.rejects(
    readSource({ kind: 'telegram', address: 'canal' }, { fetchImpl }),
    /HTTP 500/,
  );
  await assert.rejects(readSource({ kind: 'telegram', address: 't.me/+abc' }, { fetchImpl }));
});

test('resolveStoreLink follows Amazon shorteners and drops the affiliate tag', async () => {
  const fetchImpl = fakeFetch({
    'https://amzn.to/x': {
      url: 'https://www.amazon.com.br/Produto-Legal/dp/B0FGDKYGFS/ref=sr_1_1?tag=alguem-20&th=1',
    },
  });
  assert.equal(
    await resolveStoreLink('https://amzn.to/x', { fetchImpl }),
    'https://www.amazon.com.br/dp/B0FGDKYGFS',
  );
  assert.equal(
    await resolveStoreLink('https://www.amazon.com.br/gp/product/b0fgdkygfs?tag=x-20', {
      fetchImpl,
    }),
    'https://www.amazon.com.br/dp/B0FGDKYGFS',
  );
});

test('resolveStoreLink reads the featured product of an ML storefront', async () => {
  const showcase = `<script>{"cards":[{"id":"card-1","url":"https://www.mercadolivre.com.br/outro/p/MLB1"},
    {"id":"card-featured","url":"https:\\u002F\\u002Fwww.mercadolivre.com.br/fone-bom/p/MLB19617678?matt_tool=1"}]}</script>`;
  const fetchImpl = fakeFetch({
    'https://meli.la/abc': {
      url: 'https://www.mercadolivre.com.br/social/perfil?matt_tool=9&matt_word=x',
      html: showcase,
    },
    'https://www.mercadolivre.com.br/social/vazio': { html: '<script>{"id":"card-1"}</script>' },
  });
  assert.equal(
    await resolveStoreLink('https://meli.la/abc', { fetchImpl }),
    'https://www.mercadolivre.com.br/fone-bom/p/MLB19617678',
  );
  // Storefront without a featured card: does not guess.
  assert.equal(
    await resolveStoreLink('https://www.mercadolivre.com.br/social/vazio', { fetchImpl }),
    null,
  );
});

test('resolveStoreLink cleans Shopee and ML product links and refuses other hosts', async () => {
  const fetchImpl = fakeFetch({
    'https://s.shopee.com.br/AAA': {
      url: 'https://shopee.com.br/Fone-Gamer-i.123.456?uls_trackid=x&utm_source=an_1',
    },
    'https://s.shopee.com.br/BBB': { url: 'https://shopee.com.br/m/espaco-tecnologia?mmp_pid=1' },
  });
  assert.equal(
    await resolveStoreLink('https://s.shopee.com.br/AAA', { fetchImpl }),
    'https://shopee.com.br/Fone-Gamer-i.123.456',
  );
  assert.equal(await resolveStoreLink('https://s.shopee.com.br/BBB', { fetchImpl }), null);
  assert.equal(
    await resolveStoreLink(
      'https://produto.mercadolivre.com.br/MLB-123456789-fone-_JM?matt_word=a',
      {
        fetchImpl,
      },
    ),
    'https://produto.mercadolivre.com.br/MLB-123456789-fone-_JM',
  );
  const before = fetchImpl.calls.length;
  assert.equal(
    await resolveStoreLink('https://www.magazineluiza.com.br/x/p/1/', { fetchImpl }),
    null,
  );
  assert.equal(await resolveStoreLink('lixo', { fetchImpl }), null);
  assert.equal(fetchImpl.calls.length, before, 'link fora das lojas não abre rede');
  const failing = async () => {
    throw new Error('timeout');
  };
  assert.equal(await resolveStoreLink('https://amzn.to/z', { fetchImpl: failing }), null);
});

test('readSource resolves Promobit category offers through the redirect page', async () => {
  const ids = [...new Set([...PROMOBIT.matchAll(/"offerId":(\d+)/g)].map((m) => m[1]))];
  assert.ok(ids.length >= 10);
  const redirectPage = (target) =>
    `<script>function a(){ var _ = 3, s = Math.random(), l = '${target}'; __ = ''; }</script>`;
  const routes = {
    'https://www.promobit.com.br/promocoes/informatica/': { html: PROMOBIT },
  };
  // 1st: Amazon with Promobit's tag; 2nd: a store outside the three; 3rd: ML via storefront; rest: Amazon.
  routes[`https://www.promobit.com.br/Redirect/to/${ids[0]}/`] = {
    html: redirectPage('https://www.amazon.com.br/dp/B0FGDKYGFS?tag=promobit-d-20'),
  };
  routes[`https://www.promobit.com.br/Redirect/to/${ids[1]}/`] = {
    html: redirectPage('https://www.kabum.com.br/produto/1'),
  };
  routes[`https://www.promobit.com.br/Redirect/to/${ids[2]}/`] = {
    html: redirectPage('https://www.amazon.com.br/dp/B000000001'),
  };
  ids.slice(3, 10).forEach((id, i) => {
    routes[`https://www.promobit.com.br/Redirect/to/${id}/`] = {
      html: redirectPage(`https://www.amazon.com.br/dp/B00000001${i}`),
    };
  });
  const fetchImpl = fakeFetch(routes);
  const links = await readSource(
    { kind: 'promobit', address: 'https://www.promobit.com.br/promocoes/informatica/' },
    { fetchImpl },
  );
  assert.equal(links.length, 9);
  const urls = links.map((l) => l.url);
  assert.ok(urls.includes('https://www.amazon.com.br/dp/B0FGDKYGFS'));
  assert.ok(urls.includes('https://www.amazon.com.br/dp/B000000001'));
  assert.ok(links.every((l) => !l.url.includes('tag=') && !Number.isNaN(Date.parse(l.postedAt))));
  assert.equal(fetchImpl.calls.length, 11);
});

test('migration 10 seeds Promobit sources from the niches, disabled, and is idempotent', (t) => {
  const { store } = fixture(t);
  const rows = () => store.prepare('SELECT * FROM offer_sources ORDER BY id').all();
  const expected = NICHES.flatMap((n) => n.sources.map((s) => ({ ...s, niche: n.id })));
  assert.ok(expected.length > 0);
  assert.deepEqual(
    rows().map((r) => [r.kind, r.address, r.label, r.niche, r.enabled, r.last_error]),
    expected.map((s) => ['promobit', s.url, s.label, s.niche, 0, '']),
  );
  store.prepare('UPDATE offer_sources SET enabled=1 WHERE id=1').run();
  store.prepare('DELETE FROM schema_migrations WHERE version>=10').run();
  // Re-running the migration keeps the user's choice and adds nothing.
  runMigrations(store.db);
  assert.equal(rows().length, expected.length);
  assert.equal(rows()[0].enabled, 1);
});

test('readSource reports a blocked Promobit instead of returning an empty list', async () => {
  const ids = [...new Set([...PROMOBIT.matchAll(/"offerId":(\d+)/g)].map((m) => m[1]))];
  const routes = { 'https://www.promobit.com.br/c/': { html: PROMOBIT } };
  for (const id of ids) routes[`https://www.promobit.com.br/Redirect/to/${id}/`] = { status: 429 };
  const fetchImpl = fakeFetch(routes);
  await assert.rejects(
    readSource({ kind: 'promobit', address: 'https://www.promobit.com.br/c/' }, { fetchImpl }),
    /Promobit recusou a leitura \(429\)/,
  );
  assert.equal(fetchImpl.calls.length, 2, 'para no primeiro 429');
});

test('readSource keeps store links when other Promobit offers are not stores', async () => {
  const ids = [...new Set([...PROMOBIT.matchAll(/"offerId":(\d+)/g)].map((m) => m[1]))];
  const page = (l) => `<script>var l = '${l}';</script>`;
  const routes = { 'https://www.promobit.com.br/c/': { html: PROMOBIT } };
  for (const id of ids)
    routes[`https://www.promobit.com.br/Redirect/to/${id}/`] = {
      html: page('https://www.kabum.com.br/p/1'),
    };
  routes[`https://www.promobit.com.br/Redirect/to/${ids[0]}/`] = {
    html: page('https://www.amazon.com.br/dp/B0FGDKYGFS?tag=x'),
  };
  const links = await readSource(
    { kind: 'promobit', address: 'https://www.promobit.com.br/c/' },
    { fetchImpl: fakeFetch(routes) },
  );
  assert.equal(links.length, 1);
  assert.equal(links[0].url, 'https://www.amazon.com.br/dp/B0FGDKYGFS');
});

test('readSource takes the 10 newest Promobit offers by publication date', async () => {
  const html = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    .map(
      (n) =>
        `{"offerId":${n},"offerPublished":"2026-12-0${n < 10 ? n : 9}T${10 + (n % 10)}:00:00-0300"}`,
    )
    .join('');
  const fetchImpl = fakeFetch({ 'https://www.promobit.com.br/c/': { html } });
  await assert.rejects(
    readSource({ kind: 'promobit', address: 'https://www.promobit.com.br/c/' }, { fetchImpl }),
  );
  // First request after the page is the newest offer (id 9 day 09 at 19h; ties keep page order).
  assert.equal(fetchImpl.calls[1], 'https://www.promobit.com.br/Redirect/to/9/');
});

test('malformed links do not abort a read and Shopee landing pages become product URLs', async () => {
  assert.equal(
    await resolveStoreLink('https://www.amazon.com.br/dp/B0FGDKYGFS%zz?x=%', {
      fetchImpl: fakeFetch({}),
    }),
    'https://www.amazon.com.br/dp/B0FGDKYGFS',
  );
  const fetchImpl = fakeFetch({
    'https://s.shopee.com.br/AAA': {
      url: 'https://shopee.com.br/opaanlp/344381236/23293788558?__mobile__=1&utm_source=an_1',
    },
  });
  assert.equal(
    await resolveStoreLink('https://s.shopee.com.br/AAA', { fetchImpl }),
    'https://shopee.com.br/product/344381236/23293788558',
  );
  assert.equal(
    await resolveStoreLink('https://shopee.com.br/Fone%20Gamer-i.1.2%', { fetchImpl }),
    'https://shopee.com.br/Fone%20Gamer-i.1.2',
  );
  const links = await readSource(
    { kind: 'telegram', address: 'canal' },
    {
      fetchImpl: fakeFetch({
        'https://t.me/s/canal': {
          html: '<div class="tgme_widget_message_wrap" data-post="canal/5"><div class="tgme_widget_message_text js-message_text"><a href="https://www.amazon.com.br/dp/B0FGDKYGFS%zz">a</a></div><time datetime="2026-12-07T10:00:00+00:00"></time>',
        },
      }),
    },
  );
  assert.equal(links.length, 1);
});

test('readSource reports Promobit 429 even after earlier non-store offers', async () => {
  const html = [1, 2, 3]
    .map((n) => `{"offerId":${n},"offerPublished":"2026-12-0${n}T10:00:00-0300"}`)
    .join('');
  const routes = {
    'https://www.promobit.com.br/c/': { html },
    // Newest first: 3 is not a store, 2 is blocked.
    'https://www.promobit.com.br/Redirect/to/3/': {
      html: "<script>var l = 'https://www.kabum.com.br/p/1';</script>",
    },
    'https://www.promobit.com.br/Redirect/to/2/': { status: 429 },
  };
  await assert.rejects(
    readSource(
      { kind: 'promobit', address: 'https://www.promobit.com.br/c/' },
      { fetchImpl: fakeFetch(routes) },
    ),
    /Promobit recusou a leitura \(429\)/,
  );
});
