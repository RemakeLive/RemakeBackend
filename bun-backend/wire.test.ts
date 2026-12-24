import { test, expect } from "bun:test";
import {
  rules,
  query,
  page,
  position,
  cursor,
  encode,
  catalogCursor,
  kinds,
  localized,
  envelope,
  status,
} from "./wire";
test("Clever generated API over reference bounds", () => {
  for (const n of [
    ...Array.from({ length: 1025 }, (_, i) => BigInt(i)),
    2n ** 63n - 1n,
    2n ** 64n - 1n,
  ]) {
    expect(rules.notification_limit(0, n)).toBe(50n);
    expect(rules.notification_limit(1, n)).toBe(
      n < 1n ? 1n : n > 100n ? 100n : n,
    );
    expect(rules.review_scan(n)).toBe(n === 0n ? 1n : n > 62n ? 500n : n * 8n);
    expect(rules.valid_page_size(n)).toBe(n >= 1n && n <= 50n);
  }
});
test("time_and_number_cursors_round_trip_at_microsecond_precision", () => {
  const p = { t: "2026-11-11T10:20:30.123456Z", id: crypto.randomUUID() };
  expect(position(cursor("assets", "u1", p), "assets", "u1")).toEqual(p);
  const scope = "overlay-revisions:x";
  expect(position(cursor(scope, "u1", { n: 7 }), scope, "u1", true)).toEqual({
    n: 7,
  });
});
test("foreign_scope_owner_shape_and_garbage_are_refused", () => {
  const c = cursor("assets", "u1", {
    t: new Date().toISOString(),
    id: crypto.randomUUID(),
  });
  for (const args of [
    [c, "overlays", "u1"],
    [c, "assets", "u2"],
    [c, "assets", "u1", true],
    ["not base64 !!", "assets", "u1"],
    [
      encode({
        v: 2,
        k: "assets",
        o: "0000000000000000",
        t: null,
        id: null,
        n: null,
      }),
      "assets",
      "u1",
    ],
    [cursor("s", "u1", { n: 0 }), "s", "u1", true],
  ] as const)
    expect(() => position(args[0], args[1], args[2], args[3])).toThrow();
});
test("requests_accept_only_limit_and_cursor", () => {
  expect(page("")).toEqual({ limit: 50, cursor: undefined });
  expect(page("limit=5&cursor=abc")).toEqual({ limit: 5, cursor: "abc" });
  for (const bad of [
    "limit=0",
    "limit=51",
    "limit=x",
    "limit=",
    "q=a",
    "limit=1&limit=2",
  ])
    expect(() => page(bad)).toThrow();
});
test("limits_are_bounded", () => {
  expect(page("").limit).toBe(50);
  for (const n of [0, 51]) expect(() => page("limit=" + n)).toThrow();
  expect(page("limit=50").limit).toBe(50);
});
test("query_keys_are_closed_and_duplicates_are_refused", () => {
  expect(query("q=a&kind=plugin", ["q", "kind"]).kind).toBe("plugin");
  for (const bad of ["q=a&bogus=1", "q=a&q=b"])
    expect(() => query(bad, ["q", "kind"])).toThrow();
  expect(query("q=gift%20alerts+x", ["q"]).q).toBe("gift alerts x");
});
test("cursor_roundtrips_and_rejects_garbage", () => {
  const data = {
    v: 1 as const,
    gen: 7,
    q: "gift",
    kind: null,
    target: null,
    rank: 1,
    id: "abc",
  };
  expect(catalogCursor(encode(data))).toEqual(data);
  for (const bad of [
    "not base64 !!",
    encode({ ...data, v: 2, gen: null, q: null, rank: 0, id: "" }),
  ])
    expect(() => catalogCursor(bad)).toThrow();
});
test("localized_text_prefers_english_then_stable_order", () => {
  expect(localized("  Hello  ", 100)).toBe("Hello");
  expect(localized({ es: "Hola", en: "Hi" }, 100)).toBe("Hi");
  expect(localized({ fr: "Bonjour", de: "Hallo" }, 100)).toBe("Hallo");
  expect(localized(7, 100)).toBeUndefined();
});
test("kinds_default_to_all_and_reject_unknown", () => {
  expect(kinds()).toEqual(["plugin", "profile", "template", "overlay"]);
  expect(kinds("overlay")).toEqual(["overlay"]);
  expect(() => kinds("unknown")).toThrow();
});
test("envelope_uses_documented_names_and_omits_absent_retry_hint", () =>
  expect(envelope("offline", "req-1")).toStrictEqual({
    code: "offline",
    requestId: "req-1",
    messageKey: "api.offline",
    retryable: true,
  }));
test("permanent_failures_are_not_retryable_and_map_to_distinct_statuses", () => {
  for (const code of ["unsupported", "conflict", "unauthorized"] as const)
    expect(envelope(code, "").retryable).toBeFalse();
  expect([status.unsupported, status.expired, status.conflict]).toEqual([
    501, 410, 409,
  ]);
});
import { fits } from "./wire";
test("Clever capacity rule against exact arithmetic and JS admission guard", () => {
  const values = [0n, 1n, 2n, 524288n, 33554432n, 2n ** 63n, 2n ** 64n - 1n];
  for (const used of values)
    for (const size of values)
      for (const max of values)
        expect(rules.fits(used, size, max)).toBe(used + size <= max);
  for (const n of [-1, NaN, Infinity, 2 ** 53, 0.5])
    expect(fits(n, 1, 10)).toBeFalse();
  expect(fits(1023, 1, 1024)).toBeTrue();
  expect(fits(1024, 1, 1024)).toBeFalse();
});
