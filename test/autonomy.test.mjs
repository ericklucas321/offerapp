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
