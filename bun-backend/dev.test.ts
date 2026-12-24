import { test, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { inspect } from "node:util";
import {
  identifier,
  config,
  connection,
  databaseUrl,
  overall,
  finish,
  exitCode,
  statuses,
  timestamp,
  treeHash,
  clean,
} from "./dev";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true });
});
const fine = 'test("t::fine",()=>{})';
function workspace(src = "") {
  const root = mkdtempSync(join(tmpdir(), "remake-"));
  roots.push(root);
  const write = (p: string, data: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), data);
  };
  if (src)
    write("example.test.ts", 'import {test,expect} from "bun:test";' + src);
  function cli(...args: string[]) {
    const proc = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "dev.ts"), ...args],
      {
        cwd: root,
        env: {
          REMAKE_DEV_ROOT: root,
          DATABASE_URL: "postgres://cloud:pw@127.0.0.1:59999/cloud",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exit: proc.exitCode,
      out: JSON.parse(proc.stdout.toString() || "null"),
      error: proc.stderr.toString(),
    };
  }
  return {
    root,
    write,
    cli,
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    has: (p: string) => existsSync(join(root, ".devtools", p)),
  };
}
test("a_failing_test_gives_a_non_zero_exit_and_names_the_failure", () => {
  const r = workspace(fine + ';test("t::broken",()=>expect(1).toBe(2))').cli(
    "--json",
    "test",
  );
  expect(r.exit).toBe(1);
  expect(r.out.runs[0]).toMatchObject({
    kind: "unit",
    status: "failed",
    passed: 1,
    failed: 1,
    failures: [{ name: "t::broken" }],
  });
});
test("passing_tests_exit_zero_with_real_counts", () => {
  const r = workspace(fine + ';test("b",()=>{})').cli(
    "--json",
    "test",
    "--unit",
  );
  expect(r.exit).toBe(0);
  expect(r.out.runs[0]).toMatchObject({ passed: 2, status: "passed" });
});
test("a_run_with_no_tests_is_skipped_never_passed", () => {
  expect(workspace().cli("--json", "test").out.runs[0].status).toBe("skipped");
});
test("report_is_versioned_json_and_does_not_invent_results", () => {
  const { cli, has } = workspace(fine);
  expect(cli("report", "--format", "json").out).toMatchObject({
    schema_version: 1,
    project: "RemakeBackend",
    tests: { status: "not_run", passed: 0 },
    build: { status: "not_run" },
    database: { installed: false },
  });
  cli("--json", "test");
  const r = cli("report").out;
  expect(r.tests).toMatchObject({ status: "passed", passed: 1 });
  expect(typeof r.platform.os).toBe("string");
  expect(typeof r.rust.rustc).toBe("string");
  expect(r.bun).toBe(Bun.version);
  expect(has("reports/latest.json")).toBe(true);
});
test("db_up_without_an_install_explains_how_to_install_and_fails", () => {
  const r = workspace().cli("db", "up");
  expect(r.exit).toBe(1);
  expect(r.error).toContain("db install");
});
test("doctor_fails_when_pgrust_is_missing_and_says_so_in_json", () => {
  const r = workspace().cli("--json", "doctor");
  expect(r.exit).toBe(1);
  expect(r.out.ok).toBe(false);
  expect(r.out.checks).toContainEqual({ name: "pgrust-binary", level: "fail" });
});
test("status_of_an_uninstalled_database_is_a_clean_report_not_an_error", () => {
  const r = workspace().cli("db", "status");
  expect(r.exit).toBe(0);
  expect(r.out).toEqual({ installed: false, running: false, healthy: null });
});
test("setup_creates_the_config_and_the_gitignore_entry_once", () => {
  const { write, cli, read } = workspace();
  write(".gitignore", "/target");
  for (let i = 0; i < 2; i++) expect(cli("setup").exit).toBe(0);
  expect(read("devtools.toml")).toContain("port = 55432");
  expect(read("devtools.toml")).toContain("auto_build = false");
  expect(read("devtools.toml")).not.toContain("password");
  expect(read(".gitignore")).toBe("/target\n.devtools/\n");
});
const kept = [
  "bin/pgrust/postgres",
  "database/dev/PG_VERSION",
  "state/pgrust.pid",
  "logs/pgrust.log",
];
test("clean_removes_generated_files_and_keeps_the_install_and_data", () => {
  const { cli, write, has } = workspace(fine);
  cli("--json", "test");
  cli("report");
  for (const p of kept) write(".devtools/" + p, "data");
  expect(cli("clean").exit).toBe(0);
  expect(has("reports/latest.json")).toBe(false);
  expect(has("state/last_tests.json")).toBe(false);
  for (const p of kept) expect(has(p)).toBe(true);
});
test("clean_keeps_the_install_the_database_and_the_pid", () => {
  const { root, write, has } = workspace();
  for (const p of [...kept, "reports/latest.json", "state/last_tests.json"])
    write(".devtools/" + p, "data");
  expect(clean(join(root, ".devtools")).removed).toHaveLength(2);
  for (const p of kept) expect(has(p)).toBe(true);
  expect(has("reports/latest.json")).toBe(false);
});
test("config_defaults_follow_the_plan_and_reject_auto_build", () => {
  expect(config().database).toMatchObject({ port: 55432, auto_build: false });
  expect(() => config("[database]\nauto_build=true")).toThrow("auto_build");
  expect(() => config('[database]\ntest_database="remake_dev"')).toThrow();
});
test("partial_toml_uses_defaults", () => {
  expect(config("[database]\nport=6000")).toMatchObject({
    database: { port: 6000, database: "remake_dev" },
    tests: { timeout_seconds: 120 },
  });
});
test("database_url_valid", () => {
  const c = connection(
    "postgres://cloud:local-only-password@localhost:5433/cloud",
  );
  expect(c).toMatchObject({ user: "cloud", database: "cloud", port: 5433 });
  expect(c.password).toBe("local-only-password");
});
test("database_url_default_port", () => {
  expect(connection("postgres://cloud:pw@127.0.0.1/cloud").port).toBe(5432);
});
test("database_url_rejects_remote_injection_and_missing_password", () => {
  expect(() => connection("postgres://cloud:pass@example.com/cloud")).toThrow(
    "localhost",
  );
  expect(() =>
    connection("postgres://cloud:pass@localhost/cloud%22%3Bdrop"),
  ).toThrow("identifiers");
  expect(() => connection("postgres://cloud@localhost/cloud")).toThrow();
});
test("url_options_require_a_database", () => {
  expect(() => connection("postgres://u:p@localhost/db")).not.toThrow();
  expect(() => connection("postgres://u:p@localhost/")).toThrow();
});
test("debug_never_prints_the_password", () => {
  const c = connection("postgres://cloud:secret-pw@localhost/cloud");
  for (const text of [inspect(c), JSON.stringify(c), Bun.inspect(c)])
    expect(text).not.toContain("secret-pw");
});
test("database_urls_encode_credentials", () => {
  expect(
    databaseUrl(
      { user: "cloud", password: "p@ss:w/rd", host: "127.0.0.1", port: 55432 },
      "cloud_test",
    ),
  ).toBe("postgres://cloud:p%40ss%3Aw%2Frd@127.0.0.1:55432/cloud_test");
});
test("identifiers", () => {
  expect(identifier.safeParse("remake_dev").success).toBe(true);
  for (const s of ["Remake", 'a"; drop', ""])
    expect(identifier.safeParse(s).success).toBe(false);
});
test("rfc3339_known_values", () => {
  expect([0, 951782400, 1700000000].map(timestamp)).toEqual([
    "1970-01-01T00:00:00Z",
    "2000-02-29T00:00:00Z",
    "2023-11-14T22:13:20Z",
  ]);
});
test("tree_hash_ignores_skipped_names_and_is_stable", () => {
  const { write, root } = workspace();
  write("a", "1");
  write("sub/b", "2");
  const hash = () => treeHash(root, ["manifest.json"]),
    first = hash();
  write("manifest.json", "x");
  expect(hash()).toBe(first);
  write("sub/b", "3");
  expect(hash()).not.toBe(first);
});
test("overall_status_never_calls_an_empty_history_a_pass", () => {
  expect(
    [
      [],
      ["not_run"],
      ["passed", "unsupported"],
      ["passed", "failed"],
      ["unsupported"],
      ["skipped"],
    ].map(overall),
  ).toEqual([
    "not_run",
    "not_run",
    "passed",
    "failed",
    "unsupported",
    "skipped",
  ]);
});
test("a_run_that_executed_nothing_is_not_a_pass", () => {
  expect(finish(0, 0, 0)).toBe("skipped");
  const pass = { kind: "unit", status: finish(4, 0, 0) },
    fail = { kind: "unit", status: finish(1, 1, 101) };
  expect(pass.status).toBe("passed");
  expect(fail.status).toBe("failed");
  expect(exitCode([pass])).toBe(0);
  expect(exitCode([pass, fail])).toBe(1);
  expect(exitCode([pass, { kind: "integration", status: "not_run" }])).toBe(1);
  expect(exitCode([pass, { kind: "e2e", status: "unsupported" }])).toBe(0);
});
test("statuses_serialize_as_stable_snake_case", () => {
  expect(JSON.stringify(statuses[4])).toBe('"not_run"');
  expect(JSON.stringify(statuses[3])).toBe('"unsupported"');
});
import { belongs, health, listening, pgrust } from "./diagnostics";
test("scripts_that_export_build_variables_are_reported_but_not_changed", () => {
  const w = workspace(),
    body =
      '#!/bin/bash\n# export RUSTFLAGS=ignored comment\nexport RUSTC_WRAPPER=kache\nexport RUSTFLAGS="$RUSTFLAGS -C x"\n';
  w.write("scripts/dev.sh", body);
  const items = w.cli("env").out.influences;
  expect(
    items
      .filter((i: any) => /dev\.sh:[34]$/.test(i.source))
      .map((i: any) => i.name),
  ).toEqual(["RUSTC_WRAPPER", "RUSTFLAGS"]);
  expect(items.some((i: any) => i.source.endsWith("dev.sh:2"))).toBe(false);
  expect(w.read("scripts/dev.sh")).toBe(body);
});
test("cargo_config_keys_that_affect_fingerprints_are_found", () => {
  const w = workspace();
  w.write(
    ".cargo/config.toml",
    '[build]\nrustc-wrapper = "kache"\n# linker = "nope"\n',
  );
  const items = w.cli("env").out.influences;
  expect(items.some((i: any) => i.name === "rustc-wrapper")).toBe(true);
  expect(
    items.some((i: any) => i.name === "linker" && i.source.includes(w.root)),
  ).toBe(false);
});
test("the_backend_set_never_contains_the_tools_or_the_old_launcher", () => {
  const packages = workspace().cli("env").out.reference_packages;
  expect(packages).toContain("cloud-api");
  for (const pkg of packages) expect(pkg).not.toMatch(/devtools|pgrust/);
});
test("only_backend_changes_restart_the_backend", () => {
  const w = workspace();
  const yes = [
    "crates/cloud-api/src/main.rs",
    "crates/cloud-storage/Cargo.toml",
    "migrations/20261102000001_publishers.sql",
    "Cargo.lock",
  ];
  const no = [
    "crates/devtools/src/main.rs",
    "crates/devtools-core/src/dev.rs",
    "target/debug/foo.rs",
    ".devtools/logs/pgrust.log",
    ".git/HEAD",
    "web/admin/src/app.ts",
    "vendor/pgrust/crates/x/src/lib.rs",
    "crates/cloud-api/src/notes.md",
  ];
  expect(
    w.cli("changes", ...[...yes, ...no].map((s) => join(w.root, s))).out
      .reference_backend,
  ).toEqual(yes.map((s) => join(w.root, s)));
});
test("our_own_pid_belongs_to_the_test_binary_and_not_to_something_else", () => {
  expect(belongs(process.pid, process.execPath)).toBe(true);
  expect(belongs(process.pid, "/bin/sh")).toBe(false);
  expect(belongs(4294967294, process.execPath)).toBe(false);
});
test("identity_requires_pgrust_in_version", () => {
  expect(pgrust("PostgreSQL 18.6 (pgrust 0.4-beta, build abc) on x86_64")).toBe(
    true,
  );
  expect(pgrust("PostgreSQL 16.2 on x86_64-pc-linux-gnu")).toBe(false);
});
test("a_closed_port_is_unhealthy_without_a_sql_attempt", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = server.port!;
  expect(await listening(port)).toBe(true);
  await server.stop(true);
  const result = await health({
    host: "127.0.0.1",
    port,
    user: "u",
    password: "p",
    database: "d",
  });
  expect(result).toMatchObject({
    port_open: false,
    sql_ok: false,
    identity_ok: false,
  });
  expect(result.error).toContain("nothing is listening");
});
test("CLI preserves fixture failures and skipped JUnit identities", () => {
  const { cli } = workspace(
    'test.skip("pending",()=>{});test("clean",()=>expect(process.env.BUN_PG_FIXTURE).toBe(""))',
  );
  const first = cli("test", "--postgres");
  expect(first.exit).toBe(1);
  expect(first.out.runs[0].status).toBe("not_run");
  const second = cli("test", "--unit");
  expect(second.exit).toBe(1);
  expect(second.out.runs[0]).toMatchObject({
    passed: 1,
    skipped: 1,
    status: "failed",
  });
  expect(second.out.runs[0].cases.map((c: any) => c.id).sort()).toEqual([
    "example.test.ts::clean",
    "example.test.ts::pending",
  ]);
  const report = cli("report").out.tests;
  expect(report.status).toBe("failed");
  expect(report.runs.map((r: any) => r.kind)).toEqual(["unit", "postgres"]);
});
