import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Workspace, precondition, epoch } from "./workspace";
import { valid, keyOk, collection, collections, safe } from "./portable";
const doc = {
  templateVersion: 1,
  id: "gift-rule",
  title: "Gift rule",
  actions: [{ name: "Notify", typeId: "core.notify", config: {} }],
  event: { name: "Gift", trigger: "tiktok.gift" },
};
test("desktop_event_filters_survive_portable_validation", () => {
  const f = {
    path: "event.user.nickname",
    operator: "not-starts-with",
    value: "bot",
    quantifier: "all",
    as: "viewer_name",
  };
  const check = (changes: object) =>
    valid("rule-templates", doc.id, {
      ...doc,
      event: {
        ...doc.event,
        matchMode: "or",
        filters: [f],
        anyOf: [[f]],
        ...changes,
      },
    });
  expect(check({})).toBeTrue();
  for (const x of [
    { matchMode: "xor" },
    { anyOf: [[]] },
    { anyOf: [["not-a-filter"]] },
    { anyOf: Array(5).fill([f]) },
    { filters: Array(13).fill(f) },
  ])
    expect(check(x)).toBeFalse();
  for (const x of [{ as: "event" }, { as: "1viewer" }, { quantifier: "none" }])
    expect(check({ anyOf: [[{ ...f, ...x }]] })).toBeFalse();
});
test("desktop_v1_interchange_fixture_is_accepted", () => {
  const fixture = JSON.parse(
    readFileSync(
      "../tests/fixtures/templates/minecraft-gift-command.tiktemplate.json",
      "utf8",
    ),
  );
  expect(valid("rule-templates", fixture.id, fixture)).toBeTrue();
});
test("documents_and_portable_collections_validate", () => {
  expect(valid("rule-templates", doc.id, doc)).toBeTrue();
  expect(valid("rule-templates", "another-rule", doc)).toBeFalse();
  expect(
    valid("profiles", "gift-pack", {
      profileVersion: 1,
      id: "gift-pack",
      name: "Gift pack",
      templates: [{ template: doc }],
    }),
  ).toBeTrue();
  expect(
    valid("plugin-settings", "acme.plugin", {
      schemaVersion: 1,
      pluginId: "acme.plugin",
      settings: { volume: 50 },
    }),
  ).toBeTrue();
  expect(
    valid("preferences", "desktop", {
      schemaVersion: 1,
      locale: "es-PE",
      theme: "dark",
    }),
  ).toBeTrue();
});
test("workspace_accepts_manifest_ids_and_existing_keys_without_truncating_versions", () => {
  const version = "1.0.0+" + "a".repeat(122);
  expect(version).toHaveLength(128);
  for (const pluginId of ["hotkeys", "textintel", "ab..foo", "1.old"]) {
    for (const c of ["plugin-selections", "plugin-settings"])
      expect(keyOk(c, pluginId)).toBeTrue();
    expect(
      valid("plugin-selections", pluginId, {
        schemaVersion: 1,
        enabled: true,
        pluginId,
        version,
      }),
    ).toBeTrue();
  }
  for (const k of ["A.bad", "../outside"])
    expect(keyOk("plugin-selections", k)).toBeFalse();
  expect(
    valid("plugin-selections", "hotkeys", {
      schemaVersion: 1,
      enabled: true,
      pluginId: "hotkeys",
      version: version + "a",
    }),
  ).toBeFalse();
});
test("secrets_sources_and_unbounded_documents_are_refused", () => {
  for (const v of [
    { token: "secret" },
    { headers: { Authorization: "Bearer secret" } },
    { url: "https://user:pass@example.test" },
    { url: "https://example.test/?api_key=secret" },
    { registryUrl: "https://other.test" },
    { large: "a".repeat(8193) },
  ])
    expect(safe(v)).toBeFalse();
  expect(safe({ password: { secretRef: "minecraft" } })).toBeTrue();
  expect(
    safe({ headers: { Authorization: "{{ globals.authHeader }}" } }),
  ).toBeTrue();
  expect(
    valid("rule-templates", doc.id, {
      ...doc,
      actions: [{ ...doc.actions[0], script: "unknown" }],
    }),
  ).toBeFalse();
  let deep: unknown = 0;
  for (let i = 0; i < 26; i++) deep = [deep];
  expect(safe(deep)).toBeFalse();
});
const variable = (name: string, type: string, value: unknown) => ({
  schemaVersion: 1,
  name,
  type,
  value,
});
test("variables_accept_each_type_with_a_matching_value", () => {
  for (const [name, type, value] of [
    ["commandPort", "number", 46665],
    ["ratio", "number", 0.25],
    ["negative", "number", -3],
    ["_flag", "boolean", false],
    ["greeting.text-1_a", "text", "hola"],
    ["empty", "text", ""],
    ["tags", "list", ["a", "b"]],
    ["none", "list", []],
    ["A1._-b", "text", "x"],
  ] as const) {
    expect(valid("variables", name, variable(name, type, value))).toBeTrue();
    expect(keyOk("variables", name)).toBeTrue();
  }
  expect(["variables", "preferences", "secrets"].map(collection)).toEqual([
    true,
    true,
    false,
  ]);
  expect(collections).not.toContain("variables");
});
test("variables_refuse_secrets_wrong_types_bad_names_and_oversize_values", () => {
  const check = (v: unknown) => valid("variables", "a", v);
  for (const [type, v] of [
    ["secret", "hunter2"],
    ["password", "x"],
    ["Text", "x"],
    ["text", 1],
    ["number", "1"],
    ["number", null],
    ["boolean", "true"],
    ["list", "a,b"],
    ["list", [1]],
    ["list", [["nested"]]],
    ["text", "a".repeat(4097)],
    ["list", Array(101).fill("a")],
    ["list", ["a".repeat(257)]],
    ["text", "Bearer abcdef"],
    ["text", "https://user:pw@example.test/"],
    ["text", "-----BEGIN PRIVATE KEY-----"],
  ] as const)
    expect(check(variable("a", type, v))).toBeFalse();
  for (const type of ["secret", "password"])
    expect(
      valid("variables", "apiKey", variable("apiKey", type, "x")),
    ).toBeFalse();
  for (const v of ["a".repeat(4096), Array(100).fill("a"), ["ñ".repeat(256)]])
    expect(
      check(variable("a", typeof v === "string" ? "text" : "list", v)),
    ).toBeTrue();
  for (const k of [
    "",
    "9lives",
    "has space",
    "semi;colon",
    "slash/a",
    "{{ x }}",
    "é",
    "k".repeat(65),
  ])
    expect(keyOk("variables", k)).toBeFalse();
  expect(keyOk("variables", "k".repeat(64))).toBeTrue();
  const d = variable("a", "text", "x");
  for (const v of [
    { ...d, name: "b" },
    { ...d, secret: true },
    { ...d, schemaVersion: 2 },
    { schemaVersion: 1, name: "a", type: "text" },
    { schemaVersion: 1, name: "a", value: "x" },
    ["a"],
  ])
    expect(check(v)).toBeFalse();
});
test("only_one_canonical_strong_precondition_is_accepted", () => {
  for (const v of ["1", 'W/"1"', '"01"', '"0"', "*", '"1","2"'])
    expect(() => precondition(new Headers({ "if-match": v }))).toThrow();
  const h = new Headers({ "if-match": '"42"' });
  expect(precondition(h)).toBe(42n);
  h.append("if-match", '"42"');
  expect(() => precondition(h)).toThrow();
  expect(() => precondition(new Headers())).toThrow("428");
});
test("optional_epoch_requires_one_canonical_nonnegative_i64", () => {
  expect(epoch(null)).toBeNull();
  for (const v of ["", "00", "+1", "-1", "1 ", "1,2", "9223372036854775808"])
    expect(() => epoch(v)).toThrow();
  for (const v of ["0", "1", "9223372036854775807"]) {
    expect(epoch(v)).toBe(BigInt(v));
    expect(() => epoch(v + "," + v)).toThrow();
  }
});
const quota = {
  maxRecords: 4,
  maxBytes: 16384,
  maxChanges: 3,
  maxChangeBytes: 16384,
};
function fixture() {
  const db = new Database();
  db.exec(readFileSync("schema.sql", "utf8"));
  return new Workspace(db, "user");
}
const pref = [
  "preferences",
  "desktop",
  { schemaVersion: 1, theme: "dark" },
] as const;
test("sqlite_workspace_mutates_feeds_and_snapshots_atomically", () => {
  const s = fixture();
  expect(s.mutate(...pref, null, null, quota).created).toBeTrue();
  expect(s.state().cursor).toBe(1);
  expect(s.get("preferences", "desktop")?.revision).toBe(1);
  expect(s.changes(0).changes).toHaveLength(1);
  expect(s.changes(0).cursor).toBe(1);
  expect(s.snapshot().cursor).toBe(1);
  expect(s.snapshot().records).toHaveLength(1);
  s.db.close();
});
test("sqlite_workspace_epochs_preconditions_and_noops_match_contracts", () => {
  const s = fixture();
  expect(s.advance(true)).toBe("1");
  expect(() => s.mutate(...pref, null, null, quota)).toThrow("428");
  expect(s.mutate(...pref, null, 1n, quota).created).toBeTrue();
  expect(s.mutate(...pref, 1n, 1n, quota).created).toBeFalse();
  expect(s.state().cursor).toBe(1);
  s.db.close();
});
test("sqlite_workspace_retention_refuses_missing_suffix", () => {
  const s = fixture();
  for (let i = 0; i < 4; i++)
    s.mutate(
      "variables",
      "key" + i,
      variable("key" + i, "number", i),
      null,
      null,
      quota,
    );
  expect(s.state().cursor).toBe(4);
  expect(() => s.changes(0)).toThrow("expired");
  expect(s.changes(1).changes.every((r) => r.revision > 1)).toBeTrue();
  s.db.close();
});
