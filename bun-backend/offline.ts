import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { ready } from "./app";
import { privateDir, regular, sync, lock, filename, maxBytes } from "./volume";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const object = z.strictObject({
  name: z.string().regex(/^object-[a-f0-9]{64}$/),
  sha256: hash,
  size: z.number().int().positive().max(maxBytes),
});
const manifest = z.strictObject({
  format: z.literal(1),
  databaseKind: z.enum(["sqlite", "postgresql", ""]).default(""),
  createdUnix: z.number().int().nonnegative(),
  databaseSha256: hash,
  objects: z.array(object).max(50000),
});
export function kind(url: string) {
  if (url.startsWith("libsql:")) throw Error("remote libsql unsupported");
  if (/^postgres(ql)?:\/\//.test(url)) return "postgresql";
  if (!/^sqlite:\/[^/]/.test(url) || /[?#\0]/.test(url))
    throw Error("invalid database");
  return "sqlite";
}
export function checksum(file: string) {
  regular(file);
  const h = createHash("sha256"),
    buf = Buffer.alloc(65536),
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}
export function check(path: string, o: z.infer<typeof object>) {
  if (regular(path, maxBytes) !== o.size || checksum(path) !== o.sha256)
    throw Error("object checksum or size mismatch");
}
export function verify(root: string) {
  privateDir(root);
  privateDir(root + "/objects");
  regular(root + "/manifest.json", 16 * 1024 * 1024);
  const m = manifest.parse(
    JSON.parse(fs.readFileSync(root + "/manifest.json", "utf8")),
  );
  if (checksum(root + "/database.dump") !== m.databaseSha256)
    throw Error("database dump checksum mismatch");
  const names = new Set(m.objects.map((o) => o.name));
  if (
    names.size !== m.objects.length ||
    fs.readdirSync(root + "/objects").length !== names.size
  )
    throw Error("unexpected objects");
  for (const o of m.objects) check(root + "/objects/" + o.name, o);
  return m;
}
export const inventorySql = `SELECT object_key, version_id, expected_size AS size, expected_sha256 AS sha256 FROM cloud_upload_sessions WHERE status='quarantined' UNION ALL SELECT j.prepared_key, j.prepared_version_id, u.expected_size, u.expected_sha256 FROM cloud_publication_jobs j JOIN cloud_plugin_releases r ON r.id=j.release_id JOIN cloud_upload_sessions u ON u.id=r.upload_id WHERE j.prepared_key IS NOT NULL UNION ALL SELECT object_key,version_id,size,sha256 FROM cloud_snapshot_candidate_files UNION ALL SELECT object_key,version_id,size,sha256 FROM cloud_registry_generation_files UNION ALL SELECT object_key,version_id,size,sha256 FROM cloud_registry_generation_releases LIMIT 50001`;
export function inventory(rows: Iterable<any>) {
  const items = new Map<string, z.infer<typeof object>>();

  let count = 0;
  for (const row of rows) {
    if (
      ++count > 50000 ||
      row.version_id !== row.sha256 ||
      typeof row.object_key !== "string"
    )
      throw Error("invalid object reference");
    const name = filename(row.object_key),
      o = object.parse({ name, size: Number(row.size), sha256: row.sha256 });
    if (
      items.has(name) &&
      JSON.stringify(items.get(name)) !== JSON.stringify(o)
    )
      throw Error("conflicting references");
    items.set(name, o);
  }
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function inspect(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA trusted_schema=OFF");
    if (
      !ready(db) ||
      (db.query("PRAGMA integrity_check(1)").get() as any).integrity_check !==
        "ok"
    )
      throw Error("unsupported database");
    return inventory(db.query(inventorySql).iterate());
  } finally {
    db.close();
  }
}
export function copy(src: string, to: string) {
  regular(src);
  fs.copyFileSync(src, to, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(to, 0o600);
  sync(to);
}
export function backup(url: string, dir: string, root: string) {
  if (kind(url) !== "sqlite") throw Error("only SQLite supported");
  const file = url.slice(7),
    dump = root + "/database.dump";
  privateDir(dirname(file));
  regular(file);
  privateDir(dirname(root));
  for (const ext of ["-wal", "-shm", "-journal"])
    if (fs.lstatSync(file + ext, { throwIfNoEntry: false }))
      regular(file + ext);
  const release = lock(dir);
  try {
    fs.mkdirSync(root, 0o700);
    fs.mkdirSync(root + "/objects", 0o700);
    const db = new Database(file, { readonly: true });
    try {
      db.run("PRAGMA trusted_schema=OFF");
      db.run("VACUUM INTO ?", [dump]);
    } finally {
      db.close();
    }
    fs.chmodSync(dump, 0o600);
    sync(dump);
    const objects = inspect(dump);
    for (const o of objects) {
      const src = dir + "/" + o.name;
      check(src, o);
      copy(src, root + "/objects/" + o.name);
    }
    sync(root + "/objects");
    fs.writeFileSync(
      root + "/manifest.json",
      JSON.stringify({
        format: 1,
        createdUnix: Math.floor(Date.now() / 1000),
        databaseKind: "sqlite",
        databaseSha256: checksum(dump),
        objects,
      }),
      { flag: "wx", mode: 0o600, flush: true },
    );
    sync(root);
    sync(dirname(root));
    return verify(root);
  } finally {
    release();
  }
}
export function restore(url: string, dir: string, root: string) {
  const target = kind(url),
    m = verify(root);
  if (target !== m.databaseKind) throw Error("database kind does not match");
  if (target !== "sqlite") throw Error("only SQLite supported");
  const file = url.slice(7),
    parent = dirname(file);
  privateDir(parent);
  const release = lock(dir);
  try {
    if (
      fs
        .readdirSync(dir)
        .some(
          (s) => s !== ".bun-volume-lock" && s !== ".bun-volume-lock-journal",
        ) ||
      ["", "-shm", "-wal", "-journal"].some((ext) =>
        fs.lstatSync(file + ext, { throwIfNoEntry: false }),
      )
    )
      throw Error("occupied target");
    const tmp = resolve(parent, ".restore-" + randomUUID());
    copy(root + "/database.dump", tmp);
    try {
      if (
        checksum(tmp) !== m.databaseSha256 ||
        JSON.stringify(inspect(tmp)) !==
          JSON.stringify(
            [...m.objects].sort((a, b) => a.name.localeCompare(b.name)),
          )
      )
        throw Error("snapshot mismatch");
      for (const o of m.objects) {
        const to = dir + "/" + o.name;
        copy(root + "/objects/" + o.name, to);
        check(to, o);
      }
      sync(dir);
      fs.linkSync(tmp, file);
    } finally {
      fs.unlinkSync(tmp);
      sync(parent);
    }
  } finally {
    release();
  }
}
if (import.meta.main) {
  const [op, ...args] = Bun.argv.slice(2);
  try {
    if (op === "verify-local-backup" && args.length === 1) verify(args[0]);
    else if (op === "backup-local" && args.length === 3)
      backup(args[0], args[1], args[2]);
    else if (op === "restore-local" && args.length === 3)
      restore(args[0], args[1], args[2]);
    else throw Error("invalid arguments");
    console.log(op, "complete");
  } catch {
    console.error("Offline operation failed");
    process.exitCode = 1;
  }
}
