import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/http/server.mjs';
import { fixture as operation, GROUPS } from './helpers.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const productUrl = 'https://produto.mercadolivre.com.br/MLB-987654321-cafeteira';

async function fixture(t) {
  const f = operation(t);
  f.store.setOperation(false);
  const publisher = {
    status: () => ({ state: 'connected', lastError: null }),
    qrDataUrl: async () => null,
    groups: async () => GROUPS,
    connect: async () => ({ state: 'connected' }),
  };
  const server = createServer({ store: f.store, publisher, root, platform: f.platform });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, data, headers = {}) =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
  return { ...f, server, base, post };
}

test('painel tem Operação, Envios e Configurações e não expõe fluxos removidos', async (t) => {
  const { base, post } = await fixture(t);
  const html = await (await fetch(base)).text();
  assert.match(html, /Operação/);
  assert.match(html, /Envios/);
  assert.match(html, /Configurações/);
  for (const text of ['Revisar lote', 'Adicionar oferta', 'Conferir captura', 'Pausar busca'])
    assert.equal(html.includes(text), false, text);
  for (const [method, route] of [
    ['GET', '/api/offers'],
    ['GET', '/api/state'],
    ['GET', '/api/platform'],
    ['GET', '/api/queue'],
    ['GET', '/api/browser-import/drafts'],
    ['GET', '/capture-protocol.js'],
    ['POST', '/api/offers'],
    ['POST', '/api/review/preview'],
    ['POST', '/api/review/approve'],
    ['POST', '/api/review/discard'],
    ['POST', '/api/browser-import/capture'],
    ['POST', '/api/offers/1/publish'],
    ['POST', '/api/whatsapp/destination'],
    ['POST', '/api/publication/pause'],
    ['POST', '/api/platform/search'],
    ['POST', '/api/platform/automatic'],
  ])
    assert.equal(
      (method === 'GET' ? await fetch(base + route) : await post(route, {})).status,
      404,
      route,
    );
  const download = await fetch(base + '/downloads/browser-extension.zip');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type'), /zip/);
});

test('um controle inicia e pausa a operação; origem externa e Host estranho são rejeitados', async (t) => {
  const { base, post, store } = await fixture(t);
  assert.equal(
    (await post('/api/operation', { active: true }, { origin: 'https://evil.example' })).status,
    403,
  );
  assert.equal(store.operationActive(), false);
  const hostStatus = await new Promise((resolve, reject) => {
    const req = http.get(base + '/api/view', { headers: { Host: 'evil.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  assert.equal(hostStatus, 403);
  assert.equal((await post('/api/operation', { active: 'yes' })).status, 400);
  assert.equal((await (await post('/api/operation', { active: true })).json()).active, true);
  let view = await (await fetch(base + '/api/view?section=operation')).json();
  assert.equal(view.platform.operationActive, true);
  assert.deepEqual(view.links, []);
  await post('/api/operation', { active: false });
  view = await (await fetch(base + '/api/view')).json();
  assert.equal(view.platform.operationActive, false);
  assert.equal((await fetch(base + '/../../.env')).status, 404);
});

test('link + tema vira leitura do navegador e aparece na operação; entradas inválidas não criam registros', async (t) => {
  const { base, post, store } = await fixture(t);
  let r = await post('/api/links', { productUrl, topicId: 1 });
  assert.equal(r.status, 202);
  const { jobId } = await r.json();
  const view = await (await fetch(base + '/api/view?section=operation')).json();
  assert.equal(view.links[0].id, jobId);
  assert.match(view.links[0].detail, /pausada/);
  for (const data of [
    { productUrl, topicId: 99 },
    { productUrl: 'https://example.com/produto', topicId: 1 },
    { productUrl: 'https://www.amazon.com.br/dp/B012345678', topicId: 1 },
    { productUrl: 12, topicId: 1 },
  ]) {
    r = await post('/api/links', data);
    assert.equal(r.status, 400, JSON.stringify(data));
    assert.ok((await r.json()).message);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM browser_jobs').get().n, 1);
  assert.equal(store.listDeliveries().length, 0);
});

test('JSON conserva acentos mesmo com caractere UTF-8 dividido entre chunks', async (t) => {
  const { base, platform } = await fixture(t);
  const name = 'Café da manhã';
  const data = Buffer.from(
    JSON.stringify({
      name,
      keywords: ['cafeteira'],
      stores: ['mercadolivre'],
      groupIds: ['123@g.us'],
    }),
  );
  const split = data.indexOf(Buffer.from('é')) + 1;
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      base + '/api/platform/topics',
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.write(data.subarray(0, split));
    setTimeout(() => req.end(data.subarray(split)), 20);
  });
  assert.equal(status, 200);
  assert.equal(platform.topics().at(-1).name, name);
});

test('ponte só aceita extensão pareada com token; grupos exigem grupo da conta', async (t) => {
  const { base, post } = await fixture(t);
  const paired = await (await post('/api/bridge/pair', { extensionId: 'a'.repeat(32) })).json();
  assert.equal(typeof paired.token, 'string');
  assert.equal((await fetch(base + '/api/bridge/jobs')).status, 403);
  assert.equal(
    (
      await fetch(base + '/api/bridge/jobs', {
        headers: {
          origin: 'chrome-extension://' + 'b'.repeat(32),
          authorization: `Bearer ${paired.token}`,
        },
      })
    ).status,
    403,
  );
  const authenticated = await fetch(base + '/api/bridge/jobs', {
    headers: {
      origin: 'chrome-extension://' + 'a'.repeat(32),
      authorization: `Bearer ${paired.token}`,
    },
  });
  assert.equal(authenticated.status, 200);
  assert.equal(
    authenticated.headers.get('access-control-allow-origin'),
    'chrome-extension://' + 'a'.repeat(32),
  );
  const view = await (await fetch(base + '/api/view?section=settings')).json();
  assert.equal(JSON.stringify(view).includes(paired.token), false);
  assert.equal((await post('/api/platform/groups', { id: '999@g.us' })).status, 400);
});

test('envio agendado pode ser cancelado pela API', async (t) => {
  const { post, store, platform, product } = await fixture(t);
  store.setOperation(true);
  product();
  platform.automation.tick();
  const [delivery] = store.listDeliveries();
  const r = await post(`/api/queue/${delivery.id}/cancel`, {});
  assert.equal((await r.json()).delivery.state, 'cancelled');
  assert.equal((await post(`/api/queue/${delivery.id}/cancel`, {})).status, 400);
  assert.equal(store.queueStats().sent, 0);
});

test('HTTP permite abrir o painel por link sem liberar API para outra origem', async (t) => {
  const { base } = await fixture(t);
  const request = (route, method = 'GET', mode = 'navigate', dest = 'document') =>
    new Promise((resolve, reject) => {
      const req = http.request(
        base + route,
        {
          method,
          headers: {
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': mode,
            'sec-fetch-dest': dest,
            Origin: 'https://example.org',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
  assert.equal(await request('/'), 200);
  assert.equal(await request('/api/view'), 403);
  assert.equal(await request('/api/operation', 'POST'), 403);
  assert.equal(await request('/', 'GET', 'cors', 'empty'), 403);
  assert.equal(await request('/', 'GET', 'navigate', 'iframe'), 403);
});

test('auditoria HTTP: corpo inválido ou grande demais é rejeitado sem erro interno', async (t) => {
  const { base, post, store } = await fixture(t);
  const bad = await fetch(base + '/api/operation', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  assert.equal(bad.status, 400);
  assert.equal(
    (await post('/api/operation', { active: true, padding: 'x'.repeat(150000) })).status,
    400,
  );
  assert.equal(store.operationActive(), false);
  const page = await fetch(base);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    (await fetch(base + '/api/view', { headers: { 'sec-fetch-site': 'cross-site' } })).status,
    403,
  );
  const paired = await (await post('/api/bridge/pair', { extensionId: 'a'.repeat(32) })).json();
  assert.equal(
    (
      await fetch(base + '/api/bridge/jobs', {
        headers: { authorization: 'Bearer ' + 'ç'.repeat(64) },
      })
    ).status,
    403,
  );
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      base + '/api/bridge/jobs',
      {
        method: 'OPTIONS',
        headers: { Host: 'evil.example', Origin: 'chrome-extension://' + 'a'.repeat(32) },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  assert.equal(typeof paired.token, 'string');
});

test('/api/health informa a pasta do banco', async (t) => {
  const { base, store } = await fixture(t);
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.dataDir, store.dataDir);
});

test('grupo aceita e devolve nichos, lojas, faixa, desconto e nota; nicho desconhecido é recusado', async (t) => {
  const { post } = await fixture(t);
  const body = {
    id: '123@g.us',
    niches: ['casa', 'pet'],
    stores: ['mercadolivre', 'amazon'],
    minCents: 500,
    maxCents: 90000,
    minDiscount: 30,
    minScore: 40,
  };
  const r = await post('/api/platform/groups', body);
  assert.equal(r.status, 200);
  const group = (await r.json()).groups.find((g) => g.id === '123@g.us');
  assert.deepEqual(group.niches, ['casa', 'pet']);
  assert.deepEqual(group.stores, ['mercadolivre', 'amazon']);
  assert.equal(group.min_cents, 500);
  assert.equal(group.max_cents, 90000);
  assert.equal(group.min_discount, 30);
  assert.equal(group.min_score, 40);
  assert.equal((await post('/api/platform/groups', { ...body, niches: ['nada'] })).status, 400);
});

test('fontes: lista, adiciona canal do Telegram desligado, liga e desliga; entradas inválidas dão 400', async (t) => {
  const { base, post } = await fixture(t);
  let r = await fetch(base + '/api/sources');
  const seeded = (await r.json()).sources;
  assert.ok(seeded.length > 0 && seeded.every((s) => s.enabled === false));
  r = await post('/api/sources', {
    kind: 'telegram',
    address: 'https://t.me/ofertascanal',
    niche: 'tech',
  });
  assert.equal(r.status, 200);
  const { source } = await r.json();
  assert.equal(source.enabled, false);
  assert.equal(source.address, 'ofertascanal');
  for (const data of [
    { kind: 'telegram', address: 'https://t.me/+convite' },
    { kind: 'telegram', address: 'ofertascanal' },
    { kind: 'telegram', address: 'outrocanal', niche: 'nada' },
    { kind: 'promobit', address: 'https://exemplo.com' },
  ]) {
    r = await post('/api/sources', data);
    assert.equal(r.status, 400, JSON.stringify(data));
    assert.ok((await r.json()).message);
  }
  assert.match(
    (await (await post('/api/sources', { kind: 'telegram', address: 't.me/+x' })).json()).message,
    /canal/i,
  );
  r = await post(`/api/sources/${source.id}`, { enabled: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).source.enabled, true);
  assert.equal((await post('/api/sources/9999', { enabled: true })).status, 400);
  assert.equal((await post(`/api/sources/${source.id}`, { enabled: 'sim' })).status, 400);
});

test('monitor: adiciona produto com preço alvo, lista e desliga sem apagar; entradas inválidas dão 400', async (t) => {
  const { base, post, store } = await fixture(t);
  const productUrl = 'https://produto.mercadolivre.com.br/MLB-999000111-fone';
  let r = await post('/api/monitors', { productUrl, targetCents: 5000 });
  assert.equal(r.status, 200);
  const { monitor } = await r.json();
  assert.equal(monitor.enabled, true);
  assert.equal(monitor.targetCents, 5000);
  for (const data of [
    { productUrl: 'https://exemplo.com/x', targetCents: 5000 },
    { productUrl, targetCents: 0 },
    { productUrl, targetCents: 'barato' },
  ]) {
    r = await post('/api/monitors', data);
    assert.equal(r.status, 400, JSON.stringify(data));
    assert.ok((await r.json()).message);
  }
  r = await fetch(base + '/api/monitors');
  assert.equal((await r.json()).monitors.length, 1);
  r = await fetch(`${base}/api/monitors/${monitor.id}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).monitor.enabled, false);
  assert.equal(store.prepare('SELECT enabled FROM price_monitors').get().enabled, 0);
  r = await fetch(`${base}/api/monitors/9999`, { method: 'DELETE' });
  assert.equal(r.status, 400);
});

test('configuração da API da Shopee nunca devolve o secret', async (t) => {
  const { base, post, platform } = await fixture(t);
  let r = await (await fetch(base + '/api/settings/shopee-api')).json();
  assert.deepEqual(r, { ok: true, configured: false, appId: '' });
  r = await (await post('/api/settings/shopee-api', { appId: 'APP1', secret: 'SEGREDO' })).json();
  assert.deepEqual(r, { ok: true, configured: true, appId: 'APP1' });
  const text = await (await fetch(base + '/api/settings/shopee-api')).text();
  assert.equal(text.includes('SEGREDO'), false);
  assert.equal(
    JSON.stringify(await (await fetch(base + '/api/view?section=settings')).json()).includes(
      'SEGREDO',
    ),
    false,
  );
  assert.equal(platform.shopeeApiCredentials().secret, 'SEGREDO');
  r = await (await fetch(base + '/api/settings/shopee-api', { method: 'DELETE' })).json();
  assert.deepEqual(r, { ok: true, configured: false, appId: '' });
});
