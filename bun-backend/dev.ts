import {
  backendEnv,
  cargoCommand,
  discover,
  parseCargo,
  quoteIdentifier,
  resetTarget,
  threads,
  touchesBuildEnv,
} from "./planning";
import { listening } from "./diagnostics";
import { install, verify, features } from "./prebuilt";
import {
  backendPackages,
  influences,
  relevant,
  health,
  belongs,
} from "./diagnostics";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { lanes, runLane, type Lane } from "./lanes";
import { z } from "zod";
export const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
export function config(text = "") {
  const database = z
    .object({
      port: z.int().min(1).max(65535).default(55432),
      auto_build: z.literal(false).default(false),
      username: identifier.default("postgres"),
      database: identifier.default("remake_dev"),
      test_database: identifier.default("cloud_test"),
    })
    .prefault({});
  return z
    .object({
      database,
      tests: z
        .object({ timeout_seconds: z.int().positive().default(120) })
        .prefault({}),
    })
    .refine((x) => x.database.database !== x.database.test_database)
    .parse(Bun.TOML.parse(text));
}
export function connection(raw: string) {
  const match =
    /^postgres(?:ql)?:\/\/([^:@/]+):([^@/]+)@(localhost|127\.0\.0\.1)(?::(\d+))?\/([^/?#]+)$/.exec(
      raw.trim(),
    );
  if (!match)
    throw Error("Expected localhost PostgreSQL URL with password and database");
  const [, username, pw, host, p, db] = match;
  const user = decodeURIComponent(username),
    database = decodeURIComponent(db),
    password = decodeURIComponent(pw);
  if (
    !identifier.safeParse(user).success ||
    !identifier.safeParse(database).success
  )
    throw Error("Use lowercase PostgreSQL identifiers");
  const port = z
    .int()
    .min(1)
    .max(65535)
    .parse(Number(p ?? 5432));
  return {
    user,
    database,
    host,
    port,
    get password() {
      return password;
    },
    toJSON() {
      return { user, database, host, port };
    },
    [Symbol.for("nodejs.util.inspect.custom")]() {
      return this.toJSON();
    },
  };
}
export function databaseUrl(
  c: Pick<ReturnType<typeof connection>, "user" | "password" | "host" | "port">,
  database: string,
) {
  return (
    "postgres://" +
    encodeURIComponent(c.user) +
    ":" +
    encodeURIComponent(c.password) +
    "@" +
    c.host +
    ":" +
    c.port +
    "/" +
    identifier.parse(database)
  );
}
export function treeHash(root: string, skip: string[]) {
  const files: string[] = [];
  function visit(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      if (skip.includes(name)) continue;
      const path = join(dir, name),
        info = lstatSync(join(root, path));
      if (info.isDirectory()) visit(path);
      else if (info.isFile()) files.push(path);
      else throw Error("Unexpected file");
    }
  }
  visit("");
  const hash = createHash("sha256");
  for (const f of files.sort())
    hash.update(
      f +
        "\0" +
        createHash("sha256")
          .update(readFileSync(join(root, f)))
          .digest("hex") +
        "\n",
    );
  return hash.digest("hex");
}
export const timestamp = (seconds: number) =>
  new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
export const statuses = [
  "failed",
  "passed",
  "skipped",
  "unsupported",
  "not_run",
] as const;
export function overall(history: string[]) {
  return (
    statuses.find(
      (s) =>
        history.includes(s) &&
        (s !== "unsupported" || history.every((t) => t === s)),
    ) ?? "not_run"
  );
}
export function finish(passed: number, failed: number, exit: number) {
  return failed || exit ? "failed" : passed ? "passed" : "skipped";
}
function directory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false }))
    mkdirSync(path, { mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw Error("Directory required");
}
export function clean(base: string) {
  const removed: string[] = [];
  for (const d of ["state", "logs", "reports"]) {
    const path = join(base, d);
    directory(path);
    for (const name of readdirSync(path)) {
      if (
        (d === "logs" && name === "pgrust.log") ||
        (d === "state" && !/^(last_|\.pw-)/.test(name))
      )
        continue;
      const file = join(path, name);
      rmSync(file, { recursive: true });
      removed.push(file);
    }
  }
  return { removed };
}
function write(file: string, value: unknown) {
  const tmp = file + "." + crypto.randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, file);
}
async function run() {
  const root = resolve(process.env.REMAKE_DEV_ROOT ?? "."),
    base = join(root, ".devtools");
  const [command, sub] = process.argv.slice(2).filter((x) => x !== "--json");
  const cfg = join(root, "devtools.toml"),
    ignore = join(root, ".gitignore");
  for (const path of [cfg, ignore]) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1))
      throw Error("Regular file required");
  }
  const settings = config(existsSync(cfg) ? readFileSync(cfg, "utf8") : "");
  for (const path of [
    base,
    ...["state", "logs", "reports"].map((d) => join(base, d)),
  ])
    directory(path);
  const state = join(base, "state/last_tests.json"),
    report = join(base, "reports/latest.json");
  const installed = existsSync(join(base, "bin/pgrust/postgres"));
  const database = {
    installed,
    running: installed ? null : false,
    healthy: null,
  };
  switch (command) {
    case "reference": {
      if (sub === "summary") return parseCargo(await Bun.stdin.text());
      if (sub !== "plan") throw Error("Expected plan or summary");
      const checkout = resolve(root, "..");
      const cmd = cargoCommand([
        "test",
        "--locked",
        "--offline",
        "--workspace",
        "--",
        "--list",
      ]);
      if (touchesBuildEnv(cmd)) throw Error("Unexpected build settings");
      const vars = backendEnv(
        "",
        "",
        process.argv.includes("--ui"),
        process.env,
      );
      return {
        command: cmd.cmd,
        defaultKeys: Object.keys(vars),
        threads: threads(process.argv.includes("--parallel")),
        cases: discover(checkout),
      };
    }
    case "env":
      return {
        bun: Bun.version,
        influences: influences(root),
        process_matches: belongs(process.pid, process.execPath),
        reference_packages: backendPackages,
      };
    case "changes":
      return {
        reference_backend: process.argv
          .slice(2)
          .filter((x) => x !== "--json")
          .slice(1)
          .filter((x) => relevant(root, x)),
      };

    case "setup": {
      if (!existsSync(cfg))
        writeFileSync(cfg, "[database]\nport = 55432\nauto_build = false\n", {
          flag: "wx",
        });
      const old = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
      if (!/^\/?\.devtools\/\s*$/m.test(old))
        writeFileSync(
          ignore,
          old + (old && !old.endsWith("\n") ? "\n" : "") + ".devtools/\n",
        );
      return { ok: true };
    }
    case "clean":
      return clean(base);
    case "db":
      if (sub === "install" || sub === "upgrade") {
        const args = process.argv
          .slice(2)
          .filter((a) => a !== "--json")
          .slice(2);
        if (
          args[0] !== "--from-dir" ||
          !args[1] ||
          args.slice(2).some((x) => x !== "--force")
        )
          throw Error("Expected --from-dir <trusted-release> [--force]");
        return install(root, args[1], args.includes("--force"), treeHash);
      }
      if (sub === "verify") return verify(root, treeHash);
      if (sub === "features") return features(root);
      if (sub === "reset" || sub === "reset-plan") {
        const target = resetTarget(
          settings.database,
          settings.database.database,
          process.argv.includes("--yes"),
        );
        if (sub === "reset-plan")
          return { target: quoteIdentifier(target), executed: false };
        if (!(await listening(settings.database.port)))
          throw Error("Managed server is not running");
        throw Error(
          "Reset unavailable without verified managed database ownership",
        );
      }
      if (sub === "up" && installed) {
        verify(root, treeHash);
        if (await listening(settings.database.port))
          throw Error("Port already in use. Database did not start");
      }
      if (sub === "health") {
        const c = connection(process.env.BUN_PG_FIXTURE ?? "");
        if (!c.database.startsWith("bun_test_"))
          throw Error("Disposable fixture required");
        const report = await health(c);
        if (!report.identity_ok) process.exitCode = 1;
        return report;
      }
      if (sub === "status") return database;
      if (sub === "up" && !installed)
        throw Error(
          "Missing pgrust. Run db install --from-dir <trusted-release>.",
        );
      throw Error("Database management unavailable in Bun");
    case "doctor":
      if (installed) verify(root, treeHash);
      if (!installed) process.exitCode = 1;
      return {
        ok: installed,
        checks: [{ name: "pgrust-binary", level: installed ? "pass" : "fail" }],
      };
    case "test": {
      const args = process.argv.slice(2).filter((x) => x !== "--json");
      const requested = (sub ?? "--unit").slice(2) as Lane | "all";
      if (
        args.length > 2 ||
        (sub && !sub.startsWith("--")) ||
        (requested !== "all" && !lanes.includes(requested))
      )
        throw Error(
          "Expected --unit, --local, --postgres, --recovery, --sqld or --all",
        );
      const runs = (requested === "all" ? lanes : [requested]).map((kind) => {
        const run = runLane(root, kind, settings.tests.timeout_seconds * 1000);
        write(join(base, "state", "last_" + kind + ".json"), run);
        return run;
      });
      process.exitCode = exitCode(runs);
      write(state, runs);
      return { runs };
    }
    case "report": {
      const runs = lanes.flatMap((kind) => {
        const path = join(base, "state", "last_" + kind + ".json");
        return existsSync(path)
          ? [
              z
                .looseObject({
                  kind: z.literal(kind),
                  status: z.enum(statuses),
                  passed: z.int().nonnegative(),
                  failed: z.int().nonnegative(),
                  skipped: z.int().nonnegative(),
                })
                .parse(JSON.parse(readFileSync(path, "utf8"))),
            ]
          : [];
      });
      const value = {
        schema_version: 1,
        project: "RemakeBackend",
        generated_at: timestamp(Math.floor(Date.now() / 1000)),
        platform: { os: process.platform },
        bun: Bun.version,
        rust: { rustc: "not queried" },
        tests: {
          runs,
          skipped: runs.reduce((a, r) => a + r.skipped, 0),
          status: runs.some((r) => r.status === "failed")
            ? "failed"
            : runs.some((r) => r.status === "not_run")
              ? "not_run"
              : overall(runs.map((r) => r.status)),
          passed: runs.reduce((a, r) => a + r.passed, 0),
          failed: runs.reduce((a, r) => a + r.failed, 0),
        },
        build: { status: "not_run" },
        database,
      };
      write(report, value);
      return value;
    }
    default:
      throw Error(
        "Expected env, changes, setup, clean, doctor, db status/health, test or report",
      );
  }
}
if (import.meta.main)
  try {
    console.log(JSON.stringify(await run()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Command failed");
    process.exitCode = 1;
  }
export function exitCode(runs: { kind: string; status: string }[]) {
  return runs.some(
    (r) =>
      r.status === "failed" || (r.status === "not_run" && r.kind !== "e2e"),
  )
    ? 1
    : 0;
}
