import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { build } from 'vite';
import { PROTOCOL } from '../contract/v1.ts';
import { start, stop } from './process.ts';

test.describe('standalone Manager', () => {
  let fixture: Awaited<ReturnType<typeof start>>;
  test.beforeAll(async () => {
    fixture = await start(process.execPath, ['server/serve.ts', '--fixture']);
  });
  test.afterAll(async () => stop(fixture?.process));

  for (const width of [320, 768, 1280]) {
    test(`renders the built catalog at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 780 });
      await page.goto(fixture.address);
      await expect(page.getByRole('heading', { name: 'Manager' })).toBeVisible();
      await expect(page.getByText('Welcome a viewer')).toBeVisible();
      await page.getByRole('button', { name: /Welcome a viewer/ }).click();
      const recommendation = page.getByRole('dialog');
      await expect(recommendation.getByText('fixture.chat.send')).toBeVisible();
      await recommendation.getByRole('button', { name: 'Close details' }).click();
      await page.screenshot({ path: info.outputPath('manager.png'), animations: 'disabled' });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      await page.getByRole('searchbox').fill('gifter');
      await expect(page.getByText('Welcome a viewer')).toHaveCount(0);
      await expect(page.getByText('Thank a gifter')).toBeVisible();
      await page.getByRole('button', { name: 'Clear search' }).click();
      await expect(page.getByText('Welcome a viewer')).toBeVisible();
      await page.getByRole('tab', { name: 'Actions' }).press('ArrowRight');
      await expect(page.getByRole('heading', { name: 'Condition templates' })).toBeVisible();
      await expect(page.getByText('Chat command')).toBeVisible();
      await page.getByRole('tab', { name: 'Profiles' }).click();
      await expect(page.getByText('Live starter')).toBeVisible();
      await page.getByRole('tab', { name: 'Plugins' }).click();
      await expect(page.getByText('Stream clock')).toBeVisible();
      await expect(page.getByText('Reviewed', { exact: true })).toBeVisible();
    });
  }

  test('rejects requests from a different site and an unlisted API path', async ({ request }) => {
    const foreign = await request.post(`${fixture.address}/manager-api/v1/request`, {
      headers: { Origin: 'https://example.invalid', 'X-Remake-Manager': '1' },
      data: { protocol: PROTOCOL, type: 'request', requestId: randomUUID(), operation: 'capabilities' },
    });
    expect(foreign.status()).toBe(403);
    expect((await request.get(`${fixture.address}/v1/documents`)).status()).toBe(404);
  });
});

test('runs the bundle inside an isolated iframe and dismisses only after child controls handle Escape', async ({ page }, info) => {
  const result = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: { entry: 'tests/host.ts', formats: ['es'] } },
  });
  const bundle = (Array.isArray(result) ? result : [result]).flatMap(output =>
    'output' in output ? output.output : []).find(item => item.type === 'chunk');
  if (!bundle || bundle.type !== 'chunk') throw new Error('Missing test host bundle.');

  let embedded: Awaited<ReturnType<typeof start>> | undefined;
  const managerOrigin = 'http://manager-frame.test';
  const parent = createServer((req, res) => {
    if (req.url === '/host.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle.code);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
      <iframe title="Manager" sandbox="allow-scripts allow-same-origin"
        data-source="${managerOrigin}" style="width: min(100%, 800px); height: 650px;"></iframe>
      <script type="module" src="/host.js"></script>`);
  });
  parent.listen(0, '127.0.0.1');
  await once(parent, 'listening');
  try {
    const address = parent.address();
    if (!address || typeof address === 'string') throw new Error('Missing test parent address.');
    const origin = 'http://manager-parent.test';
    embedded = await start(process.execPath, ['server/serve.ts', '--embed', origin]);
    // Browser-only synthetic hostnames keep this HTTP frame out of the secure context.
    for (const [browserOrigin, upstream] of [[origin, `http://127.0.0.1:${address.port}`], [managerOrigin, embedded.address]]) {
      await page.route(`${browserOrigin}/**`, async route => {
        const path = new URL(route.request().url()).pathname;
        await route.fulfill({ response: await route.fetch({ url: new URL(path, upstream).href }) });
      });
    }
    await page.goto(origin);
    const frame = page.frameLocator('iframe[title="Manager"]');
    expect(await frame.locator('body').evaluate(() => isSecureContext || typeof crypto.randomUUID !== 'undefined')).toBe(false);
    await expect(frame.getByText('Welcome a viewer')).toBeVisible();
    const host = page.locator('iframe[title="Manager"]');
    await host.evaluate(el => el.setAttribute('data-hold', 'true'));
    await frame.getByRole('tab', { name: 'Profiles' }).click();
    await expect(host).toHaveAttribute('data-requests', 'profiles ');
    for (const name of ['Conditions', 'Profiles', 'Plugins', 'Actions', 'Conditions']) {
      await frame.getByRole('tab', { name, exact: true }).click();
    }
    await host.evaluate(el => {
      el.removeAttribute('data-hold');
      el.dispatchEvent(new Event('release-list'));
    });
    await expect(frame.getByText('Chat command')).toBeVisible();
    await expect(host).toHaveAttribute('data-requests', 'profiles ');
    await expect(frame.getByText('Live starter')).toHaveCount(0);
    await frame.getByRole('tab', { name: 'Plugins' }).click();
    await expect(frame.getByText('Stream clock')).toBeVisible();
    await expect(frame.getByRole('button', { name: 'Edit documents' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('embedded.png'), animations: 'disabled' });

    await page.evaluate(({ protocol, managerOrigin }) => {
      const sender = document.querySelector('iframe')?.contentWindow;
      const dismiss = { protocol, type: 'dismiss' };
      const untrusted = [
        { origin: managerOrigin, source: window, data: dismiss },
        { origin: location.origin, source: sender, data: dismiss },
        { origin: managerOrigin, source: sender, data: { ...dismiss, action: 'anything' } },
      ];
      for (const message of untrusted) window.dispatchEvent(new MessageEvent('message', message));
    }, { protocol: PROTOCOL, managerOrigin });
    await expect(frame.getByText('Stream clock')).toBeVisible();

    await frame.getByRole('button', { name: /Stream clock/ }).click();
    await frame.getByRole('button', { name: 'Close details' }).press('Escape');
    await expect(frame.getByRole('dialog')).toHaveCount(0);
    await expect(frame.getByText('Stream clock')).toBeVisible();

    const search = frame.getByRole('searchbox');
    await search.fill('clock');
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(frame.getByText('Stream clock')).toBeVisible();
    await search.focus();
    // The keydown removes the cross-site frame before a frame-scoped press could send keyup.
    await page.keyboard.press('Escape');
    await expect(page.locator('iframe[title="Manager"]')).toHaveCount(0);
  } finally {
    await stop(embedded?.process);
    parent.close();
  }
});
