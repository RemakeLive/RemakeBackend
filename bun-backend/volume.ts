import { connectLocal } from "./local";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
export const maxBytes = 128 * 1024 * 1024;
export const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function privateDir(path: string) {
  const s = fs.lstatSync(path);
  if (
    !s.isDirectory() ||
    s.uid !== process.getuid!() ||
    s.mode & 0o077 ||
    fs.realpathSync(path) !== resolve(path)
  )
    throw Error("private directory required");
}
export function regular(path: string, max = Number.MAX_SAFE_INTEGER) {
  const s = fs.lstatSync(path);
  if (
    !s.isFile() ||
    s.nlink !== 1 ||
    s.uid !== process.getuid!() ||
    s.size > max
  )
    throw Error("invalid file");
  return s.size;
}
export function sync(path: string) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function lock(dir: string, exclusive = true) {
  privateDir(dir);
  const db = connectLocal("sqlite:" + resolve(dir, ".bun-volume-lock"));
  try {
    db.run("PRAGMA busy_timeout=0");
    if (
      (db.query("PRAGMA journal_mode").get() as any).journal_mode !== "delete"
    )
      throw Error("unexpected lock mode");
    db.run(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN");
    db.query("SELECT count(*) FROM sqlite_schema").get();
    return () => db.close();
  } catch (e) {
    db.close();
    throw e;
  }
}
export function filename(key: string) {
  return "object-" + digest(key);
}
export class Volume {
  private release: () => void;
  private closed = false;
  private pending = 0;
  constructor(private dir: string) {
    this.release = lock(dir, false);
  }
  close() {
    if (this.pending) throw Error("writes pending");
    if (!this.closed) this.release();
    this.closed = true;
  }
  object(key: string) {
    if (this.closed) throw Error("closed");
    const [scope, a, b, ...rest] = key.split("/");
    if (
      !["quarantine", "prepared", "public"].includes(scope) ||
      rest.length ||
      ![a, b].every((v) => z.guid().safeParse(v).success)
    )
      throw Error("invalid object key");
    return resolve(this.dir, filename(key));
  }
  download(key: string, version: string) {
    const path = this.object(key);
    regular(path, maxBytes);
    const bytes = fs.readFileSync(path);
    if (!bytes.length || digest(bytes) !== version)
      throw Error("invalid content");
    return bytes;
  }
  deleteVersion(key: string, version: string) {
    this.download(key, version);
    fs.unlinkSync(this.object(key));
    sync(this.dir);
  }
  capture(key: string, size: number) {
    const path = this.object(key);
    if (!size || regular(path, maxBytes) !== size) throw Error("invalid size");
    return digest(fs.readFileSync(path));
  }
  async put(key: string, size: number, hash: string, data: Buffer) {
    const path = this.object(key);
    if (!size || size !== data.length || size > maxBytes)
      throw Error("invalid size");
    const bytes = Buffer.from(data);
    if (digest(bytes) !== hash) throw Error("invalid digest");
    const tmp = resolve(this.dir, ".upload-" + randomUUID());
    this.pending++;
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        try {
          fs.linkSync(tmp, path);
        } catch (e: any) {
          if (e.code !== "EEXIST") throw e;
          this.download(key, hash);
        }
      } finally {
        fs.unlinkSync(tmp);
      }
      sync(this.dir);
      return hash;
    } finally {
      this.pending--;
    }
  }
}
