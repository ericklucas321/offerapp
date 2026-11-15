import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/infrastructure/repository.mjs';
import { fixture } from './helpers.mjs';

const url = (n) => `https://produto.mercadolivre.com.br/MLB-55555555${n}-cafeteira`;

test('cada leitura registra decisão e motivo, e a auditoria mostra a situação atual de envio', (t) => {
  const { platform, store, complete } = fixture(t);
  const search = platform.addJob(
    'mercadolivre',
    'search',
    { keyword: 'cafeteira' },
    { topicId: 1 },
  );
  platform.claimJob();
  platform.completeJob(search, { urls: [url(1), url(2), url(3), url(4)] });
  complete({
    stockStatus: 'unknown',
    evidence: { stockSignals: [], schemaInStock: false, buyButtonCount: 3, buyEnabled: true },
  });
  complete({ priceCents: 50000 });
  complete();
  const failed = platform.claimJob();
  platform.completeJob(failed.id, {
    error: 'Preço ambíguo',
    code: 'source_browser_price_ambiguous',
  });

  const { reads, counts } = platform.audit();
  assert.deepEqual(counts, { search: 1, discarded: 2, offer: 1, failed: 1 });
  const [fail, offer, price, stock] = reads;
  assert.equal(stock.decision, 'discarded');
  assert.equal(stock.reason, 'Estoque não confirmado na página');
  assert.equal(stock.diagnostics.buyButtonCount, 3);
  assert.equal(price.decision, 'discarded');
  assert.match(price.reason, /R\$\s500,00 fora da faixa do tema \(R\$\s1,00 a R\$\s200,00\)/);
  assert.equal(offer.decision, 'offer');
  assert.equal(offer.reason, 'Nova oferta registrada');
  assert.equal(offer.affiliateUrl, 'https://meli.la/teste');
  assert.equal(offer.outcome.state, 'waiting');
  assert.equal(fail.decision, 'failed');
  assert.equal(fail.diagnostics.code, 'source_browser_price_ambiguous');
  assert.equal(platform.audit({ filter: 'search' }).reads[0].reason.startsWith('4 produto'), true);

  platform.automation.tick();
  assert.equal(platform.audit({ filter: 'offer' }).reads[0].outcome.state, 'queued');
  const delivery = store.listDeliveries()[0];
  store.markSending(delivery.id);
  store.markSent(delivery.id, delivery.offer_id);
  const sent = platform.audit({ filter: 'sent' }).reads;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].outcome.state, 'sent');
  assert.match(sent[0].outcome.detail, /Enviado para Teste/);
});

test('auditoria pagina por cursor e rejeita filtro inválido', (t) => {
  const { platform, product } = fixture(t);
  for (let i = 0; i < 5; i++) product();
  const first = platform.audit({ limit: 2 });
  const second = platform.audit({ limit: 2, before: first.pagination.nextCursor });
  assert.equal(first.reads.length, 2);
  assert.equal(second.reads.length, 2);
  assert.ok(second.reads[0].id < first.reads[1].id);
  assert.throws(() => platform.audit({ filter: 'x' }), /invalid_request/);
});

test('CSV exporta todas as leituras com acentos e campos protegidos', (t) => {
  const { platform, product } = fixture(t);
  product({ title: 'Cafeteira "italiana"; café' });
  const csv = platform.auditCsv();
  assert.equal(csv.charCodeAt(0), 0xfeff);
  const [head, row] = csv.slice(1).trim().split('\r\n');
  assert.match(head, /^lido_em;tipo;loja;tema;produto/);
  assert.match(row, /"Cafeteira ""italiana""; café"/);
  assert.match(
    row,
    /;100,00;Pix;available;https:\/\/meli\.la\/teste;offer;Nova oferta registrada;/,
  );
});

test('leitura expirada aparece como falha na auditoria', (t) => {
  const { platform, now, setNow } = fixture(t);
  platform.addJob('mercadolivre', 'product', { productUrl: url(1) }, { topicId: 1 });
  platform.claimJob();
  setNow(now() + 181000);
  platform.expireJobs();
  const [read] = platform.audit({ filter: 'failed' }).reads;
  assert.match(read.reason, /Tempo de leitura esgotado/);
  assert.equal(read.productKey, 'MLB555555551');
});

test('migração reconstrói a auditoria das leituras feitas antes desta versão', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-reads-'));
  let store = new Store({ dataDir: dir });
  try {
    store
      .prepare(
        "INSERT INTO topics(id,name,keywords,min_cents,max_cents,stores,group_ids) VALUES(1,'Casa','[\"x\"]',100,20000,'[\"mercadolivre\"]','[]')",
      )
      .run();
    const job = store.prepare(
      "INSERT INTO browser_jobs(marketplace,kind,payload,state,created_at,topic_id) VALUES('mercadolivre','product',?,?,'2026-11-14T21:00:00Z',1)",
    );
    job.run(JSON.stringify({ productUrl: url(1) }), 'done');
    job.run(JSON.stringify({ productUrl: url(2) }), 'done');
    job.run(JSON.stringify({ productUrl: url(3) }), 'failed');
    const observe = store.prepare(
      "INSERT INTO platform_observations(marketplace,product_key,variant,product_url,price_cents,stock_status,observed_at,price_condition) VALUES('mercadolivre',?,'',?,?,?,'2026-11-14T21:00:00Z','Pix')",
    );
    observe.run('MLB555555551', url(1), 10000, 'unknown');
    observe.run('MLB555555552', url(2), 50000, 'available');
    store.prepare('DROP TABLE product_reads').run();
    store.prepare('DELETE FROM schema_migrations WHERE version=5').run();
    store.close();
    store = new Store({ dataDir: dir });
    const reads = store
      .prepare('SELECT product_key,decision,reason FROM product_reads ORDER BY job_id')
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(reads, [
      {
        product_key: 'MLB555555551',
        decision: 'discarded',
        reason: 'Estoque não confirmado na página (reconstruído de versão anterior)',
      },
      {
        product_key: 'MLB555555552',
        decision: 'discarded',
        reason: 'Preço fora da faixa do tema (reconstruído de versão anterior)',
      },
      {
        product_key: 'MLB555555553',
        decision: 'failed',
        reason: 'Leitura não concluída',
      },
    ]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CSV neutraliza fórmulas vindas das lojas', (t) => {
  const { platform, product } = fixture(t);
  product({ title: '=HYPERLINK("http://x","Clique") cafeteira' });
  product({ title: '@SUM(1) cafeteira' });
  const csv = platform.auditCsv();
  assert.doesNotMatch(csv, /;"?=HYPERLINK/);
  assert.match(csv, /;"'=HYPERLINK\(""http:\/\/x"",""Clique""\) cafeteira";/);
  assert.match(csv, /;'@SUM\(1\) cafeteira;/);
});

test('CSV traz todas as leituras, em várias páginas, sem corte', (t) => {
  const { platform, product } = fixture(t);
  for (let i = 0; i < 7; i++) product();
  const chunks = [...platform.auditCsvChunks(3)];
  assert.equal(chunks.length, 1 + 3, 'cabeçalho + 3 páginas (3, 3, 1)');
  const rows = chunks.join('').slice(1).trim().split('\r\n');
  assert.equal(rows.length, 1 + platform.audit({ limit: 1000 }).reads.length);
  assert.equal(platform.auditCsv(), chunks.join(''));
});

test('motivo de preço fora da faixa usa o mesmo formato de moeda das mensagens', (t) => {
  const { platform, product } = fixture(t);
  product({ priceCents: 150000 });
  const [read] = platform.audit({ filter: 'discarded' }).reads;
  assert.match(read.reason, /R\$\s1\.500,00 fora da faixa do tema \(R\$\s1,00 a R\$\s200,00\)/);
});
