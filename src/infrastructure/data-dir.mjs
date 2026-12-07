import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { acquireRuntimeLock } from './runtime-lock.mjs';

// Where the database lives. On Windows it is a fixed per-user folder, so reinstalling the app in
// another folder keeps the data. A relative DATA_DIR is ignored there: installed .env files still
// carry DATA_DIR=./data, which would pin the data to the install folder.
export function resolveDataDir({ root, env = {}, platform = process.platform, localAppData }) {
  const p = platform === 'win32' ? path.win32 : path;
  const configured = env.DATA_DIR;
  if (platform === 'win32') {
    if (configured && p.isAbsolute(configured)) return p.normalize(configured);
    if (localAppData) return p.join(localAppData, 'Offer', 'data');
  }
  return p.resolve(root, configured || 'data');
}

// One-time copy of the legacy data folder into the fixed one. Never overwrites, never deletes,
// never changes the source. Skipped while the old app runs (its lock is held). The database is
// copied with VACUUM INTO so it is consistent even when it has an unflushed WAL; everything else
// is staged next to the target and moved in only after the staging succeeded, with
// offers.sqlite last, so a failure never leaves an offers.sqlite behind in `to`.
export function adoptLegacyData({ from, to, copy = fs.cpSync }) {
  if (!fs.existsSync(path.join(from, 'offers.sqlite'))) return { adopted: false };
  if (fs.existsSync(path.join(to, 'offers.sqlite'))) return { adopted: false };
  let release;
  try {
    release = acquireRuntimeLock(from);
  } catch {
    return { adopted: false, reason: 'running' };
  }
  const staging = `${to}.adopting-${randomUUID()}`;
  try {
    fs.mkdirSync(staging, { recursive: true });
    const db = new DatabaseSync(path.join(from, 'offers.sqlite'));
    try {
      db.prepare('VACUUM INTO ?').run(path.join(staging, 'offers.sqlite'));
    } finally {
      db.close();
    }
    copy(from, staging, {
      recursive: true,
      errorOnExist: false,
      force: false,
      filter: (src) => {
        const name = path.basename(src);
        return !name.startsWith('.offer-runtime') && !name.startsWith('offers.sqlite');
      },
    });
    fs.mkdirSync(to, { recursive: true });
    const names = fs.readdirSync(staging).sort((a) => (a === 'offers.sqlite' ? 1 : -1));
    for (const name of names) {
      const target = path.join(to, name);
      if (name !== 'offers.sqlite' && fs.existsSync(target)) continue;
      fs.renameSync(path.join(staging, name), target);
    }
    return { adopted: true };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    release();
  }
}
