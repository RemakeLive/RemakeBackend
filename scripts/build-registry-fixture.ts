#!/usr/bin/env node
// Generate a disposable test registry with TikTools' own tooling. Never use for real keys.
// Replaces scripts/build-registry-fixture.sh. Node built-ins only.
//
// Usage: build-registry-fixture.ts <verified prebuilt CLI> <new output directory>
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const [cliArg, outputArg] = process.argv.slice(2);
if (process.argv.length !== 4 || !cliArg || !outputArg) {
  fail('usage: build-registry-fixture.ts <verified prebuilt CLI> <new output directory>', 2);
}
const cli = resolve(cliArg);
const output = resolve(outputArg);
if (existsSync(output) || existsSync(`${output}.root-pin.json`)) fail('output must not already exist');

const work = mkdtempSync(join(tmpdir(), 'registry-fixture-'));

try {
  process.umask(0o077);
  const tool = (args: string[]) => {
    const result = spawnSync(cli, args, { stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`fixture CLI failed: ${args[0]}`);
  };

  tool(['new', 'acme.hooks', '--template', 'declarative', '--dir', join(work, 'plugin')]);
  tool(['validate', join(work, 'plugin'), '--publish']);
  tool(['keygen', '--id', 'fixture-root', '--role', 'root', '--out', join(work, 'keys')]);
  tool(['keygen', '--id', 'fixture-index', '--role', 'index', '--out', join(work, 'keys')]);
  tool(['keygen', '--id', 'fixture-acme', '--publisher', 'acme', '--out', join(work, 'keys')]);
  tool(['pack', join(work, 'plugin'), '--out-dir', join(work, 'dist'), '--sign', join(work, 'keys', 'fixture-acme.key.json')]);
  const registry = join(work, 'registry');
  const rootKey = join(work, 'keys', 'fixture-root.key.json');
  const indexKey = join(work, 'keys', 'fixture-index.key.json');
  const publisherKey = join(work, 'keys', 'fixture-acme.pub.json');
  const archive = join(work, 'dist', 'acme.hooks-0.1.0.plugin');
  tool(['verify', archive, '--trust', publisherKey]);
  tool(['index', 'init', registry, '--name', 'fixture', '--root-key', rootKey, '--index-key', indexKey]);
  const publish = ['publish', archive, '--registry', registry, '--index-key', indexKey];
  const undelegated = spawnSync(cli, publish, { encoding: 'utf8' });
  if (!undelegated.status || !undelegated.stderr.includes('signing key fixture-acme is not trusted')) {
    throw new Error('fixture CLI did not reject the undelegated publisher as expected: ' + undelegated.stderr);
  }
  tool(['index', 'delegate', registry, '--root-key', rootKey, '--delegate', publisherKey]);
  tool(publish);

  mkdirSync(output, { recursive: true });
  cpSync(join(work, 'registry'), output, { recursive: true });
  copyFileSync(join(work, 'keys', 'fixture-root.pub.json'), `${output}.root-pin.json`);
  console.log(`Disposable test registry written to ${output}. Its keys are not production trust anchors.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
