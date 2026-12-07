import { VERSION } from '../shared/version.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { RULES } from '../domain/rules.mjs';
import { CAPTURE_PROTOCOL } from '../shared/capture-contract.mjs';
const messages = {
  link_topic_required: 'Escolha um termo extra de busca ativo para o link.',
  link_store_not_ready: 'Valide a conexão desta loja em Configurações antes de adicionar o link.',
  invalid_whatsapp_group: 'Escolha um grupo da conta conectada.',
  whatsapp_not_connected: 'Conecte o WhatsApp em Configurações.',
  whatsapp_dependencies_missing: 'Execute INSTALAR.bat para instalar a conexão do WhatsApp.',
  whatsapp_initialization_failed: 'O WhatsApp não iniciou. Tente conectar novamente.',
  invalid_url: 'Use o link HTTPS de um produto do Mercado Livre, Amazon ou Shopee.',
  delivery_not_cancellable: 'Este envio já iniciou ou terminou.',
  delivery_confirmation_required: 'Confira o grupo e confirme que a mensagem não foi enviada.',
  invalid_source_channel:
    'Canal inválido. Use o endereço de um canal público do Telegram, como t.me/nome ou @nome.',
  invalid_source_niche: 'Escolha um nicho da lista.',
  source_exists: 'Esta fonte já está cadastrada.',
  source_not_found: 'Fonte não encontrada.',
  invalid_target: 'Informe o preço alvo em reais, maior que zero.',
  monitor_not_found: 'Produto do monitor não encontrado.',
  invalid_request: 'Confira os campos e tente novamente.',
};
function reply(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
    throw new Error('invalid_request');
  let total = 0,
    chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > CAPTURE_PROTOCOL.maxBodyBytes) throw new Error('invalid_request');
    chunks.push(chunk);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!v || Array.isArray(v) || typeof v !== 'object') throw new Error();
    return v;
  } catch {
    throw new Error('invalid_request');
  }
}
export function createServer({ store, publisher, root, platform, fetchImpl = globalThis.fetch }) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    try {
      const url = new URL(req.url, 'http://127.0.0.1'),
        route = url.pathname,
        port = server.address().port,
        origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
      const bridgePath = /^\/api\/bridge\/(jobs|result)$/.test(route);
      const extensionOrigin = `chrome-extension://${store.setting('bridge_extension_id')}`;
      const bridgeOrigin = bridgePath && req.headers.origin === extensionOrigin;
      // Opening the public shell from a link is navigation, not an API request.
      const panelNavigation =
        req.method === 'GET' &&
        route === '/' &&
        req.headers['sec-fetch-mode'] === 'navigate' &&
        req.headers['sec-fetch-dest'] === 'document';
      if (
        !origins.has(`http://${req.headers.host}`) ||
        (!bridgeOrigin &&
          !panelNavigation &&
          (req.headers['sec-fetch-site'] === 'cross-site' ||
            (req.headers.origin && !origins.has(req.headers.origin))))
      )
        return reply(res, 403, {
          ok: false,
          error: 'origin_rejected',
          message: 'Acesso permitido somente pelo painel local.',
        });
      if (bridgeOrigin) {
        res.setHeader('Access-Control-Allow-Origin', extensionOrigin);
        res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          return res.end();
        }
      }
      if (bridgePath && !platform.authenticate(req.headers.authorization?.replace(/^Bearer /, '')))
        return reply(res, 403, {
          ok: false,
          error: 'bridge_unauthorized',
          message: 'Conecte a extensão pelo painel.',
        });
      const files = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
        '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
        '/downloads/browser-extension.zip': ['browser-extension.zip', 'application/zip'],
      };
      if (req.method === 'GET' && files[route]) {
        const [name, type] = files[route];
        res.writeHead(200, {
          'content-type': type,
          'cache-control': 'no-store',
          ...(type === 'application/zip'
            ? { 'content-disposition': 'attachment; filename=offer-machine-extension.zip' }
            : {}),
        });
        return res.end(fs.readFileSync(path.join(root, 'public', name)));
      }
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
      const view = async (section) => ({
        ok: true,
        version: VERSION,
        platform: platform.status(),
        whatsapp: {
          ...publisher.status(),
          ...(section === 'settings' ? { qrDataUrl: await publisher.qrDataUrl() } : {}),
        },
        queue: store.queueStats(),
        daily: store.dailyStats(),
        rules: RULES,
        ...(section === 'operation' ? { links: platform.links() } : {}),
        ...(section === 'audit'
          ? platform.audit({
              filter: url.searchParams.get('filter') || 'all',
              before,
            })
          : {}),
        ...(section === 'deliveries'
          ? store.deliveryPage({
              filter: url.searchParams.get('filter') || 'all',
              destination:
                url.searchParams.get('group') === 'all' ? null : url.searchParams.get('group'),
              before,
            })
          : {}),
      });
      if (req.method === 'GET') {
        if (route === '/api/bridge/jobs')
          return reply(res, 200, { ok: true, job: platform.claimJob() });
        if (route === '/api/health')
          return reply(res, 200, {
            ok: true,
            version: VERSION,
            queue: store.queueStats(),
            dataDir: store.dataDir,
          });
        if (route === '/api/view')
          return reply(res, 200, await view(url.searchParams.get('section') || 'operation'));
        if (route === '/api/audit.csv') {
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'cache-control': 'no-store',
            'content-disposition': `attachment; filename=offer-auditoria-${new Date().toISOString().slice(0, 10)}.csv`,
          });
          // One page at a time, yielding between pages so the send queue and the extension
          // keep running during a long export.
          for (const chunk of platform.auditCsvChunks()) {
            if (res.destroyed) return;
            if (!res.write(chunk))
              await new Promise((resolve) => {
                res.once('drain', resolve);
                res.once('close', resolve);
              });
            await new Promise((resolve) => setImmediate(resolve));
          }
          return res.end();
        }
        if (route === '/api/settings/shopee-api')
          return reply(res, 200, { ok: true, ...platform.shopeeApiStatus() });
        if (route === '/api/sources')
          return reply(res, 200, { ok: true, sources: platform.sources() });
        if (route === '/api/monitors')
          return reply(res, 200, { ok: true, monitors: platform.monitors() });
        if (route === '/api/whatsapp/groups')
          return reply(res, 200, { ok: true, groups: await publisher.groups() });
      }
      if (req.method === 'POST') {
        const data = await body(req);
        if (route === '/api/bridge/pair')
          return reply(res, 200, { ok: true, ...platform.pair(data.extensionId) });
        if (route === '/api/bridge/result') {
          await platform.completeJobWithApi(data.id, data.result, { fetchImpl });
          return reply(res, 200, { ok: true });
        }
        if (route === '/api/settings/shopee-api')
          return reply(res, 200, { ok: true, ...platform.saveShopeeApi(data) });
        if (route === '/api/settings/shopee-api/test') {
          try {
            return reply(res, 200, { ok: true, link: await platform.testShopeeApi({ fetchImpl }) });
          } catch (e) {
            if (e.message === 'invalid_request') throw e;
            return reply(res, 200, {
              ok: false,
              error: 'shopee_api_failed',
              message: 'A Shopee recusou o pedido. Confira o App ID e o Secret e tente de novo.',
            });
          }
        }
        if (route === '/api/operation') {
          store.setOperation(data.active);
          if (data.active) platform.tick(true);
          return reply(res, 200, { ok: true, active: store.operationActive() });
        }
        if (route === '/api/sources')
          return reply(res, 200, { ok: true, source: platform.addSource(data) });
        const source = route.match(/^\/api\/sources\/(\d+)$/);
        if (source)
          return reply(res, 200, {
            ok: true,
            source: platform.setSourceEnabled(source[1], data.enabled),
          });
        if (route === '/api/monitors')
          return reply(res, 200, { ok: true, monitor: platform.addMonitor(data) });
        if (route === '/api/links')
          return reply(res, 202, { ok: true, jobId: platform.addLink(data) });
        if (route === '/api/platform/groups')
          return reply(res, 200, {
            ok: true,
            groups: platform.saveGroup(
              data,
              platform.groups().some((g) => g.id === data.id)
                ? platform.groups()
                : await publisher.groups(),
            ),
          });
        if (route === '/api/platform/topics')
          return reply(res, 200, { ok: true, topics: platform.saveTopic(data) });
        if (route === '/api/platform/test')
          return reply(res, 202, {
            ok: true,
            diagnostic: platform.startDiagnostic(data.marketplace),
          });
        if (route === '/api/platform/validate')
          return reply(res, 202, {
            ok: true,
            jobId: platform.validateConnection(data.marketplace, data.productUrl),
          });
        const cancel = route.match(/^\/api\/queue\/(\d+)\/cancel$/);
        if (cancel) return reply(res, 200, { ok: true, delivery: store.cancelDelivery(cancel[1]) });
        const retry = route.match(/^\/api\/queue\/(\d+)\/retry$/);
        if (retry) {
          store.retryUncertain(retry[1], data.confirmedNotSent);
          return reply(res, 200, { ok: true });
        }
        if (route === '/api/whatsapp/connect')
          return reply(res, 200, { ok: true, ...(await publisher.connect()) });
      }
      if (req.method === 'DELETE' && route === '/api/settings/shopee-api')
        return reply(res, 200, { ok: true, ...platform.saveShopeeApi({ remove: true }) });
      const monitor = route.match(/^\/api\/monitors\/(\d+)$/);
      if (req.method === 'DELETE' && monitor)
        return reply(res, 200, { ok: true, monitor: platform.disableMonitor(monitor[1]) });
      return reply(res, 404, {
        ok: false,
        error: 'not_found',
        message: 'Esta operação não faz parte da versão atual.',
      });
    } catch (error) {
      const known =
        messages[error.message] ||
        /^(invalid_|affiliate_|coupon_|product_|browser_import_|link_|source_|monitor_|offer_|publication_|whatsapp_|delivery_|destination_)/.test(
          error.message,
        );
      if (!known) console.error('Request failed', { code: 'internal_error' });
      reply(res, error.message === 'offer_not_found' ? 404 : known ? 400 : 500, {
        ok: false,
        error: known ? error.message : 'internal_error',
        message:
          messages[error.message] ||
          (known
            ? 'Confira os dados e tente novamente.'
            : 'Falha interna; consulte o diagnóstico local.'),
      });
    }
  });
  return server;
}
