import { test, expect } from "bun:test";
import {
  backendEnv,
  cargoCommand,
  discover,
  extraEnv,
  forbidden,
  parseCargo,
  quoteIdentifier,
  resetTarget,
  threads,
  touchesBuildEnv,
} from "./planning";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("reset_needs_yes_and_never_names_the_dev_database", () => {
  const cfg = { database: "remake_dev", test_database: "cloud_test" };
  expect(() => resetTarget(cfg, cfg.database, false)).toThrow("--yes");
  expect(resetTarget(cfg, cfg.database, true)).toBe("cloud_test");
  expect(() =>
    resetTarget({ ...cfg, test_database: "remake_dev" }, cfg.database, true),
  ).toThrow("development database");
  expect(() =>
    resetTarget({ ...cfg, test_database: "cloud" }, "cloud", true),
  ).toThrow();
});
test("identifiers_are_quoted", () => {
  expect(quoteIdentifier("abc")).toBe('"abc"');
  expect(quoteIdentifier('a"b')).toBe('"a""b"');
});
test("database_tests_run_serially_unless_parallel_is_enabled", () => {
  expect(threads()).toBe(1);
  expect(threads(true)).toBeGreaterThanOrEqual(2);
  expect(threads(true)).toBeLessThanOrEqual(8);
});
test("cargo_commands_never_touch_the_users_build_environment", () => {
  const cmd = cargoCommand(["build", "-p", "cloud-api"]);
  expect(touchesBuildEnv(cmd)).toBe(false);
  const tampered = cargoCommand(["build"]);
  tampered.changes.set("RUSTFLAGS", "-C link-arg=-fuse-ld=mold");
  expect(touchesBuildEnv(tampered)).toBe(true);
  const cleared = cargoCommand(["build"]);
  cleared.changes.set("RUSTC_WRAPPER", undefined);
  expect(touchesBuildEnv(cleared)).toBe(true);
});
test("backend_env_never_carries_build_variables_and_respects_the_callers", () => {
  const vars = backendEnv(
    "postgres://cloud:pw@127.0.0.1:55432/cloud",
    "secret",
    true,
    { BIND_ADDR: "0.0.0.0:9" },
  );
  for (const k of forbidden) expect(vars).not.toHaveProperty(k);
  expect(vars).not.toHaveProperty("BIND_ADDR");
  expect(vars.DATABASE_URL).toBe("postgres://cloud:pw@127.0.0.1:55432/cloud");
  expect(vars.APP_ORIGIN).toBe("http://127.0.0.1:5173");
});
test("marked_database_tests_are_discovered_by_name", () => {
  const root = mkdtempSync(join(tmpdir(), "markers-")),
    src = join(root, "crates/cloud-api/src");
  try {
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "t.rs"),
      `#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL database in CLOUD_TEST_DATABASE_URL"]
async fn real_db_flow() {}
#[test]
#[ignore = "requires a running staging registry"]
fn needs_registry() {}
#[test]
fn plain() {}`,
    );
    expect(discover(root)).toEqual([
      { package: "cloud-api", name: "real_db_flow", extra_env: [] },
    ]);
    expect(
      extraEnv(
        "requires disposable CLOUD_TEST_DATABASE_URL and CLOUD_V2_APP_SDK_TEST_BIN",
      ),
    ).toEqual(["CLOUD_V2_APP_SDK_TEST_BIN"]);
    expect(
      extraEnv(
        "requires a dedicated PostgreSQL database in CLOUD_TEST_DATABASE_URL",
      ),
    ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true });
  }
});
test("output_is_folded_across_suites", () => {
  const result = parseCargo(`running 3 tests
test a::ok_one ... ok
test a::bad ... FAILED
test a::skipped ... ignored

failures:

---- a::bad stdout ----
thread 'a::bad' panicked at src/a.rs:9:5:
assertion left == right failed

failures:
    a::bad

test result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s

running 2 tests
test b::one ... ok
test b::two ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`);
  expect(result).toMatchObject({ passed: 3, failed: 1, ignored: 1, suites: 2 });
  expect(result.failures).toHaveLength(1);
  expect(result.failures[0].name).toBe("a::bad");
  expect(result.failures[0].message).toContain("assertion");
});
