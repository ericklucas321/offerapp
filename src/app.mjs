import { VERSION } from './shared/version.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Platform } from './application/platform.mjs';
import { Store } from './infrastructure/repository.mjs';
import { WhatsAppPublisher } from './infrastructure/whatsapp.mjs';
import { PublicationPolicy } from './domain/publication.mjs';
import { createQueueWorker } from './jobs/queue.mjs';
import { createServer } from './http/server.mjs';
import { acquireRuntimeLock } from './infrastructure/runtime-lock.mjs';
import { adoptLegacyData, resolveDataDir } from './infrastructure/data-dir.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));
const port = Number(process.env.PORT ?? 3210);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('invalid_configuration_port');
const dataDir = resolveDataDir({
  root,
  env: process.env,
  platform: process.platform,
  localAppData: process.env.LOCALAPPDATA,
});
const legacyDir = path.resolve(root, 'data');
if (legacyDir !== dataDir) {
  const adoption = adoptLegacyData({ from: legacyDir, to: dataDir });
  if (adoption.adopted) console.log(`Banco copiado de ${legacyDir} para ${dataDir}`);
  else if (adoption.reason === 'running') {
    // Starting now would create an empty database and the legacy one would never be adopted.
    console.error(
      `O Offer antigo (${legacyDir}) está aberto. Feche-o e abra este de novo para copiar o banco.`,
    );
    process.exit(1);
  }
}
const releaseLock = acquireRuntimeLock(dataDir);
process.on('exit', releaseLock);
const store = new Store({ dataDir });
if (store.preMigrationBackup)
  console.log(`Cópia antes da atualização: ${store.preMigrationBackup}`);
const publisher = new WhatsAppPublisher({ dataDir: store.dataDir });
const policy = new PublicationPolicy({ store });
const platform = new Platform({ store, policy, publisherReady: () => publisher.isReady() });
const worker = createQueueWorker({
  store,
  publisher,
  intervalMs: 5000,
  maxAttempts: 3,
  preflight: (job) => platform.preflight(job),
  finalCheck: (job) => policy.preflight(job),
});
const server = createServer({ store, publisher, root, platform });
function backup() {
  try {
    const file = store.backupIfDue();
    if (file) console.log(`Backup do banco: ${file}`);
  } catch (error) {
    console.error('Backup do banco falhou', error.message);
  }
}
backup();
const backupTimer = setInterval(backup, 3600000);
backupTimer.unref();
server.listen(port, '127.0.0.1', () => {
  console.log(`Offer Machine ${VERSION} → http://127.0.0.1:${server.address().port}`);
  worker.start();
  platform.start();
  if (fs.existsSync(path.join(store.dataDir, 'wa-auth/creds.json')))
    publisher.connect().catch(() => {});
});
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(backupTimer);
  const drained = worker.stop();
  platform.stop();
  server.close(async () => {
    await drained;
    await publisher.close();
    store.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
// O Windows não entrega SIGTERM a processos sem console: o Offer.exe pede o encerramento fechando a entrada.
if (process.env.OFFER_STOP_ON_STDIN_CLOSE === '1') {
  process.stdin.on('end', stop);
  process.stdin.on('error', stop);
  process.stdin.resume();
}
