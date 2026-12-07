import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright } from './playwright-runtime.mjs';
import { startFixture } from './fixture.mjs';
const { chromium } = await loadPlaywright();
const evidence = path.resolve('test-ui/evidence');
fs.mkdirSync(evidence, { recursive: true });
const fixture = await startFixture();
const browser = await chromium.launch({
  channel: process.env.OFFER_BROWSER_CHANNEL || 'msedge',
  headless: true,
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  timezoneId: 'America/Sao_Paulo',
});
const externalRequests = [],
  pageErrors = [],
  results = [];
await context.route('**/*', (route) => {
  if (!route.request().url().startsWith(fixture.base)) {
    externalRequests.push(route.request().url());
    return route.abort();
  }
  return route.continue();
});
const page = await context.newPage();
page.on('pageerror', (error) => pageErrors.push(error.message));
const step = async (name, action) => {
  try {
    await action();
    results.push({ name, status: 'passed' });
  } catch (error) {
    results.push({ name, status: 'failed', error: error.message });
    await page.screenshot({
      path: path.join(evidence, `failure-${results.length}.png`),
      fullPage: true,
    });
    throw error;
  }
};
const waitToast = (text) => page.locator('#toastText').filter({ hasText: text }).waitFor();
const productUrl = 'https://produto.mercadolivre.com.br/MLB-123456789-cafeteira';
try {
  await step('Instalação nova abre pausada e orienta a configuração', async () => {
    await page.goto(fixture.base);
    await page.locator('#operationStatus').filter({ hasText: 'Operação pausada' }).waitFor();
    assert.equal(await page.locator('#operationButton').textContent(), 'Iniciar');
    await page.locator('#setupGuide').filter({ hasText: 'extensão' }).waitFor();
    await page.locator('#operationButton').click();
    await waitToast('extensão');
    assert.equal(fixture.store.operationActive(), false);
  });

  await step('Grupo habilitado pelo publisher falso', async () => {
    await page.locator('[data-section="settings"]').click();
    await page.locator('[data-settings-tab="groups"]').click();
    await page.locator('#loadGroups').click();
    await page.locator('#newGroup').selectOption('123456789@g.us');
    await page.locator('[data-group-form] [name=start]').fill('00:00');
    await page.locator('[data-group-form] [name=end]').fill('00:00');
    await page.getByRole('button', { name: 'Salvar grupo' }).click();
    await waitToast('Grupo salvo');
    assert.equal(fixture.platform.groups()[0].enabled, 1);
  });

  await step('Termos extras de busca e grupo de destino', async () => {
    await page.locator('[data-settings-tab="topics"]').click();
    await page.locator('#topicForm [name=name]').fill('Casa');
    await page.locator('#topicForm [name=keywords]').fill('cafeteira, panela');
    await page.locator('#topicForm [name=groupIds]').check();
    await page.getByRole('button', { name: 'Salvar termos' }).click();
    await waitToast('Termos salvos');
    assert.equal(fixture.platform.topics().length, 1);
    assert.equal(await page.locator('#automaticForm').count(), 0);
  });

  await step('Fontes: adicionar canal, ligar com aviso de termos', async () => {
    await page.locator('[data-settings-tab="sources"]').click();
    await page.locator('#sourceForm [name=address]').fill('t.me/ofertasuicanal');
    await page.getByRole('button', { name: 'Adicionar canal' }).click();
    await waitToast('Canal adicionado');
    const added = fixture.platform.sources().find((s) => s.address === 'ofertasuicanal');
    assert.equal(added.enabled, false);
    let message = '';
    page.once('dialog', (d) => {
      message = d.message();
      d.accept();
    });
    await page
      .locator('article', { hasText: '@ofertasuicanal' })
      .getByRole('button', { name: 'Ligar' })
      .click();
    await page.waitForFunction(() => document.body.textContent.includes('Ligada'));
    assert.match(message, /Você assume os termos de uso deste site/);
    assert.equal(fixture.platform.sources().find((s) => s.id === added.id).enabled, true);
  });

  await step('Monitor: adicionar produto com preço alvo e desligar', async () => {
    await page.locator('[data-settings-tab="monitor"]').click();
    await page
      .locator('#monitorForm [name=productUrl]')
      .fill('https://produto.mercadolivre.com.br/MLB-999000111-fone');
    await page.locator('#monitorForm [name=targetPrice]').fill('50,00');
    await page.getByRole('button', { name: 'Monitorar' }).click();
    await waitToast('Produto no monitor');
    assert.equal(fixture.platform.monitors()[0].targetCents, 5000);
    await page.locator('article', { hasText: 'Último preço' }).waitFor();
    await page.getByRole('button', { name: 'Desligar' }).click();
    await page.waitForFunction(() => document.body.textContent.includes('Desligado'));
    assert.equal(fixture.platform.monitors()[0].enabled, false);
    assert.equal(fixture.store.prepare('SELECT count(*) n FROM price_monitors').get().n, 1);
  });

  await step('Link + tema entra como leitura pendente enquanto pausado', async () => {
    await page.locator('[data-section="operation"]').click();
    await page.locator('#linkForm [name=productUrl]').fill(productUrl);
    await page.locator('#linkForm [name=topicId]').selectOption({ label: 'Casa' });
    await page.getByRole('button', { name: 'Adicionar link' }).click();
    await waitToast('Valide a conexão desta loja');
    assert.equal(fixture.platform.links().length, 0);
    // The store is external; mark it validated in the disposable database.
    fixture.store
      .prepare("UPDATE store_connections SET state='ready' WHERE marketplace='mercadolivre'")
      .run();
    await page.getByRole('button', { name: 'Adicionar link' }).click();
    await waitToast('Link adicionado');
    await page.locator('#linkRows').filter({ hasText: 'pausada' }).waitFor();
    assert.equal(fixture.platform.links().length, 1);
    assert.equal(await page.locator('#linkForm [name=productUrl]').inputValue(), '');
  });

  await step('Link inválido mostra o motivo sem criar registro', async () => {
    await page.locator('#linkForm [name=productUrl]').fill('https://example.com/produto');
    await page.getByRole('button', { name: 'Adicionar link' }).click();
    await waitToast('Mercado Livre, Amazon ou Shopee');
    assert.equal(fixture.platform.links().length, 1);
  });

  await step('Iniciar e pausar usam um único controle', async () => {
    // The extension and a store are external; mark them ready in the disposable database.
    fixture.store.setSetting('bridge_last_seen', String(Date.now()));
    fixture.store
      .prepare("UPDATE store_connections SET state='ready' WHERE marketplace='mercadolivre'")
      .run();
    await page.reload();
    await page.locator('#setupGuide').waitFor({ state: 'hidden' });
    await page.locator('#operationButton').click();
    await waitToast('Operação iniciada');
    assert.equal(fixture.store.operationActive(), true);
    await page.locator('#operationStatus').filter({ hasText: 'Operação ativa' }).waitFor();
    await page.locator('#operationButton').filter({ hasText: 'Pausar' }).click();
    await waitToast('Operação pausada');
    assert.equal(fixture.store.operationActive(), false);
  });

  await step('Envios e histórico abrem sem itens', async () => {
    await page.locator('[data-section="deliveries"]').click();
    await page.locator('#deliveryRows').filter({ hasText: 'Sua fila está em dia' }).waitFor();
  });

  await step('Auditoria lista a leitura do link com decisão e motivo', async () => {
    fixture.store.setOperation(true);
    const job = fixture.platform.claimJob();
    fixture.store.setOperation(false);
    assert.equal(job.kind, 'product');
    fixture.platform.completeJob(job.id, {
      observation: {
        title: 'Cafeteira italiana',
        productUrl: job.payload.productUrl,
        priceCents: 10000,
        stockStatus: 'unknown',
        priceCondition: 'Pix',
        observedAt: new Date().toISOString(),
        affiliateUrl: 'https://meli.la/teste',
        affiliateObserved: true,
        evidence: { stockSignals: [], schemaInStock: false, buyButtonCount: 1, buyEnabled: true },
      },
    });
    await page.locator('[data-section="audit"]').click();
    await page
      .locator('#auditRows')
      .filter({ hasText: 'Estoque não confirmado na página' })
      .waitFor();
    await page.locator('#auditRows').filter({ hasText: 'sinais de estoque: nenhum' }).waitFor();
    await page.screenshot({ path: path.join(evidence, 'audit-1440.png'), fullPage: true });
    const csv = await (await page.request.get(fixture.base + '/api/audit.csv')).text();
    assert.match(csv, /Estoque não confirmado na página/);
  });

  await step('Responsividade sem rolagem horizontal nas três áreas', async () => {
    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const section of ['deliveries', 'audit', 'settings', 'operation']) {
        await page.locator(`[data-section="${section}"]`).click();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        assert.ok(overflow <= 1, `${section} ${width}px overflow ${overflow}`);
      }
      await page.screenshot({
        path: path.join(evidence, `operation-${width}.png`),
        fullPage: true,
      });
    }
  });

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
  assert.equal(fixture.store.listDeliveries().length, 0);
} finally {
  fs.writeFileSync(
    path.join(evidence, 'results.json'),
    JSON.stringify({ results, pageErrors, externalRequests }, null, 2),
  );
  await browser.close();
  await fixture.close();
}
console.log(`UI: ${results.filter((r) => r.status === 'passed').length}/${results.length} etapas`);
