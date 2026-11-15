import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  acquireRuntimeLock,
  bootTime,
  BOOT_MARGIN_MS,
  removeIfUnchanged,
} from '../src/infrastructure/runtime-lock.mjs';
test('mesmo banco admite uma instância e liberar não remove lock de outro proprietário', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-lock-'));
  const release = acquireRuntimeLock(dir);
  assert.throws(() => acquireRuntimeLock(dir), /runtime_already_running/);
  const file = path.join(dir, '.offer-runtime.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'other-owner' }));
  release();
  assert.equal(fs.existsSync(file), true);
});
test('lock com conteúdo inválido não é removido silenciosamente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-invalid-lock-'));
  fs.writeFileSync(path.join(dir, '.offer-runtime.lock'), 'invalid');
  assert.throws(() => acquireRuntimeLock(dir), /runtime_lock_invalid/);
});
test('release libera o lock e pode ser repetido', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-release-lock-'));
  const release = acquireRuntimeLock(dir);
  release();
  release();
  const second = acquireRuntimeLock(dir);
  second();
});

test('reinício recupera lock deixado por processo encerrado', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-stale-lock-'));
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  fs.writeFileSync(
    path.join(dir, '.offer-runtime.lock'),
    JSON.stringify({ pid: child.pid, token: 'stale' }),
  );
  const release = acquireRuntimeLock(dir);
  assert.equal(fs.existsSync(path.join(dir, '.offer-runtime-recovery.lock')), false);
  release();
});

test('outro processo não abre banco protegido por instância ativa', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-process-lock-'));
  const release = acquireRuntimeLock(dir);
  try {
    const moduleUrl = new URL('../src/infrastructure/runtime-lock.mjs', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {acquireRuntimeLock} from ${JSON.stringify(moduleUrl)}; acquireRuntimeLock(process.argv[1]);`,
        dir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 1);
    assert.match(child.stderr, /runtime_already_running/);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, '.offer-runtime.lock'))).pid,
      process.pid,
    );
  } finally {
    release();
  }
});

test('trava de recuperação abandonada por queda não bloqueia a inicialização para sempre', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-orphan-recovery-'));
  const recovery = path.join(dir, '.offer-runtime-recovery.lock');
  fs.writeFileSync(recovery, JSON.stringify({ pid: 999999, token: 'crashed' }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(recovery, old, old);
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  fs.writeFileSync(
    path.join(dir, '.offer-runtime.lock'),
    JSON.stringify({ pid: child.pid, token: 'stale' }),
  );
  const release = acquireRuntimeLock(dir);
  assert.equal(fs.existsSync(recovery), false);
  release();
});

test('trava recente de recuperação continua indicando outra inicialização em andamento', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-fresh-recovery-'));
  fs.writeFileSync(
    path.join(dir, '.offer-runtime.lock'),
    JSON.stringify({ pid: process.pid, token: 'other', startedAt: Date.now() }),
  );
  fs.writeFileSync(path.join(dir, '.offer-runtime-recovery.lock'), 'x');
  assert.throws(() => acquireRuntimeLock(dir), /runtime_already_running/);
});

test('lock gravado antes do último boot é recuperado mesmo que o PID tenha sido reutilizado', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-reboot-lock-'));
  const beforeBoot = bootTime() - BOOT_MARGIN_MS - 60_000;
  fs.writeFileSync(
    path.join(dir, '.offer-runtime.lock'),
    JSON.stringify({ pid: process.pid, token: 'before-reboot', startedAt: beforeBoot }),
  );
  const release = acquireRuntimeLock(dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.offer-runtime.lock'))).pid, process.pid);
  assert.notEqual(
    JSON.parse(fs.readFileSync(path.join(dir, '.offer-runtime.lock'))).token,
    'before-reboot',
  );
  release();
});

test('backup diário cria cópia legível do banco e mantém só as mais recentes', async () => {
  const { Store } = await import('../src/infrastructure/repository.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offer-backup-it's-"));
  const store = new Store({ dataDir: dir });
  try {
    store.setSetting('backup_probe', 'ok');
    const day = Date.parse('2026-11-10T12:00:00Z');
    const first = store.backupIfDue({ now: day, keep: 3 });
    assert.ok(first.endsWith('offers-2026-11-10.sqlite'));
    assert.equal(store.backupIfDue({ now: day + 3600000, keep: 3 }), null);
    const copy = new DatabaseSync(first, { readOnly: true });
    assert.equal(
      copy.prepare("SELECT value FROM settings WHERE key='backup_probe'").get().value,
      'ok',
    );
    copy.close();
    for (let i = 1; i <= 4; i++) store.backupIfDue({ now: day + i * 86400000, keep: 3 });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backup')).sort(), [
      'offers-2026-11-12.sqlite',
      'offers-2026-11-13.sqlite',
      'offers-2026-11-14.sqlite',
    ]);
  } finally {
    store.close();
  }
});

test('relógio adiantado depois da inicialização não libera a trava de uma instância viva', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-clock-jump-'));
  // Same as an instance started 20 s after boot whose clock then moved 5 min forward:
  // its startedAt is now 4m40s "before boot", but the process is alive.
  fs.writeFileSync(
    path.join(dir, '.offer-runtime.lock'),
    JSON.stringify({ pid: process.pid, token: 'alive', startedAt: bootTime() - 280_000 }),
  );
  assert.throws(() => acquireRuntimeLock(dir), /runtime_already_running/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.offer-runtime.lock'))).token, 'alive');
});

test('trava abandonada só é removida se ainda for a mesma que foi julgada antiga', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-guard-race-'));
  const file = path.join(dir, 'guard.lock');
  fs.writeFileSync(file, 'old');
  // Another process replaced the stale guard with its own after we read it.
  fs.writeFileSync(file, 'fresh');
  assert.equal(removeIfUnchanged(file, 'old'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'fresh');
  assert.equal(removeIfUnchanged(file, 'fresh'), true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('banco de versão anterior é copiado antes da migração; banco atual e novo não', async () => {
  const { Store } = await import('../src/infrastructure/repository.mjs');
  const { SCHEMA_VERSION } = await import('../src/infrastructure/platform-schema.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-premigration-'));
  let store = new Store({ dataDir: dir });
  assert.equal(store.preMigrationBackup, null, 'banco novo não precisa de cópia');
  assert.equal(
    store.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,
    SCHEMA_VERSION,
    'SCHEMA_VERSION acompanha a última migração',
  );
  // Simulate a database from version 5 with a connection test rebuilt as a discard.
  store.prepare('DELETE FROM schema_migrations WHERE version>=6').run();
  store
    .prepare(
      `INSERT INTO product_reads(recorded_at,kind,marketplace,decision,reason,diagnostics)
       VALUES('2026-11-01T00:00:00Z','validate','mercadolivre','discarded','Sem oferta (reconstruído de versão anterior)','{"rebuilt":true}')`,
    )
    .run();
  store.close();
  store = new Store({ dataDir: dir });
  try {
    const copy = store.preMigrationBackup;
    assert.match(
      path.basename(copy),
      new RegExp(`^offers-antes-da-v${SCHEMA_VERSION}-.*\\.sqlite$`),
    );
    const old = new DatabaseSync(copy, { readOnly: true });
    assert.equal(old.prepare('SELECT max(version) AS v FROM schema_migrations').get().v, 5);
    old.close();
    assert.equal(
      store.prepare("SELECT decision FROM product_reads WHERE kind='validate'").get().decision,
      'validate',
    );
    // The daily rotation does not delete the pre-migration copy.
    for (let i = 0; i < 3; i++) store.backupIfDue({ now: Date.now() + i * 86400000, keep: 1 });
    assert.equal(fs.existsSync(copy), true);
  } finally {
    store.close();
  }
  const again = new Store({ dataDir: dir });
  assert.equal(again.preMigrationBackup, null, 'banco atualizado não é copiado de novo');
  again.close();
});

test('backup diário usa o dia de Brasília', async () => {
  const { Store } = await import('../src/infrastructure/repository.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-backup-day-'));
  const store = new Store({ dataDir: dir });
  try {
    // 22:30 em Brasília de 10/11 já é 11/11 em UTC.
    const file = store.backupIfDue({ now: Date.parse('2026-11-11T01:30:00Z') });
    assert.ok(file.endsWith('offers-2026-11-10.sqlite'));
  } finally {
    store.close();
  }
});
