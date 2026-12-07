import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireRuntimeLock } from '../src/infrastructure/runtime-lock.mjs';
import { resolveDataDir, adoptLegacyData } from '../src/infrastructure/data-dir.mjs';

const root = path.resolve('some', 'root');

test('windows uses the fixed per-user folder', () => {
  const localAppData = String.raw`C:\U\L`;
  assert.equal(
    resolveDataDir({ root, env: {}, platform: 'win32', localAppData }),
    String.raw`C:\U\L\Offer\data`,
  );
  // Installed .env files still carry DATA_DIR=./data: relative values are ignored.
  assert.equal(
    resolveDataDir({ root, env: { DATA_DIR: './data' }, platform: 'win32', localAppData }),
    String.raw`C:\U\L\Offer\data`,
  );
  assert.equal(
    resolveDataDir({ root, env: { DATA_DIR: String.raw`D:\x` }, platform: 'win32', localAppData }),
    String.raw`D:\x`,
  );
});

test('other platforms keep the folder next to the app', () => {
  assert.equal(resolveDataDir({ root, env: {}, platform: 'linux' }), path.resolve(root, 'data'));
});

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-datadir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('adoptLegacyData copies the old folder once and leaves the source intact', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  const to = path.join(base, 'new', 'data');
  fs.mkdirSync(path.join(from, 'wa-auth'), { recursive: true });
  new DatabaseSync(path.join(from, 'offers.sqlite')).close();
  fs.writeFileSync(path.join(from, 'wa-auth', 'creds.json'), '{}');
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: true });
  assert.ok(fs.existsSync(path.join(to, 'offers.sqlite')));
  assert.equal(fs.readFileSync(path.join(to, 'wa-auth', 'creds.json'), 'utf8'), '{}');
  assert.equal(fs.existsSync(path.join(to, '.offer-runtime.lock')), false);
  assert.ok(fs.existsSync(path.join(from, 'offers.sqlite')));
});

test('adoptLegacyData does nothing when the target already has a database', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  const to = path.join(base, 'new');
  fs.mkdirSync(from);
  fs.mkdirSync(to);
  fs.writeFileSync(path.join(from, 'offers.sqlite'), 'old');
  fs.writeFileSync(path.join(to, 'offers.sqlite'), 'new');
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: false });
  assert.equal(fs.readFileSync(path.join(to, 'offers.sqlite'), 'utf8'), 'new');
});

test('adoptLegacyData does nothing without a legacy database', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  fs.mkdirSync(from);
  assert.deepEqual(adoptLegacyData({ from, to: path.join(base, 'new') }), { adopted: false });
});

test('adoptLegacyData copies a live WAL database consistently', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  const to = path.join(base, 'new');
  fs.mkdirSync(from);
  const db = new DatabaseSync(path.join(from, 'offers.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('a'),('b')");
  assert.ok(fs.statSync(path.join(from, 'offers.sqlite-wal')).size > 0);
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: true });
  const copy = new DatabaseSync(path.join(to, 'offers.sqlite'));
  assert.deepEqual(
    copy
      .prepare('SELECT v FROM t ORDER BY v')
      .all()
      .map((r) => r.v),
    ['a', 'b'],
  );
  copy.close();
  db.close();
});

test('adoptLegacyData is blocked while the old app holds its lock', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  const to = path.join(base, 'new');
  fs.mkdirSync(from);
  new DatabaseSync(path.join(from, 'offers.sqlite')).close();
  const release = acquireRuntimeLock(from);
  t.after(release);
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: false, reason: 'running' });
  assert.equal(fs.existsSync(path.join(to, 'offers.sqlite')), false);
});

test('a failed copy leaves no offers.sqlite behind and can be retried', (t) => {
  const base = tmp(t);
  const from = path.join(base, 'old');
  const to = path.join(base, 'new');
  fs.mkdirSync(path.join(from, 'wa-auth'), { recursive: true });
  fs.writeFileSync(path.join(from, 'wa-auth', 'creds.json'), '{}');
  new DatabaseSync(path.join(from, 'offers.sqlite')).close();
  assert.throws(
    () =>
      adoptLegacyData({
        from,
        to,
        copy: () => {
          throw new Error('boom');
        },
      }),
    /boom/,
  );
  assert.equal(fs.existsSync(path.join(to, 'offers.sqlite')), false);
  assert.deepEqual(fs.readdirSync(base).sort(), ['old']);
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: true });
  assert.equal(fs.readFileSync(path.join(to, 'wa-auth', 'creds.json'), 'utf8'), '{}');
});
