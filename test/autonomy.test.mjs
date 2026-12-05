import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';

const url = (n) => `https://produto.mercadolivre.com.br/MLB-${223456780 + n}-cafeteira`;
const connection = (platform) =>
  platform.status().connections.find((c) => c.marketplace === 'mercadolivre');
const failNext = (platform, n, error, code, steps) => {
  platform.addJob('mercadolivre', 'product', { productUrl: url(n) }, { topicId: 1 });
  const job = platform.claimJob();
  platform.completeJob(job.id, { error, code, ...(steps ? { steps } : {}) });
  return job;
};

test('página que não abre falha só o produto, sem suspender a loja nem cancelar os outros', (t) => {
  const { platform } = fixture(t);
  platform.addJob('mercadolivre', 'product', { productUrl: url(1) }, { topicId: 1 });
  platform.addJob('mercadolivre', 'product', { productUrl: url(2) }, { topicId: 1 });
  const job = platform.claimJob();
  platform.completeJob(job.id, { error: 'A página demorou', code: 'page_timeout' });
  assert.equal(connection(platform).state, 'ready');
  assert.equal(platform.claimJob().payload.productUrl, url(2));
});

test('falha sem código conhecido continua suspendendo a loja', (t) => {
  const { platform } = fixture(t);
  failNext(platform, 1, 'Falha ao consultar a loja.');
  assert.equal(connection(platform).state, 'attention');
});

test('conta deslogada suspende a loja na primeira falha', (t) => {
  const { platform } = fixture(t);
  failNext(platform, 1, 'Entre na sua conta', 'store_login_required');
  assert.equal(connection(platform).state, 'attention');
  assert.equal(connection(platform).last_error, 'Entre na sua conta');
});

test('gerador afiliado falhando 3 vezes seguidas suspende; um sucesso zera a contagem', (t) => {
  const { platform, complete } = fixture(t);
  const fail = (n) => failNext(platform, n, 'Gerador não encontrado', 'affiliate_tool_missing');
  fail(1);
  fail(2);
  platform.addJob('mercadolivre', 'product', { productUrl: url(3) }, { topicId: 1 });
  complete();
  fail(4);
  fail(5);
  assert.equal(connection(platform).state, 'ready');
  fail(6);
  assert.equal(connection(platform).state, 'attention');
  assert.match(connection(platform).last_error, /3 produtos seguidos/);
});

test('etapas enviadas pela extensão aparecem na auditoria da leitura que falhou', (t) => {
  const { platform } = fixture(t);
  failNext(platform, 1, 'O gerador afiliado não terminou', 'affiliate_link_timeout', [
    { name: 'open_page', ok: true, ms: 2100 },
    { name: 'read_affiliate', ok: false, ms: 30000, code: 'affiliate_link_timeout', extra: 'x' },
  ]);
  const read = platform.audit({ filter: 'failed' }).reads[0];
  assert.equal(read.diagnostics.code, 'affiliate_link_timeout');
  assert.deepEqual(read.diagnostics.steps, [
    { name: 'open_page', ok: true, ms: 2100 },
    { name: 'read_affiliate', ok: false, ms: 30000, code: 'affiliate_link_timeout' },
  ]);
});

test('resultado que chega depois do tempo esgotado é ignorado sem erro', (t) => {
  const { platform, advance, observation } = fixture(t);
  platform.addJob('mercadolivre', 'product', { productUrl: url(1) }, { topicId: 1 });
  const job = platform.claimJob();
  advance(181000);
  platform.claimJob();
  assert.doesNotThrow(() =>
    platform.completeJob(job.id, { observation: observation(job.payload.productUrl) }),
  );
  assert.doesNotThrow(() => platform.completeJob(job.id, { error: 'tarde', code: 'page_timeout' }));
});

test('atualização antes do envio é repetida após falha passageira e bloqueia na terceira', async (t) => {
  const { platform, store, product } = fixture(t);
  const offer = product();
  platform.automation.tick();
  const deliveryId = store.nextDelivery().delivery_id;
  const refreshes = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const checked = await platform.preflight(store.nextDelivery());
    assert.equal(checked.allowed, false);
    const refresh = platform.claimJob();
    assert.equal(refresh?.kind, 'refresh', `tentativa ${attempt} deve ler de novo`);
    refreshes.push(refresh.id);
    platform.completeJob(refresh.id, { error: 'A página demorou', code: 'page_timeout' });
    assert.equal(connection(platform).state, 'ready');
  }
  assert.equal(new Set(refreshes).size, 3);
  const delivery = store.listDeliveries().find((d) => d.id === deliveryId);
  assert.equal(delivery.state, 'cancelled');
  assert.match(delivery.last_error, /página demorou/);
  assert.ok(offer);
});

test('loja suspensa é testada sozinha uma vez por ciclo com o último produto e volta ao normal', (t) => {
  const { platform, store, product, observation, advance, now } = fixture(t);
  const offer = product();
  failNext(platform, 1, 'Entre na sua conta', 'store_login_required');
  assert.equal(connection(platform).state, 'attention');
  platform.tick(true);
  const probe = platform.claimJob();
  assert.equal(probe.kind, 'validate');
  assert.equal(probe.payload.productUrl, offer.product_url);
  assert.ok(Date.parse(store.setting('next_search_at')) > now(), 'o ciclo seguinte é agendado');
  platform.tick(true);
  assert.equal(platform.claimJob(), null, 'um único teste por vez');
  advance(1000);
  platform.completeJob(probe.id, { observation: observation(probe.payload.productUrl) });
  assert.equal(connection(platform).state, 'ready');
  assert.equal(store.listOffers().length, 1, 'o teste não cria ofertas');
});

test('Testar agora faz busca e produto de ponta a ponta, mesmo pausado, e relata cada etapa', (t) => {
  const { platform, store, observation } = fixture(t);
  store.setOperation(false);
  assert.equal(platform.startDiagnostic('mercadolivre').state, 'running');
  const search = platform.claimJob();
  assert.equal(search.payload.diagnostic, true);
  assert.equal(search.payload.keyword, 'cafeteira');
  platform.completeJob(search.id, {
    urls: ['https://www.mercadolivre.com.br/ajuda', url(1)],
    steps: [
      { name: 'open_page', ok: true, ms: 1800 },
      { name: 'read_search', ok: true, ms: 900 },
    ],
  });
  const validate = platform.claimJob();
  assert.equal(validate.kind, 'validate');
  assert.equal(validate.payload.productUrl, url(1));
  platform.completeJob(validate.id, {
    observation: observation(url(1)),
    steps: [{ name: 'read_affiliate', ok: true, ms: 4000 }],
  });
  const result = platform.status().diagnostics.mercadolivre;
  assert.equal(result.state, 'ok');
  assert.deepEqual(
    result.steps.map((s) => s.name),
    ['open_page', 'read_search', 'read_affiliate'],
  );
  assert.equal(store.listOffers().length, 0, 'o teste não cria ofertas');
});

test('Testar agora informa a etapa que falhou', (t) => {
  const { platform } = fixture(t);
  platform.startDiagnostic('mercadolivre');
  const search = platform.claimJob();
  platform.completeJob(search.id, {
    error: 'A página da loja demorou para abrir.',
    code: 'page_timeout',
    steps: [{ name: 'open_page', ok: false, ms: 30000, code: 'page_timeout' }],
  });
  const result = platform.diagnostic('mercadolivre');
  assert.equal(result.state, 'failed');
  assert.match(result.error, /demorou para abrir/);
  assert.equal(result.steps[0].ok, false);
  assert.equal(connection(platform).state, 'ready');
});

test('Testar agora com página lenta no produto não suspende a loja; conta deslogada suspende', (t) => {
  const { platform } = fixture(t);
  const run = (code) => {
    platform.startDiagnostic('mercadolivre');
    const search = platform.claimJob();
    platform.completeJob(search.id, { urls: [url(1)] });
    const validate = platform.claimJob();
    platform.completeJob(validate.id, { error: 'Falhou', code });
    return platform.diagnostic('mercadolivre');
  };
  assert.equal(run('page_timeout').state, 'failed');
  assert.equal(connection(platform).state, 'ready');
  run('store_login_required');
  assert.equal(connection(platform).state, 'attention');
});
