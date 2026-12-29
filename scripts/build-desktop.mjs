// Build the Windows desktop app: a folder with automation-project.exe and a zip of that folder.
import { packager } from '@electron/packager';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist-desktop');
const STAGE = path.join(OUT, 'app');
const ZIP_NAME = 'automation-project-desktop-win64.zip';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const electronVersion = String((pkg.devDependencies && pkg.devDependencies.electron) || '').replace(/^[^0-9]*/, '');
if (!electronVersion) throw new Error('electron is not in devDependencies');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });

for (const name of ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'SECURITY.md']) {
  fs.copyFileSync(path.join(ROOT, name), path.join(STAGE, name));
}
for (const name of ['electron', 'src', 'public', 'examples']) {
  fs.cpSync(path.join(ROOT, name), path.join(STAGE, name), { recursive: true });
}

console.log('Installing runtime dependencies...');
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: STAGE,
  stdio: 'inherit',
});

console.log(`Packaging the Windows app with Electron ${electronVersion}...`);
const [appPath] = await packager({
  dir: STAGE,
  name: 'automation-project',
  appVersion: pkg.version,
  platform: 'win32',
  arch: 'x64',
  electronVersion,
  out: path.join(OUT, 'pack'),
  overwrite: true,
  asar: true,
  prune: false,
  quiet: true,
  win32metadata: {
    CompanyName: 'automation-project',
    FileDescription: 'automation-project desktop app',
    ProductName: 'automation-project',
    OriginalFilename: 'automation-project.exe',
  },
});

const folder = path.join(OUT, 'pack', 'automation-project');
fs.rmSync(folder, { recursive: true, force: true });
fs.renameSync(appPath, folder);

const readme = [
  'automation-project (Windows desktop)',
  '',
  '1. Double-click automation-project.exe.',
  '2. The app window opens. Data is saved in %APPDATA%\\automation-project.',
  '',
  'Notes:',
  '- The app is not code-signed yet. Windows SmartScreen may ask you to confirm.',
  '- It runs its own local server on 127.0.0.1 on a free port. Other machines cannot reach it.',
  '- Security features are the same as the source version: secrets vault, webhook auth, roles,',
  '  SSRF guard, login and API/webhook rate limits, CSP and security headers, owner-only data files.',
  '- Settings can be changed with environment variables such as MASTER_KEY, AUTH_REQUIRED,',
  '  ALLOW_PRIVATE_NETWORKS and PUBLIC_BASE_URL.',
  '',
].join('\r\n');
fs.writeFileSync(path.join(folder, 'README.txt'), readme);

console.log('Making the zip...');
const zipPath = path.join(ROOT, ZIP_NAME);
fs.rmSync(zipPath, { force: true });
const zip = spawnSync('zip', ['-q', '-r', '-X', zipPath, path.basename(folder)], {
  cwd: path.dirname(folder),
  stdio: 'inherit',
});
if (zip.error || zip.status !== 0) throw zip.error || new Error(`zip failed with status ${zip.status}`);

console.log(`Done: ${zipPath}`);
console.log(`Unpacked app: ${folder}`);
