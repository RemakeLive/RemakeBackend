#!/usr/bin/env node
// Verify the fixture with the exact registry client pinned in the backend lockfile.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [fixture, pin] = process.argv.slice(2);
if (process.argv.length !== 4 || !fixture || !pin) {
  console.error('usage: verify-registry-fixture.ts <fixture directory> <root pin file>');
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'registry-verify-'));
try {
  const scratch = join(work, 'scratch');
  mkdirSync(scratch);
  const result = spawnSync('cargo', [
    'run', '--locked', '-p', 'cloud-verifier', '--example', 'verify_registry_client',
    '--', resolve(fixture), resolve(pin), scratch,
  ], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
