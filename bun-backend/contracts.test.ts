import { test, expect } from "bun:test";
import {
  catalogToken,
  itemId,
  catalogPage,
  libraryPaths,
  libraryRecord,
  snapshot,
  changes,
} from "./contracts";
test("cursors_and_ids_are_bounded_to_the_wire_alphabet", () => {
  expect(catalogToken.safeParse("eyJrIjoxfQ==").success).toBe(true);
  for (const invalid of ["", "a b", "a".repeat(1025)])
    expect(catalogToken.safeParse(invalid).success).toBe(false);
  expect(itemId.safeParse("3f2c9a1e-8b7d-4c6e-9a0b-1d2e3f4a5b6c").success).toBe(
    true,
  );
  expect(itemId.safeParse("../etc").success).toBe(false);
});
test("page_shape_is_checked_before_forwarding", () => {
  const page = (kind: string, id: string) => ({
    items: [{ identity: { kind, id } }],
    nextCursor: null,
  });
  expect(catalogPage.safeParse(page("plugin", "acme.gift")).success).toBe(true);
  expect(catalogPage.safeParse(page("overlay", "x")).success).toBe(false);
  expect(catalogPage.safeParse({ items: [], nextCursor: 42 }).success).toBe(
    false,
  );
});
const sample = {
  schemaVersion: 1,
  origin: "ui",
  revision: "rev-1",
  snapshot: {},
  updatedAt: null,
};
test("library_paths", () => {
  expect(libraryPaths).toEqual({
    collection: "automation-profiles",
    key: "library",
    head: "api/v1/native/sync/head",
    changes: "api/v1/native/sync/changes",
    collectionPath: "api/v1/native/sync/collections/automation-profiles",
  });
});
test("library_record_round_trip", () => {
  const record = libraryRecord.parse({
    ...sample,
    snapshot: { events: [], actions: [] },
    updatedAt: 1700000000,
  });
  const encoded = JSON.parse(JSON.stringify(record));
  expect(encoded).toMatchObject({
    schemaVersion: 1,
    origin: "ui",
    updatedAt: 1700000000,
  });
  expect(libraryRecord.parse(encoded)).toEqual(record);
});
test("library_record_rejects_unknown_field", () => {
  expect(libraryRecord.safeParse({ ...sample, unexpected: true }).success).toBe(
    false,
  );
});
test("library_record_accepts_schema_versions_one_and_two", () => {
  for (const schemaVersion of [1, 2])
    expect(libraryRecord.safeParse({ ...sample, schemaVersion }).success).toBe(
      true,
    );
});
test("library_record_rejects_other_schema_version", () => {
  expect(libraryRecord.safeParse({ ...sample, schemaVersion: 3 }).success).toBe(
    false,
  );
});
test("library_record_rejects_invalid_origin", () => {
  expect(libraryRecord.safeParse({ ...sample, origin: "server" }).success).toBe(
    false,
  );
});
test("snapshots_and_changes_refuse_duplicates_and_invalid_revisions", () => {
  const r = {
    collection: "preferences",
    key: "desktop",
    revision: 1,
    deleted: false,
    value: { schemaVersion: 1, theme: "dark" },
  };
  const s = { schemaVersion: 2, cursor: 1, records: [r] };
  expect(snapshot.safeParse(s).success).toBe(true);
  s.records.push(r);
  expect(snapshot.safeParse(s).success).toBe(false);
  const page = { changes: [r], cursor: 1, has_more: false };
  expect(changes(0).safeParse(page).success).toBe(true);
  expect(changes(1).safeParse(page).success).toBe(false);
  page.cursor = 2;
  expect(changes(0).safeParse(page).success).toBe(false);
});
import { equivalentJson } from "./decimal-wire";
test("jsonb_numeric_equivalence_preserves_exact_decimal_wire_values", () => {
  for (const [a, b] of [
    ["1e18", "1000000000000000000"],
    ["1.0000000000000001e18", "1000000000000000100"],
    ["1.0", "1"],
    ["-0.0", "0"],
    ["1e-6", "0.000001"],
    [
      '{"data":[1e18,-0.0,{"n":1.0}],"text":"ñ"}',
      '{"text":"ñ","data":[1000000000000000000,0,{"n":1}]}',
    ],
  ]) {
    expect(equivalentJson(a, b)).toBe(true);
    expect(equivalentJson(b, a)).toBe(true);
  }
  for (const [a, b] of [
    ["18446744073709551615", "18446744073709551614"],
    ["18446744073709551615", "1.8446744073709552e19"],
    ["1.0000000000000001e18", "1000000000000000128"],
    ["1e18", "1000000000000000001"],
    ["[1,2]", "[2,1]"],
    ['{"n":1}', '{"n":"1"}'],
    ['{"n":1}', '{"n":1,"extra":null}'],
  ])
    expect(equivalentJson(a, b)).toBe(false);
});
