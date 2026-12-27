import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { safeParse } from 'valibot';
import {
  DismissSchema, ListSchema, PROTOCOL, RequestSchema, ResponseSchema, WebListSchema, domains, exactOrigin, respond, validateManagerOrigins,
} from '../contract/v1.ts';
import { fixtureAdapter } from '../server/fixtures.ts';
import { backendAdapters, projectReviewedCatalog } from '../server/backend.ts';

const envelope = { protocol: PROTOCOL, type: 'request' } as const;

test('the same schema accepts the four catalog fixture projections on both transports', async () => {
  for (const domain of domains) {
    const request = { ...envelope, requestId: randomUUID(), operation: 'list', domain } as const;
    assert.equal(safeParse(RequestSchema, request).success, true);
    const result = await respond(fixtureAdapter, request);
    assert.equal(safeParse(ResponseSchema, result).success, true);
    assert.deepEqual(result, {
      protocol: PROTOCOL, type: 'response', requestId: request.requestId,
      status: 'ok', operation: 'list', data: await fixtureAdapter.list(domain),
    });
  }
});

test('unknown operations and fields cannot add commands, credentials or routes', () => {
  const request = { ...envelope, requestId: randomUUID(), operation: 'list', domain: 'plugins' };
  const candidates = [
    { ...request, operation: 'execute' },
    { ...request, protocol: 'remakelive.manager/v2' },
    { ...request, url: 'https://example.invalid' },
    { ...request, params: { authorization: 'fixture' } },
    { ...request, domain: 'documents' },
    { ...request, requestId: 'anything' },
  ];
  for (const invalid of candidates) assert.equal(safeParse(RequestSchema, invalid).success, false);
});

test('a dismissal is a dedicated, payload-free message', () => {
  const dismiss = { protocol: PROTOCOL, type: 'dismiss' };
  assert.equal(safeParse(DismissSchema, dismiss).success, true);
  assert.equal(safeParse(RequestSchema, dismiss).success, false);
  assert.equal(safeParse(DismissSchema, { ...dismiss, action: 'anything' }).success, false);
});

test('catalog entries reject raw configs, duplicate identifiers and invalid versions', async () => {
  const sources = await fixtureAdapter.list('actions');
  const entry = sources.entries[0];
  assert.ok(entry);
  assert.equal(safeParse(ListSchema, { ...sources, entries: [entry, entry] }).success, false);
  assert.equal(safeParse(ListSchema, { ...sources, entries: [{ ...entry, config: {} }] }).success, false);
  assert.equal(safeParse(ListSchema, { ...sources, entries: [{ ...entry, templateVersion: 2 }] }).success, false);
  const plugins = await fixtureAdapter.list('plugins');
  assert.equal(safeParse(ListSchema, { ...plugins, entries: [{ ...plugins.entries[0], version: 'latest' }] }).success, false);
});

test('host checks capability before dispatch and rejects a result for a different domain', async () => {
  let called = false;
  const request = { ...envelope, requestId: randomUUID(), operation: 'list', domain: 'actions' } as const;
  const result = await respond({
    async capabilities() { return { actions: false, conditions: true, profiles: true, plugins: true }; },
    async list() { called = true; return fixtureAdapter.list('conditions'); },
  }, request);
  assert.equal(called, false);
  assert.ok(result.status === 'error' && result.code === 'unavailable');
  const wrongDomain = await respond({ ...fixtureAdapter, list: () => fixtureAdapter.list('conditions') }, request);
  assert.ok(wrongDomain.status === 'error' && wrongDomain.code === 'failed');
});

test('opaque origins and arbitrary backend destinations are rejected', () => {
  for (const origin of ['null', '*', 'tiktools://app', 'http://example.invalid/path', 'https://user@example.invalid']) {
    assert.throws(() => exactOrigin(origin));
  }
  for (const origin of ['https://example.invalid', 'http://localhost:1234', 'http://127.0.0.1:1234/path']) {
    assert.throws(() => backendAdapters({ origin, token: 'b'.repeat(64) }));
  }
  assert.equal(exactOrigin('http://127.0.0.1:1234'), 'http://127.0.0.1:1234');
});

test('native embeddings accept only the isolated, explicit scheme pair', () => {
  assert.doesNotThrow(() => validateManagerOrigins('tiktools://app', 'tiktools-manager://app'));
  assert.doesNotThrow(() => validateManagerOrigins('http://localhost:4137', 'http://127.0.0.1:5137'));
  for (const [parent, frame] of [
    ['tiktools://app', 'tiktools://app'],
    ['tiktools://app', 'tiktools-manager://app:4200'],
    ['tiktools://app', 'http://127.0.0.1:5137'],
    ['tiktools://app/', 'tiktools-manager://app'],
    ['tiktools://elsewhere', 'tiktools-manager://app'],
    ['https://example.invalid', 'tiktools-manager://app'],
    ['null', 'tiktools-manager://app'],
    ['https://example.invalid', 'https://example.invalid'],
  ]) assert.throws(() => validateManagerOrigins(parent, frame));
});

test('reviewed catalog projection excludes artifact URLs and unsigned rows', () => {
  const repo = 'https://github.com/fixture/clock';
  const listing = {
    source: `${repo}/tree/${'a'.repeat(40)}`, artifact: `${repo}/releases/download/v1.0.0/clock.plugin`,
    targets: ['desktop'], web: false,
    review: {
      approved: true, signature: 'a'.repeat(128),
      release: { publisher: 'fixture', plugin: 'clock', version: [1, 0, 0], commit: 'a'.repeat(40), sha256: 'b'.repeat(64) },
    },
  };
  assert.deepEqual(projectReviewedCatalog([listing]), {
    domain: 'plugins', entries: [{ id: 'fixture/clock@1.0.0', title: 'clock', publisher: 'fixture', summary: '', version: '1.0.0', source: 'reviewed' }],
  });
  assert.throws(() => projectReviewedCatalog([{ ...listing, artifact: 'https://example.invalid' }]));
  assert.throws(() => projectReviewedCatalog([{ ...listing, review: { ...listing.review, approved: false } }]));
});

test('the stand-alone catalog accepts a larger list while the iframe limit stays fixed', () => {
  const entries = Array.from({ length: 129 }, (_, index) => ({
    id: `listed-${index}`, title: `Plugin ${index}`, summary: '', publisher: 'fixture',
    version: '1.0.0', source: 'reviewed',
  }));
  const data = { domain: 'plugins', entries };
  assert.equal(safeParse(WebListSchema, data).success, true);
  assert.equal(safeParse(ListSchema, data).success, false);
});

test('retained editor validates existing revisions and the backend-supported document variants', async () => {
  const { EditableTargetsSchema, EditorRequestSchema, EDITOR_PROTOCOL } = await import('../contract/editor-v1.ts');
  const draft = {
    protocol: EDITOR_PROTOCOL, requestId: randomUUID(), operation: 'update',
    data: { id: 'demo-task', expectedRevision: 12, document: { schema: 'task/v1', title: 'Check the stream', done: false } },
  };
  assert.equal(safeParse(EditorRequestSchema, draft).success, true);
  assert.equal(safeParse(EditorRequestSchema, { ...draft, data: { ...draft.data, expectedRevision: 0 } }).success, false);
  for (const document of [
    { schema: 'note/v1', text: 'Do not expose this field.' },
    { schema: 'task/v1', title: ' \t ', done: true },
    { schema: 'task/v1', title: 'a'.repeat(513), done: true },
    { schema: 'task/v1', title: 'Bad\0title', done: true },
    { schema: 'preferences/v1', theme: 'unsupported', reduced_motion: true },
  ]) {
    assert.equal(safeParse(EditorRequestSchema, { ...draft, data: { ...draft.data, document } }).success, false);
  }
  const target = { id: 'demo-task', schema: 'task/v1' };
  assert.equal(safeParse(EditableTargetsSchema, [target, target]).success, false);
  assert.equal(safeParse(EditorRequestSchema, { ...draft, operation: 'delete' }).success, false);
});
