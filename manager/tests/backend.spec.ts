import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { start, stop } from './process.ts';

const binary = process.env.MANAGER_BACKEND_BINARY;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

test('browses a large uppercase-signed catalog from the real backend with a server-held bearer', async ({ page }, info) => {
  test.skip(!binary, 'Set MANAGER_BACKEND_BINARY to the built minimal-cloud executable.');
  if (!binary) return;

  const artifactDir = info.outputPath('backend');
  await mkdir(artifactDir, { recursive: true });
  const temp = await mkdtemp(resolve(artifactDir, 'store-'));
  const store = resolve(temp, 'data');
  let backend: Awaited<ReturnType<typeof start>> | undefined;
  let web: Awaited<ReturnType<typeof start>> | undefined;
  let badSession: Awaited<ReturnType<typeof start>> | undefined;
  try {
    execFileSync(binary, ['init', store], { timeout: 3000 });
    const keys = generateKeyPairSync('ed25519');
    const publicKey = keys.publicKey.export({ format: 'jwk' }).x;
    if (!publicKey) throw new Error('Missing synthetic publisher key.');
    const publishers = { fixture: Buffer.from(publicKey, 'base64url').toString('hex') };
    const token = randomBytes(32).toString('hex');
    const accounts = [{
      owner: 'manager-demo', token_sha256: sha256(token), recovery_key: randomBytes(32).toString('hex'),
    }];
    const release = {
      publisher: 'fixture', plugin: 'demo-clock', version: [1, 2, 3], commit: 'a'.repeat(40),
      sha256: sha256('inert manager test fixture'),
    };
    const releases = [release, ...Array.from({ length: 128 }, (_, i) => ({ ...release, plugin: `demo-addon-${i + 1}` }))];
    const reviews = releases.map(release => {
      const signedBytes = Buffer.from('minimal-cloud/release/v1\0' + JSON.stringify(release));
      const signature = sign(null, signedBytes, keys.privateKey).toString('hex').toUpperCase();
      return { release, signature, approved: true };
    });
    const catalog_sha256 = execFileSync(binary, ['review', store], {
      input: JSON.stringify({ publishers, reviews }), encoding: 'utf8', timeout: 3000,
    }).trim();

    backend = await start(binary, ['serve', store], { accounts, publishers, catalog_sha256 });
    const origin = `http://${backend.address}`;
    web = await start(process.execPath, ['server/serve.ts'], { origin, token });

    const requests: string[] = [];
    page.on('request', outgoing => requests.push(outgoing.url()));
    await page.goto(web.address);
    await expect(page.getByRole('tab', { name: 'Actions' })).toBeDisabled();
    await expect(page.getByRole('tab', { name: 'Conditions' })).toBeDisabled();
    await expect(page.getByRole('tab', { name: 'Profiles' })).toBeDisabled();
    await expect(page.getByRole('heading', { name: 'Plugin recommendations' })).toBeVisible();
    await expect(page.getByText('demo-clock', { exact: true })).toBeVisible();
    await expect(page.getByText('fixture · 1.2.3').first()).toBeVisible();
    await expect(page.getByText('demo-addon-128', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Show more releases' }).click();
    await expect(page.getByText('demo-addon-128', { exact: true })).toBeVisible();
    await page.getByRole('searchbox').fill('demo-addon-128');
    await expect(page.getByText('demo-clock', { exact: true })).toHaveCount(0);
    await expect(page.getByText('demo-addon-128', { exact: true })).toBeVisible();
    expect(requests.every(url => new URL(url).origin === web?.address)).toBe(true);
    expect(await page.locator('body').innerText()).not.toContain(token);
    await page.screenshot({ path: info.outputPath('real-backend.png'), animations: 'disabled' });

    badSession = await start(process.execPath, ['server/serve.ts'], { origin, token: randomBytes(32).toString('hex') });
    await page.goto(badSession.address);
    await expect(page.getByRole('alert')).toContainText('The backend rejected the connection.');
    await expect(page.getByText('demo-clock', { exact: true })).toHaveCount(0);

    // The gateway reports a catalog trust change as unavailable and clears stale results on refresh.
    execFileSync(binary, ['review', store], {
      input: JSON.stringify({ publishers, reviews: [] }), timeout: 3000,
    });
    await page.goto(web.address);
    await expect(page.getByRole('alert')).toContainText('This catalog is temporarily unavailable.');
    await expect(page.getByText('demo-clock', { exact: true })).toHaveCount(0);
  } finally {
    await stop(badSession?.process);
    await stop(web?.process);
    await stop(backend?.process);
    await rm(temp, { force: true, recursive: true });
  }
});
