import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { XMLParser } from "fast-xml-parser";
import ids from "./lanes.json";
export type Lane = keyof typeof ids;
export const lanes = Object.keys(ids) as Lane[];
export function runLane(root: string, kind: Lane, timeout: number) {
  const started = performance.now(),
    file = join(root, ".devtools/state", crypto.randomUUID() + ".xml");
  const tracked = resolve(root) === import.meta.dir;
  const expected = tracked ? ids[kind] : [];
  const pg = kind === "postgres" || kind === "recovery";
  const env = {
    ...process.env,
    BUN_SQLD_FIXTURE:
      kind === "sqld" ? (process.env.BUN_SQLD_FIXTURE ?? "") : "",
    BUN_PG_DRILL: kind === "recovery" ? "1" : "",
    BUN_PG_FIXTURE: pg ? (process.env.BUN_PG_FIXTURE ?? "") : "",
  };
  const base = { kind, expected, startedAt: new Date().toISOString() };
  function unavailable(reason: string) {
    return {
      ...base,
      status: "not_run",
      durationMs: performance.now() - started,
      reason,
      passed: 0,
      failed: 0,
      skipped: 0,
      cases: [],
      missing: expected,
      unexpected: [],
      failures: [],
    };
  }
  if (
    kind === "sqld" &&
    (!tracked || !env.BUN_SQLD_FIXTURE || !existsSync(env.BUN_SQLD_FIXTURE))
  )
    return unavailable("Verified local sqld fixture required");
  if (pg) {
    if (!tracked || !env.BUN_PG_FIXTURE)
      return unavailable("Dedicated BUN_PG_FIXTURE required");
    const u = URL.parse(env.BUN_PG_FIXTURE);
    if (
      !u ||
      !["postgres:", "postgresql:"].includes(u.protocol) ||
      u.hostname !== "127.0.0.1" ||
      !u.username ||
      !u.password ||
      !u.port ||
      u.hash ||
      u.search ||
      !/^\/bun_test_[a-z0-9_]+$/.test(u.pathname)
    )
      return unavailable("Invalid local fixture");
    if (
      kind === "recovery" &&
      (!Bun.which("pg_dump") || !Bun.which("pg_restore"))
    )
      return unavailable("Matching PostgreSQL tools required");
  }
  const files = [...new Set(expected.map((s) => "./" + s.split("::")[0]))];
  // Mixed files declare ordinary and DB cases. Only enable the DB names in the DB subprocess.
  const filter = pg
    ? [
        "-t",
        "^(" +
          expected
            .map((s) =>
              s
                .slice(s.indexOf("::") + 2)
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
            )
            .join("|") +
          ")$",
      ]
    : [];
  const proc = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--no-env-file",
      "--reporter=junit",
      "--reporter-junit-suites=flat",
      "--reporter-outfile=" + file,
      ...filter,
      ...files,
    ],
    { cwd: root, env, timeout, stdout: "pipe", stderr: "pipe" },
  );
  let xml = "";
  if (existsSync(file)) {
    try {
      xml = readFileSync(file, "utf8");
    } finally {
      rmSync(file);
    }
  }
  const suites = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@",
    isArray: (n) => n === "testsuite" || n === "testcase",
  }).parse(xml)?.testsuites;
  const cases: {
      id: string;
      name: string;
      status: string;
      durationMs: number;
    }[] = [],
    filtered: string[] = [];
  for (const suite of suites?.testsuite ?? [])
    for (const t of suite.testcase ?? []) {
      const name = t["@name"],
        id = (t["@file"] ?? suite["@file"]) + "::" + name;
      if (pg && t.skipped !== undefined && ids.local.includes(id)) {
        filtered.push(id);
        continue;
      }
      cases.push({
        id,
        name,
        status:
          t.failure !== undefined || t.error !== undefined
            ? "failed"
            : t.skipped !== undefined
              ? "skipped"
              : "passed",
        durationMs: Number(t["@time"]) * 1000,
      });
    }
  const seen = new Set<string>(),
    unexpected: string[] = [];
  for (const { id } of cases) {
    if (seen.has(id) || (tracked && !expected.includes(id)))
      unexpected.push(id);
    seen.add(id);
  }
  const missing = expected.filter((id) => !seen.has(id)),
    failures = cases
      .filter((c) => c.status === "failed")
      .map(({ name }) => ({ name })),
    failed = failures.length,
    skipped = cases.filter((c) => c.status === "skipped").length,
    passed = cases.length - skipped - failed;
  const empty =
    !tracked &&
    !suites &&
    /No tests found|did not match any test files/i.test(proc.stderr.toString());
  const status = empty
    ? "skipped"
    : !suites ||
        proc.exitCode !== 0 ||
        proc.signalCode ||
        failed ||
        missing.length ||
        unexpected.length ||
        skipped
      ? "failed"
      : passed
        ? "passed"
        : "skipped";
  return {
    ...base,
    status,
    passed,
    failed,
    skipped,
    failures,
    cases,
    filtered,
    missing,
    unexpected,
    durationMs: performance.now() - started,
  };
}
