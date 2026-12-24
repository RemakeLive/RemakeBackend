// Fixture-only archive drill. Never accepts an archive or a restore database from callers.
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deepStrictEqual } from "node:assert";
import { connect, pgReady, transaction } from "./postgres";
import {
  inventorySql,
  inventory,
  verify,
  check,
  copy,
  checksum,
} from "./offline";
import { privateDir, lock, sync } from "./volume";

export function pgCommand(raw: string) {
  const url = new URL(raw);
  const database = decodeURIComponent(url.pathname.slice(1)),
    host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "::1", "localhost"].includes(host) ||
    !url.username ||
    !url.password ||
    url.hash ||
    !/^[a-z_][a-z0-9_]{0,62}$/.test(database)
  )
    throw Error("Invalid local database");
  const modes = url.searchParams.getAll("sslmode");
  if (
    url.searchParams.size !== modes.length ||
    modes.length > 1 ||
    modes.some((m) => !["require", "verify-ca", "verify-full"].includes(m))
  )
    throw Error("Invalid connection options");
  return {
    args: ["--no-password", "--dbname", database],
    database,
    env: {
      PGHOST: host,
      PGPORT: url.port || "5432",
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      ...(modes.length ? { PGSSLMODE: modes[0] } : {}),
    },
  };
}
async function run(
  tool: "pg_dump" | "pg_restore",
  url: string,
  args: string[],
) {
  const cfg = pgCommand(url),
    exe = Bun.which(tool);
  if (!exe) throw Error("Missing " + tool);
  const proc = Bun.spawn([exe, ...cfg.args, ...args], {
    env: { ...cfg.env, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60000,
  });
  if ((await proc.exited) !== 0) throw Error(tool + " failed");
}
// Validate fixture spelling without opening a connection. Execution additionally
// requires the dedicated Bun URL policy in connect() and the service marker.
export function fixtureUrl(raw: string, bun = false) {
  const url = new URL(raw);
  const db = decodeURIComponent(url.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.hash ||
    !(bun ? db.startsWith("bun_test_") : /^(cloud_test|test_)/.test(db)) ||
    Buffer.byteLength(db) > 63 ||
    /[\/\p{Cc}]/u.test(db)
  )
    throw Error("Invalid fixture");
  for (const [key, value] of url.searchParams) {
    if (
      url.searchParams.getAll(key).length !== 1 ||
      !["application_name", "sslmode"].includes(key) ||
      (key === "sslmode" &&
        !["disable", "require", "verify-ca", "verify-full"].includes(value))
    )
      throw Error("Invalid fixture options");
  }
  return url;
}
export async function drill(
  source: string,
  objects: string,
  directory: string,
) {
  privateDir(directory);
  const url = fixtureUrl(source, true),
    db = connect(source),
    name = "bun_test_recovery_" + randomUUID().replaceAll("-", "");
  url.pathname = "/" + name;
  const dest = connect(url.href);
  let created = false;
  try {
    if (
      !(await pgReady(db)) ||
      !(await db.query("SELECT 1 FROM bun_dev_database WHERE id")).rowCount
    )
      throw Error("Unrecognized source");
    const root = mkdtempSync(join(directory, "archive-")),
      dump = join(root, "database.dump"),
      files = join(root, "objects");
    mkdirSync(files, 0o700);
    const release = lock(objects);
    try {
      await transaction(db, async (tx) => {
        await tx.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        );
        const snapshot = (await tx.query("SELECT pg_export_snapshot() id"))
          .rows[0].id;
        const refs = inventory((await tx.query(inventorySql)).rows);
        await run("pg_dump", source, [
          "--format=custom",
          "--no-owner",
          "--no-privileges",
          "--snapshot=" + snapshot,
          "--file=" + dump,
        ]);
        chmodSync(dump, 0o600);
        sync(dump);
        for (const o of refs) {
          const src = join(objects, o.name);
          check(src, o);
          copy(src, join(files, o.name));
        }
        sync(files);
        writeFileSync(
          join(root, "manifest.json"),
          JSON.stringify({
            format: 1,
            createdUnix: Math.floor(Date.now() / 1000),
            databaseKind: "postgresql",
            databaseSha256: checksum(dump),
            objects: refs,
          }),
          { flag: "wx", mode: 0o600, flush: true },
        );
        sync(root);
        sync(directory);
      });
    } finally {
      release();
    }
    const m = verify(root);
    await db.query("CREATE DATABASE " + name + " TEMPLATE template0");
    created = true;
    const volume = mkdtempSync(join(directory, "recovered-"));
    for (const o of m.objects) {
      const path = join(volume, o.name);
      copy(join(files, o.name), path);
      check(path, o);
    }
    sync(volume);
    await run("pg_restore", url.href, [
      "--single-transaction",
      "--exit-on-error",
      "--no-owner",
      "--no-privileges",
      dump,
    ]);
    if (!(await pgReady(dest))) throw Error("Recovered schema incompatible");
    deepStrictEqual(
      inventory((await dest.query(inventorySql)).rows),
      m.objects,
    );
    return { root, volume, name, objects: m.objects.length };
  } catch (error) {
    if (created) {
      await dest.end();
      await db.query("DROP DATABASE " + name);
    }
    throw error;
  } finally {
    if (!dest.ending) await dest.end();
    await db.end();
  }
}
