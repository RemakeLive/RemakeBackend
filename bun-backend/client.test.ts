import { test, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  symlinkSync,
  copyFileSync,
  unlinkSync,
  mkdirSync,
  rmdirSync,
  statSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ClientStore, maxSize } from "./client-store";
import {
  stage,
  initial,
  apply,
  acknowledge,
  prepare,
  stateSchema,
  readyRemote,
} from "./client-state";
import { client, catalog } from "./client";
import { Database } from "bun:sqlite";
import { create } from "./app";
const origin = "https://cloud.example",
  accountId = "account",
  c = "plugin-selections",
  k = "test.plugin";
const roots: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "state-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true });
});
const open = (root: string, account = accountId, url = origin) =>
  new ClientStore(root, { origin: url, accountId: account });
const state = (id = accountId) => initial(origin, id);
const value = (enabled = true) => ({
  schemaVersion: 1,
  pluginId: k,
  version: "1.0.0",
  enabled,
});
const row = (revision: number, enabled: boolean) => ({
  collection: c,
  key: k,
  revision,
  deleted: false,
  value: value(enabled),
});
const page = (cursor: number, enabled: boolean) => ({
  cursor,
  changes: [row(cursor, enabled)],
  has_more: false,
});
function worker(root: string, mode: string, id = "") {
  return Bun.spawn([process.execPath, "store-worker.ts", root, mode, id], {
    stdout: "pipe",
    stderr: "inherit",
  });
}
async function contend(root: string, mode: string) {
  const procs = ["2", "3"].map((id) => worker(root, mode, id));
  for (
    let i = 0;
    i < 1000 && !(existsSync(root + "/ready2") && existsSync(root + "/ready3"));
    i++
  )
    await Bun.sleep(2);
  expect(existsSync(root + "/ready2") && existsSync(root + "/ready3")).toBe(
    true,
  );
  writeFileSync(root + "/go", "");
  const results = await Promise.all(
    procs.map(async (p) => JSON.parse(await new Response(p.stdout).text())),
  );
  expect(results.map((r) => r.status).sort()).toEqual([
    "ConcurrentChange",
    "ok",
  ]);
  return results;
}
test("state_survives_restart_and_stale_writers_cannot_overwrite", async () => {
  const root = temp(),
    store = new ClientStore(root),
    s = state("account-1");
  stage(s, c, "acme.plugin", { ...value(), pluginId: "acme.plugin" });
  expect(store.load()).toBeNull();
  expect(store.save(null, s).generation).toBe(1);
  for (const name of ["sync-state.json", "sync-state.lock"])
    expect(statSync(join(root, name)).mode & 0o077).toBe(0);
  expect(new ClientStore(root).load()?.state).toEqual(s);
  expect(() => store.save(null, s)).toThrow("ConcurrentChange");
  await contend(root, "legacy");
  const latest = store.load()!;
  expect(latest.generation).toBe(2);
  expect(latest.state.entries[0].pending).toBeDefined();
  expect(() =>
    store.save(2, { ...latest.state, accountId: "different" }),
  ).toThrow("WrongIdentity");
  expect(store.load()?.generation).toBe(2);
});
test("corrupt_or_future_state_is_not_overwritten", () => {
  const store = new ClientStore(temp()),
    s = state();
  store.save(null, s);
  writeFileSync(
    store.path,
    JSON.stringify({
      formatVersion: 1,
      generation: 1,
      state: { ...s, token: "do-not-persist" },
    }),
  );
  expect(() => store.load()).toThrow("InvalidState");
  expect(() => store.save(1, s)).toThrow("InvalidState");
  writeFileSync(
    store.path,
    JSON.stringify({ formatVersion: 99, generation: 1 }),
  );
  expect(() => store.load()).toThrow("InvalidState");
});
test("rejects_public_directory_and_symlinked_state", () => {
  const dir = temp();
  chmodSync(dir, 0o755);
  expect(() => new ClientStore(dir)).toThrow("UnsafeDirectory");
  chmodSync(dir, 0o700);
  const store = new ClientStore(dir);
  symlinkSync("elsewhere", store.path);
  expect(() => store.load()).toThrow("UnsafeDirectory");
});
test("origin_account_partitions_preserve_all_pending_and_reject_foreign_state", () => {
  const root = temp(),
    a = open(root, "account-a"),
    b = open(root, "account-b"),
    other = open(root, "account-a", "https://other.example");
  const sa = state("account-a"),
    sb = state("account-b");
  stage(sa, c, k, value());
  stage(sb, c, k, null);
  a.save(null, sa);
  b.save(null, sb);
  expect(a.directory).not.toBe(b.directory);
  expect(a.directory).not.toBe(other.directory);
  expect(other.load()).toBeNull();
  expect(a.load()?.state).toEqual(sa);
  expect(b.load()?.state).toEqual(sb);
  expect(() => a.save(1, sb)).toThrow("WrongIdentity");
  expect(a.load()?.generation).toBe(1);
  copyFileSync(a.path, other.path);
  expect(() => other.load()).toThrow("WrongIdentity");
});
test("concurrent_generation_cas_has_one_winner_and_retains_the_other_staged_copy", async () => {
  const root = temp(),
    store = open(root);
  store.save(null, state());
  expect((await contend(root, "workspace")).map((r) => r.pending)).toEqual([
    1, 1,
  ]);
  expect(store.load()?.generation).toBe(2);
});
test("operation_lock_serializes_network_work_but_not_state_staging_and_is_identity_scoped", () => {
  const root = temp(),
    a = open(root),
    b = open(root),
    foreign = open(root, "other");
  const release = a.lock(true)!,
    other = foreign.lock(true)!;
  expect(b.lock(true)).toBeNull();
  const s = state();
  stage(s, c, k, null);
  b.save(null, s);
  expect(a.load()?.state).toEqual(s);
  release();
  const free = b.lock(true);
  expect(free).not.toBeNull();
  free!();
  other();
});
test("workspace_locks_contend_across_processes", async () => {
  const root = temp(),
    store = open(root),
    op = store.lock(true)!,
    guard = store.lock()!;
  const p = worker(root, "busy");
  expect(await p.exited).toBe(0);
  expect(await new Response(p.stdout).text()).toContain("contention-checked");
  op();
  guard();
});
test("invalid_unknown_format_deep_or_oversized_files_fail_without_replacement", () => {
  const store = open(temp());
  for (const data of [
    "{broken",
    JSON.stringify({ formatVersion: 3, generation: 1, state: state() }),
    "[".repeat(65) + "0" + "]".repeat(65),
  ]) {
    writeFileSync(store.path, data, { mode: 0o600 });
    expect(() => store.load()).toThrow("InvalidState");
    expect(() => store.save(null, state())).toThrow();
    expect(readFileSync(store.path, "utf8")).toBe(data);
  }
  truncateSync(store.path, maxSize + 1);
  expect(() => store.load()).toThrow("InvalidState");
});
test("state_namespace_and_files_refuse_nonprivate_paths_and_symlinks", () => {
  const dir = temp();
  chmodSync(dir, 0o755);
  expect(() => open(dir)).toThrow("UnsafeDirectory");
  const safe = open(temp()),
    external = join(temp(), "external");
  writeFileSync(external, "unrelated");
  symlinkSync(external, safe.path);
  expect(() => safe.load()).toThrow("UnsafeDirectory");
  unlinkSync(safe.path);
  safe.save(null, state());
  chmodSync(safe.path, 0o644);
  expect(() => safe.load()).toThrow("UnsafeDirectory");
  expect(readFileSync(external, "utf8")).toBe("unrelated");
});
test("guarded_publication_rejection_preserves_previous_generation", () => {
  const store = open(temp()),
    s = state(),
    next = state();
  store.save(null, s);
  stage(next, c, k, value());
  expect(() =>
    store.save(1, next, () => {
      throw Error("InvalidState");
    }),
  ).toThrow("InvalidState");
  expect(store.load()).toMatchObject({ generation: 1, state: s });
  expect(() => store.save(1, next, () => {})).toThrow("InvalidState");
  expect(store.load()?.state).toEqual(s);
  expect(store.save(1, next, (p) => p()).generation).toBe(2);
  let invoked = false;
  expect(() =>
    store.save(1, s, () => {
      invoked = true;
    }),
  ).toThrow("ConcurrentChange");
  expect(invoked).toBe(false);
  expect(store.load()?.state).toEqual(next);
});
test("guard_cannot_hide_failed_or_repeated_publication", () => {
  const store = open(temp()),
    s = state();
  expect(() =>
    store.save(null, s, (p) => {
      mkdirSync(store.path);
      expect(p).toThrow();
    }),
  ).toThrow("InvalidState");
  rmdirSync(store.path);
  expect(store.load()).toBeNull();
  expect(() =>
    store.save(null, s, (p) => {
      p();
      expect(p).toThrow();
    }),
  ).toThrow("InvalidState");
  expect(store.load()?.state).toEqual(s);
});
test("durable_unknown_and_frozen_base_survive_restart_and_v1_file_is_untouched", () => {
  const root = temp(),
    store = open(root),
    s = state(),
    legacy = join(root, "sync-state.json");
  writeFileSync(legacy, "existing-v1-state-must-stay");
  apply(s, page(1, false));
  stage(s, c, k, value());
  prepare(s, c, k);
  apply(s, page(2, true));
  expect(store.save(null, s).generation).toBe(1);
  const loaded = open(root).load()!.state;
  expect(loaded).toEqual(s);
  expect(loaded.entries[0].pending).toMatchObject({
    status: "unconfirmed",
    base: row(1, false),
  });
  expect(() => prepare(loaded, c, k)).toThrow();
  expect(readFileSync(legacy, "utf8")).toBe("existing-v1-state-must-stay");
});
test("product_workspace_upgrade_preserves_pending_and_rejects_downgrade", () => {
  const root = temp(),
    store = open(root),
    s = state();
  stage(s, c, k, value());
  prepare(s, c, k);
  stage(s, c, k, value(false));
  store.save(null, s);
  expect(JSON.parse(readFileSync(store.path, "utf8")).formatVersion).toBe(2);
  const guarded = store.load()!.state;
  guarded.guarded = true;
  expect(store.save(1, guarded).generation).toBe(2);
  expect(JSON.parse(readFileSync(store.path, "utf8")).formatVersion).toBe(3);
  const reopened = open(root);
  expect(reopened.load()?.state).toEqual(guarded);
  expect(reopened.load()?.state.entries).toEqual(s.entries);
  expect(() => reopened.save(2, s)).toThrow("InvalidState");
  expect(reopened.load()?.state).toEqual(guarded);
});
test("fenced_product_request_and_newer_edit_survive_restart_with_exact_epoch", () => {
  const root = temp(),
    s = state();
  s.guarded = true;
  apply(s, page(1, false));
  stage(s, c, k, value(), {
    sourceGeneration: 1,
    decisionDigest: "a".repeat(64),
  });
  const epoch = {
    origin,
    accountId,
    writeEpoch: "9007199254740993",
    epochRequired: true,
  };
  const wrong = prepare(structuredClone(s), c, k, {
    ...epoch,
    writeEpoch: "9007199254740994",
  });
  const ticket = prepare(s, c, k, epoch);
  stage(s, c, k, value(false), {
    sourceGeneration: 2,
    decisionDigest: "b".repeat(64),
  });
  open(root).save(null, s);
  const loaded = open(root).load()!.state;
  expect(loaded).toEqual(s);
  const entry = loaded.entries[0];
  expect(entry.pending).toMatchObject({ status: "unconfirmed", epoch });
  expect(ticket.epoch).toEqual(epoch);
  expect(entry.next).toBeDefined();
  expect(() => acknowledge(loaded, wrong, row(2, true))).toThrow();
  acknowledge(loaded, ticket, row(2, true));
  expect(entry.pending?.status).toBe("queued");
  expect(entry.pending?.epoch).toBeUndefined();
  expect(entry.next).toBeUndefined();
});
test("all_five_collections_use_composite_keys_and_refuse_invalid_portable_data_atomically", () => {
  const s = state(),
    template = {
      templateVersion: 1,
      id: "same",
      title: "Template",
      actions: [
        { name: "Log", typeId: "core.log", config: { message: "safe" } },
      ],
      event: { name: "Event", trigger: "tiktok.chat" },
    };
  stage(s, c, k, value(false));
  stage(s, "plugin-settings", k, {
    schemaVersion: 1,
    pluginId: k,
    settings: { volume: 0.5 },
  });
  stage(s, "rule-templates", "same", template);
  stage(s, "profiles", "same", {
    profileVersion: 1,
    id: "same",
    name: "Profile",
    templates: [{ template }],
  });
  stage(s, "preferences", "desktop", { schemaVersion: 1, theme: "dark" });
  expect(s.entries).toHaveLength(5);
  const before = stateSchema.parse(s);
  expect(() => stage(s, "unknown", "same", null)).toThrow();
  expect(() =>
    stage(s, "plugin-settings", k, {
      schemaVersion: 1,
      pluginId: k,
      settings: { apiKey: "literal-secret" },
    }),
  ).toThrow();
  expect(s).toEqual(before);
});
test("queued_edit_that_the_remote_already_holds_resolves_without_conflict", () => {
  const s = state();
  stage(s, c, k, value());
  apply(s, page(1, true));
  expect(s.entries[0].pending).toBeUndefined();
  expect(s.entries[0].remote?.revision).toBe(1);
});
test("queued_edit_against_a_different_remote_stays_a_manual_conflict", () => {
  const s = state();
  stage(s, c, k, value());
  apply(s, page(1, false));
  expect(s.entries[0].pending?.status).toBe("conflict");
});
test("product_guarded_state_keeps_identical_remote_edits_explicit", () => {
  const s = state();
  stage(s, c, k, value());
  s.guarded = true;
  apply(s, page(1, true));
  expect(s.entries[0].pending?.status).toBe("conflict");
});
test("prepared_request_is_frozen_and_own_ack_retains_newer_local_edit_without_skipping_cursor", () => {
  const s = state();
  apply(s, page(1, false));
  const original = stage(s, c, k, value()),
    ticket = prepare(s, c, k);
  expect(ticket.generation).toBe(original);
  expect(ticket.base?.revision).toBe(1);
  const newer = stage(s, c, k, value(false));
  expect(newer).toBeGreaterThan(original);
  expect(s.entries[0].pending?.value).toEqual(ticket.value);
  acknowledge(s, ticket, row(2, true));
  expect(s.entries[0].pending).toMatchObject({
    generation: newer,
    base: { revision: 2 },
    status: "queued",
  });
  expect(s.cursor).toBe(1);
  expect(readyRemote(s)).toHaveLength(0);
  expect(() => acknowledge(s, ticket, row(2, true))).toThrow();
  apply(s, page(2, true));
  expect(s.cursor).toBe(2);
  acknowledge(s, prepare(s, c, k), row(3, false));
  expect(readyRemote(s)).toHaveLength(1);
  expect(s.cursor).toBe(2);
  expect(stateSchema.safeParse(s).success).toBe(true);
});
test("loopback client persists, pushes, reads anonymous catalog and pulls a deletion", async () => {
  const db = new Database(),
    root = temp();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  try {
    const base = server.url.origin,
      secret = crypto.randomUUID();
    const app = await create(db, base, secret);
    server.reload({ fetch: (req) => app.fetch(req) });
    const signup = await fetch(base + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        email: "client@example.test",
        password: secret,
      }),
    });
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie()[0].split(";")[0];
    const a = await client(root, base, cookie);
    a.stage(c, k, value());
    const b = await client(root, base, cookie);
    expect((await b.push(c, k)).revision).toBe(1);
    expect((await a.pull()).cursor).toBe(1);
    expect((await b.snapshot()).records).toEqual([row(1, true)]);
    b.stage(c, k, null);
    expect((await a.push(c, k)).deleted).toBe(true);
    expect((await b.pull()).cursor).toBe(2);
    expect(a.store.load()?.state.entries[0].pending).toBeUndefined();
    const pages = [];
    for await (const items of catalog(base)) pages.push(items);
    expect(pages).toEqual([[]]);
  } finally {
    await server.stop(true);
    db.close();
  }
});
