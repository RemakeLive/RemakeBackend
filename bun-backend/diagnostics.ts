import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createConnection } from "node:net";
import { Pool } from "pg";
const variables = [
  "RUSTFLAGS",
  "RUSTC_WRAPPER",
  "CARGO_TARGET_DIR",
  "CARGO_BUILD_RUSTFLAGS",
];
export const backendPackages = [
  "cloud-api",
  "cloud-contracts",
  "cloud-verifier",
  "cloud-client",
  "cloud-storage",
  "cloud-snapshot",
];
export function influences(root: string) {
  const items: { source: string; name: string }[] = [];
  for (const name of variables)
    if (process.env[name] !== undefined) items.push({ source: "env", name });
  const lines = (p: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    return st?.isFile() && st.size <= 1048576
      ? readFileSync(p, "utf8").split("\n")
      : [];
  };
  const cargo = join(root, ".cargo");
  if (lstatSync(cargo, { throwIfNoEntry: false })?.isDirectory())
    for (const file of ["config.toml", "config"]) {
      const path = join(cargo, file);
      for (const line of lines(path)) {
        const key =
          /^\s*(rustc-wrapper|rustflags|linker|target-dir|rustc-workspace-wrapper)\s*=/.exec(
            line,
          );
        if (key) items.push({ name: key[1], source: path });
      }
    }
  const dir = join(root, "scripts");
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    for (const file of readdirSync(dir)
      .sort()
      .filter((f) => f.endsWith(".sh"))) {
      const path = join(dir, file);
      for (const [index, line] of lines(path).entries()) {
        if (line.trimStart().startsWith("#")) continue;
        for (const name of variables)
          if (
            line.includes("export " + name + "=") ||
            line.includes(name + '="$')
          )
            items.push({ name, source: path + ":" + (index + 1) });
      }
    }
  return items;
}
export function relevant(root: string, path: string) {
  const rel = relative(root, resolve(root, path)),
    parts = rel.split("/");
  if (
    parts.some((s) =>
      [
        "..",
        "target",
        ".devtools",
        ".git",
        "node_modules",
        "dist",
        ".local-dev",
        "vendor",
      ].includes(s),
    )
  )
    return false;
  if (parts[0] === "crates")
    return (
      !["devtools", "devtools-core", "pgrust-local"].includes(parts[1]) &&
      /\.(rs|toml|sql|json)$/.test(rel)
    );
  return (
    (parts[0] === "migrations" && rel.endsWith(".sql")) ||
    ["Cargo.lock", "Cargo.toml"].includes(rel)
  );
}
export function belongs(pid: number, path: string) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try {
    return realpathSync("/proc/" + pid + "/exe") === realpathSync(path);
  } catch {
    return false;
  }
}
export function pgrust(version: string) {
  return version.toLowerCase().includes("pgrust");
}
export function listening(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid port");
  return new Promise<boolean>((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    function done(ok: boolean) {
      sock.destroy();
      resolve(ok);
    }
    sock.setTimeout(300);
    sock
      .once("connect", () => done(true))
      .once("error", () => done(false))
      .once("timeout", () => done(false));
  });
}
export async function health(c: {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}) {
  if (!["127.0.0.1", "localhost"].includes(c.host))
    throw Error("Only disposable loopback fixtures supported");
  const port_open = await listening(c.port);
  if (!port_open)
    return {
      port_open,
      sql_ok: false,
      identity_ok: false,
      error: "nothing is listening",
    };
  const pool = new Pool({
    host: "127.0.0.1",
    database: c.database,
    port: c.port,
    user: c.user,
    password: c.password,
    connectionTimeoutMillis: 2500,
    statement_timeout: 5000,
    max: 1,
  });
  try {
    const version = (await pool.query("SELECT version() AS version")).rows[0]
      .version;
    const identity_ok = pgrust(version);
    return {
      port_open,
      sql_ok: true,
      identity_ok,
      server_version: version,
      error: identity_ok ? null : "server does not identify as pgrust",
    };
  } catch {
    return {
      port_open,
      sql_ok: false,
      identity_ok: false,
      error: "SQL check failed",
    };
  } finally {
    await pool.end();
  }
}
