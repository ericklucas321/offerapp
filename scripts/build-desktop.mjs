// Monta dist/Offer: Offer.exe + app/ com só o que roda (src, public, dependências e Node.js para Windows).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'Offer');
const app = path.join(out, 'app');
const launcher = path.join(root, 'launcher');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const windows = process.platform === 'win32';

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(app, 'runtime'), { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-desktop-'));
const iconPng = path.join(tmp, 'icon.png');
run('go', ['run', '-tags', 'iconpng', '.', iconPng], { cwd: launcher });
run(
  'go',
  [
    'run',
    'github.com/tc-hib/go-winres@v0.3.3',
    'simply',
    '--icon',
    iconPng,
    '--manifest',
    'gui',
    '--arch',
    'amd64',
    '--product-name',
    'Offer',
    '--file-description',
    'Offer',
  ],
  { cwd: launcher },
);
run('go', ['build', '-ldflags', '-H windowsgui -s -w', '-o', path.join(out, 'Offer.exe'), '.'], {
  cwd: launcher,
  env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64' },
});
for (const f of fs.readdirSync(launcher))
  if (f.endsWith('.syso')) fs.rmSync(path.join(launcher, f));

for (const name of ['src', 'public', 'package.json', 'package-lock.json'])
  fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true });
fs.copyFileSync(path.join(root, '.env.example'), path.join(app, '.env'));
// No Windows, npm é um .cmd e o Node só o executa por um shell.
run(
  windows ? 'npm.cmd' : 'npm',
  [
    'ci',
    '--omit=dev',
    '--include=optional',
    '--os=win32',
    '--cpu=x64',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ],
  { cwd: app, shell: windows },
);
fs.rmSync(path.join(app, 'package-lock.json'));

const base = 'https://nodejs.org/dist/latest-v24.x/';
const sums = execFileSync('curl', ['-fsSL', base + 'SHASUMS256.txt'], { encoding: 'utf8' });
const [hash, file] = sums
  .split('\n')
  .find((l) => l.endsWith('-win-x64.zip'))
  .split(/\s+/);
const zipPath = path.join(tmp, file);
run('curl', ['-fsSL', '-o', zipPath, base + file]);
if (crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex') !== hash)
  throw new Error('node_download_checksum_mismatch');
if (windows) {
  // O tar do Windows 10+ (bsdtar) lê ZIP; o tar do Git Bash, que pode vir antes no PATH, não.
  run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), [
    '-xf',
    zipPath,
    '-C',
    tmp,
  ]);
  fs.copyFileSync(
    path.join(tmp, file.replace(/\.zip$/, ''), 'node.exe'),
    path.join(app, 'runtime', 'node.exe'),
  );
} else run('unzip', ['-q', '-j', zipPath, '*/node.exe', '-d', path.join(app, 'runtime')]);
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`Pasta pronta em ${out} (Node ${file.split('-')[1]}).`);
