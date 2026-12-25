import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { EDITOR_PATH, EDITOR_PROTOCOL, type EditableDocument } from '../contract/editor-v1.ts';
import { start, stop } from './process.ts';

const binary = process.env.MANAGER_BACKEND_BINARY;

test('edits retained records, reopens a saved revision, and preserves a conflicted draft', async ({ page, request }, info) => {
  test.skip(!binary, 'Set MANAGER_BACKEND_BINARY to the built minimal-cloud executable.');
  if (!binary) return;

  const artifactDir = info.outputPath('editor-backend');
  await mkdir(artifactDir, { recursive: true });
  const temp = await mkdtemp(resolve(artifactDir, 'store-'));
  const store = resolve(temp, 'data');
  let backend: Awaited<ReturnType<typeof start>> | undefined;
  let web: Awaited<ReturnType<typeof start>> | undefined;
  try {
    execFileSync(binary, ['init', store], { timeout: 3000 });
    const token = randomBytes(32).toString('hex');
    const accounts = [{
      owner: 'editor-demo', token_sha256: createHash('sha256').update(token).digest('hex'),
      recovery_key: randomBytes(32).toString('hex'),
    }];
    backend = await start(binary, ['serve', store], { accounts });
    const origin = `http://${backend.address}`;
    const headers = { Authorization: `Bearer ${token}` };
    const initialTask = { schema: 'task/v1', title: 'Check the stream setup', done: false } as const;
    const initialPreferences = { schema: 'preferences/v1', theme: 'system', reduced_motion: false } as const;
    async function put(id: string, expected_revision: number, document: EditableDocument) {
      const result = await request.put(`${origin}/v1/documents/${id}`, { headers, data: { expected_revision, document } });
      expect(result.status()).toBe(200);
    }

    await put('stream-task', 0, initialTask);
    await put('display-settings', 0, initialPreferences);
    await put('unlisted-task', 0, { ...initialTask, title: 'Unlisted record' });
    web = await start(process.execPath, ['server/serve.ts'], {
      origin, token,
      editable: [{ id: 'stream-task', schema: 'task/v1' }, { id: 'display-settings', schema: 'preferences/v1' }],
    });
    await page.setViewportSize({ width: 375, height: 780 });
    const editEndpoint = `${web.address}/${EDITOR_PATH}`;
    await page.route(editEndpoint, route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goto(web.address);
    await expect(page.getByRole('alert')).toContainText('Could not load editable documents.');
    await page.getByRole('button', { name: 'Retry loading documents' }).click();
    await page.getByRole('button', { name: 'Edit documents' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('unlisted-task')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'stream-task' }).click();
    const title = dialog.getByRole('textbox', { name: 'Task title' });
    await expect(title).toHaveValue(initialTask.title);
    await title.fill('   ');
    await expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled();
    await title.fill('🙂'.repeat(513));
    await expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled();
    const unicodeTitle = '🙂'.repeat(512);
    await title.fill(unicodeTitle);
    await expect(title).toHaveValue(unicodeTitle);
    await dialog.getByRole('button', { name: 'Review changes' }).click();
    await expect(dialog.getByText(`Check the stream setup → ${unicodeTitle}`)).toBeVisible();
    expect(await (await request.get(`${origin}/v1/documents/stream-task`, { headers })).json()).toMatchObject({ revision: 1 });
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('editor-review.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Saved revision 2.');
    await dialog.getByRole('button', { name: 'Close editor' }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: 'Edit documents' }).click();
    await dialog.getByRole('button', { name: 'stream-task' }).click();
    await expect(title).toHaveValue(unicodeTitle);
    await expect(dialog.getByText('stream-task · revision 2')).toBeVisible();
    await title.fill('Draft from the Manager');
    await put('stream-task', 2, { ...initialTask, title: 'Newer change from another client' });
    await dialog.getByRole('button', { name: 'Review changes' }).click();
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog.getByRole('alert')).toContainText('This document changed after you opened it.');
    await expect(title).toHaveValue('Draft from the Manager');
    await dialog.getByRole('button', { name: 'Compare with saved' }).click();
    await expect(dialog.getByText('Newer change from another client')).toBeVisible();
    await page.screenshot({ path: info.outputPath('editor-conflict.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Discard draft and load saved revision' }).click();
    await expect(title).toHaveValue('Newer change from another client');
    await expect(dialog.getByText('stream-task · revision 3')).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.getByRole('button', { name: 'All documents' }).click();
    await dialog.getByRole('button', { name: 'display-settings' }).click();
    await dialog.getByText('Reduced motion', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Review changes' }).click();
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Saved revision 2.');
    expect(await (await request.get(`${origin}/v1/documents/display-settings`, { headers })).json())
      .toMatchObject({ revision: 2, document: { theme: 'system', reduced_motion: true } });

    const editorAddress = `${web.address}/${EDITOR_PATH}`;
    const scopeHeaders = { Origin: web.address, 'X-Remake-Manager': '1' };
    const update = {
      protocol: EDITOR_PROTOCOL, requestId: randomUUID(), operation: 'update',
      data: { id: 'unlisted-task', expectedRevision: 1, document: initialTask },
    };
    const unauthorized = await request.post(editorAddress, {
      headers: { ...scopeHeaders, Origin: 'https://example.invalid' }, data: update,
    });
    expect(unauthorized.status()).toBe(403);
    const outOfScope = await request.post(editorAddress, { headers: scopeHeaders, data: update });
    expect(await outOfScope.json()).toMatchObject({ status: 'error', code: 'unavailable' });
    const create = await request.post(editorAddress, {
      headers: scopeHeaders, data: { ...update, data: { ...update.data, id: 'stream-task', expectedRevision: 0 } },
    });
    expect(create.status()).toBe(400);
    expect(await (await request.get(`${origin}/v1/documents/unlisted-task`, { headers })).json()).toMatchObject({ revision: 1 });
  } finally {
    await stop(web?.process);
    await stop(backend?.process);
    await rm(temp, { force: true, recursive: true });
  }
});
