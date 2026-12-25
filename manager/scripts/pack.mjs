import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run pack:manager.');

const staging = await mkdtemp(join(root, '.package-'));
try {
  for (const path of ['package.json', ...manifest.files]) {
    await cp(join(root, path), join(staging, path), { recursive: true });
  }
  for (const entry of await readdir(staging, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) await chmod(join(entry.parentPath, entry.name), 0o644);
  }
  const result = spawnSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', root], {
    cwd: staging, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('npm pack failed.');
} finally {
  await rm(staging, { recursive: true, force: true });
}
