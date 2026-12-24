import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "./app";
import { retryDelay } from "./client";
import {
  Selections,
  selectionClient,
  syncExport,
  accountExport,
} from "./selections";
const key = "acme.a";
const value = (version: string, pluginId = key, enabled = true) => ({
  pluginId,
  version,
  enabled,
  schemaVersion: 1,
});
const row = (revision: number, v: ReturnType<typeof value> | null) => ({
  collection: "plugin-selections",
  key: v?.pluginId ?? key,
  revision,
  deleted: v === null,
  value: v,
});
const local = () => new Selections("https://cloud.example", "user");
test("rate_limit_retry_delay_is_bounded_and_unambiguous", () => {
  const h = new Headers();
  expect(retryDelay(h)).toBeUndefined();
  h.set("Retry-After", "60");
  expect(retryDelay(h)).toBe(60);
  for (const v of ["86401", "0"]) {
    h.set("Retry-After", v);
    expect(retryDelay(h)).toBeUndefined();
  }
  h.append("Retry-After", "60");
  expect(retryDelay(h)).toBeUndefined();
});
test("offline_edits_require_explicit_resolution", () => {
  const s = local(),
    k = "acme.plugin";
  s.stage(k, null);
  expect(s.entries.get(k)?.pending).toBeDefined();
  expect(() => s.stage(k, value("not-a-version", k))).toThrow();
  expect(s.entries.get(k)?.pending?.edit).toBeNull();
  s.resolve(k, "discard");
  expect(s.entries.get(k)?.pending).toBeUndefined();
});
test("bare_plugin_ids_stage_like_dotted_ones", () => {
  const s = local();
  s.stage("tts", value("0.2.0", "tts"));
  expect(s.entries.get("tts")?.pending).toBeDefined();
  s.stage("tts", null);
  expect(s.entries.get("tts")?.pending?.edit).toBeNull();
});
test("remote_identical_to_a_pending_edit_resolves_without_conflict", () => {
  const s = local();
  s.stage(key, value("1.1.0"));
  s.apply(row(3, value("1.1.0")));
  expect(s.entries.get(key)?.pending).toBeUndefined();
  expect(s.entries.get(key)?.remote?.revision).toBe(3);
});
test("remote_identical_tombstone_resolves_a_pending_delete", () => {
  const s = local();
  s.stage(key, null);
  s.apply(row(4, null));
  expect(s.entries.get(key)?.pending).toBeUndefined();
});
test("differing_remote_still_requires_explicit_resolution", () => {
  const s = local();
  s.apply(row(2, value("1.0.0")));
  s.stage(key, value("1.1.0"));
  s.apply(row(3, value("2.0.0")));
  expect(s.entries.get(key)?.pending).toMatchObject({
    conflict: true,
    base: 2,
  });
  s.resolve(key, "rebase");
  expect(s.entries.get(key)?.pending).toMatchObject({
    conflict: false,
    base: 3,
  });
});
test("sync_export_rejects_inconsistent_or_unrecognized_records", () => {
  const good = { ...row(1, null), key: "acme.plugin" },
    exp = { schemaVersion: 1, cursor: 1, records: [good] };
  expect<unknown>(syncExport.parse(exp)).toEqual(exp);
  for (const bad of [
    { records: [good, good] },
    { cursor: 0 },
    { records: [{ ...good, collection: "other" }] },
    { records: [], cursor: 0, token: "secret" },
  ])
    expect(syncExport.safeParse({ ...exp, ...bad }).success).toBe(false);
});
test("account_export_is_account_bound_bounded_and_secret_free", () => {
  const exp = {
    schemaVersion: 1,
    profile: { id: "user-1", email: "user@example.test", name: "User" },
    cloudRoles: ["moderator"],
    publisherMemberships: [{ namespace: "acme", role: "owner" }],
    publisherKeysRequested: [],
    releasesSubmitted: [],
    uploadsRequested: [],
    reviewsRecorded: [],
    publicationRequests: [],
    ownershipTransfers: [],
    auditEventsByActor: [],
    yanksRecorded: [],
    advisoriesRecorded: [],
    sync: { schemaVersion: 1, cursor: 0, records: [] },
  };
  const schema = accountExport("user-1");
  expect<unknown>(schema.parse(exp)).toEqual(exp);
  expect(accountExport("user-2").safeParse(exp).success).toBe(false);
  expect(
    schema.safeParse({
      ...exp,
      publisherMemberships: [
        { ...exp.publisherMemberships[0], sessionToken: "secret" },
      ],
    }).success,
  ).toBe(false);
  expect(
    schema.safeParse({
      ...exp,
      publisherMemberships: [],
      cloudRoles: ["moderator", "owner"],
    }).success,
  ).toBe(false);
  expect(
    schema.safeParse({ ...exp, auditEventsByActor: Array(1001).fill({}) })
      .success,
  ).toBe(false);
});
test("pull_count_includes_final_and_empty_pages_and_preserves_legacy_api", async () => {
  const empty = { cursor: 2, changes: [], has_more: false };
  const responses = [
    { id: "alice" },
    {
      ...empty,
      changes: [
        row(1, value("1.0.0")),
        row(2, value("1.0.0", "acme.b", false)),
      ],
    },
    empty,
    { ...empty, cursor: 1 },
    empty,
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json(responses.shift()),
  });
  try {
    const c = await selectionClient(server.url.origin, "fixture=test");
    expect(await c.pullCount()).toEqual([false, 2]);
    const saved = c.read();
    expect(await c.pullCount()).toEqual([false, 0]);
    await expect(c.pullCount()).rejects.toThrow("Protocol");
    expect(c.read()).toEqual(saved);
    expect(await c.pull()).toBe(false);
    expect(c.read()).toEqual(saved);
    expect(responses).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
});
async function compete(version: string) {
  const db = new Database();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  try {
    const origin = server.url.origin,
      password = crypto.randomUUID();
    const app = await create(db, origin, password);
    server.reload({ fetch: (req) => app.fetch(req) });
    const signup = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Alice",
        email: "alice@example.test",
        password,
      }),
    });
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie()[0].split(";")[0];
    const a = await selectionClient(origin, cookie),
      b = await selectionClient(origin, cookie);
    for (const v of ["0.9.0", "1.0.0"]) {
      a.stage(key, value(v));
      await a.push(key);
    }
    expect(await b.pullCount()).toEqual([false, 2]);
    b.stage(key, value("1.1.0"));
    a.stage(key, value(version));
    await a.push(key);
    expect((await a.snapshot()).cursor).toBe(3);
    let result = "ok";
    try {
      await b.push(key);
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      result = e.message;
    }
    return { result, ...b.read() };
  } finally {
    await server.stop(true);
    db.close();
  }
}
test("push_conflict_that_the_feed_resolves_identically_succeeds_automatically", async () => {
  const state = await compete("1.1.0");
  expect(state.result).toBe("ok");
  expect(state.entries.get(key)?.pending).toBeUndefined();
  expect(state.entries.get(key)?.remote?.revision).toBe(3);
  expect(state.cursor).toBe(3);
});
test("push_conflict_with_a_different_remote_stays_manual", async () => {
  const state = await compete("2.0.0");
  expect(state.result).toBe("Conflict");
  expect(state.entries.get(key)?.pending).toMatchObject({
    base: 2,
    conflict: true,
  });
});
