import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireRuntimeLock } from '../src/infrastructure/runtime-lock.mjs';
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
  const beforeBoot = Date.now() - os.uptime() * 1000 - 60_000;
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
