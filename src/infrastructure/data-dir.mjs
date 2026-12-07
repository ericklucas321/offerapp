import fs from 'node:fs';
import path from 'node:path';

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

// One-time copy of the legacy data folder into the fixed one. Never overwrites, never deletes.
export function adoptLegacyData({ from, to }) {
  if (!fs.existsSync(path.join(from, 'offers.sqlite'))) return { adopted: false };
  if (fs.existsSync(path.join(to, 'offers.sqlite'))) return { adopted: false };
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    errorOnExist: false,
    force: false,
    filter: (src) => !path.basename(src).startsWith('.offer-runtime'),
  });
  return { adopted: true };
}
