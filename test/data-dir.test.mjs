import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  fs.writeFileSync(path.join(from, 'offers.sqlite'), 'db');
  fs.writeFileSync(path.join(from, 'offers.sqlite-wal'), 'wal');
  fs.writeFileSync(path.join(from, 'wa-auth', 'creds.json'), '{}');
  fs.writeFileSync(path.join(from, '.offer-runtime.lock'), 'lock');
  assert.deepEqual(adoptLegacyData({ from, to }), { adopted: true });
  assert.equal(fs.readFileSync(path.join(to, 'offers.sqlite'), 'utf8'), 'db');
  assert.equal(fs.readFileSync(path.join(to, 'offers.sqlite-wal'), 'utf8'), 'wal');
  assert.equal(fs.readFileSync(path.join(to, 'wa-auth', 'creds.json'), 'utf8'), '{}');
  assert.equal(fs.existsSync(path.join(to, '.offer-runtime.lock')), false);
  assert.equal(fs.readFileSync(path.join(from, 'offers.sqlite'), 'utf8'), 'db');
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
