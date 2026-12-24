import { availableParallelism } from "node:os";
import { readdirSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
export function threads(parallel = false) {
  return parallel ? Math.min(8, Math.max(2, availableParallelism() * 2)) : 1;
}
export function extraEnv(message: string) {
  return [
    ...new Set(
      message
        .split(/[^A-Z_0-9]+/)
        .filter(
          (x) =>
            x.length > 5 &&
            x.includes("_") &&
            /^[A-Z]/.test(x) &&
            x !== "CLOUD_TEST_DATABASE_URL",
        ),
    ),
  ].sort();
}
export function discover(root: string) {
  const tests: { package: string; name: string; extra_env: string[] }[] = [];
  function walk(packageName: string, path: string) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const f of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, f.name);
      if (f.isDirectory()) walk(packageName, file);
      else if (f.isFile() && f.name.endsWith(".rs")) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, i) => {
          if (!/^\s*#\[ignore.*CLOUD_TEST_DATABASE_URL/.test(line)) return;
          for (const next of lines.slice(i + 1, i + 7)) {
            const m = /^\s*(?:pub )?(?:async )?fn (\w+)/.exec(next);
            if (m) {
              tests.push({
                package: packageName,
                name: m[1],
                extra_env: extraEnv(line),
              });
              break;
            }
          }
        });
      }
    }
  }
  for (const pkg of readdirSync(join(root, "crates"), { withFileTypes: true }))
    if (pkg.isDirectory())
      for (const dir of ["src", "tests"])
        walk(pkg.name, join(root, "crates", pkg.name, dir));
  return tests.sort(
    (a, b) =>
      a.package.localeCompare(b.package) || a.name.localeCompare(b.name),
  );
}
export function parseCargo(text: string) {
  const result = {
    passed: 0,
    failed: 0,
    ignored: 0,
    suites: 0,
    failures: [] as { name: string; message?: string }[],
  };
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^test (.+) \.\.\. FAILED$/.exec(line.trim());
    if (m && !result.failures.some((x) => x.name === m[1]))
      result.failures.push({ name: m[1] });
    if (!line.trim().startsWith("test result: ")) continue;
    result.suites++;
    for (const k of ["passed", "failed", "ignored"] as const)
      result[k] += Number(
        line.match(new RegExp("(\\d+) " + k + "(?:;|$)"))?.[1] ?? 0,
      );
  }
  lines.forEach((line, i) => {
    const name = /^---- (.+) stdout ----$/.exec(line)?.[1];
    if (!name) return;
    const failure = result.failures.find((f) => f.name === name);
    if (failure)
      failure.message = lines
        .slice(i + 1, i + 7)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("thread '"));
  });
  return result;
}
export const forbidden = [
  "RUSTFLAGS",
  "RUSTC_WRAPPER",
  "CARGO_TARGET_DIR",
  "CARGO_BUILD_RUSTFLAGS",
];
export function cargoCommand(args: string[]) {
  return {
    cmd: ["cargo", ...args],
    changes: new Map<string, string | undefined>(),
  };
}
export function touchesBuildEnv(cmd: ReturnType<typeof cargoCommand>) {
  return forbidden.some((k) => cmd.changes.has(k));
}
export function backendEnv(
  url: string,
  secret: string,
  ui: boolean,
  existing: Record<string, string | undefined>,
) {
  return Object.fromEntries(
    Object.entries({
      DATABASE_URL: url,
      AUTH_SECRET: secret,
      BIND_ADDR: "127.0.0.1:3000",
      APP_ORIGIN: ui ? "http://127.0.0.1:5173" : "http://127.0.0.1:3000",
      CLOUD_API_URL: "http://127.0.0.1:3000",
    }).filter(([name]) => !existing[name]?.trim()),
  );
}
export function resetTarget(
  config: { database: string; test_database: string },
  dev: string,
  yes: boolean,
) {
  if (!yes) throw Error("Pass --yes to confirm");
  const target = config.test_database;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(target))
    throw Error("Invalid test database");
  if (target === config.database || target === dev)
    throw Error("Refusing development database");
  return target;
}
export function quoteIdentifier(s: string) {
  if (!s || s.includes("\0")) throw Error("invalid identifier");
  return '"' + s.replaceAll('"', '""') + '"';
}
