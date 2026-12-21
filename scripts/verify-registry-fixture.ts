#!/usr/bin/env node
// Verify the fixture with the exact registry client pinned in the backend lockfile.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const forge = args[0] === '--forge';
if (forge) args.shift();
const [fixture, pin] = args;
if (args.length !== 2 || !fixture || !pin) {
  console.error('usage: verify-registry-fixture.ts [--forge] <fixture directory> <root pin file>');
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'registry-verify-'));
try {
  const scratch = join(work, 'scratch');
  mkdirSync(scratch);
  const result = spawnSync(forge ? 'forge' : 'cargo', [
    'run', ...(forge ? ['--no-store', '--no-llvm-fallback'] : []), '--locked', '-p', 'cloud-verifier', '--example', 'verify_registry_client',
    '--', resolve(fixture), resolve(pin), scratch,
  ], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
