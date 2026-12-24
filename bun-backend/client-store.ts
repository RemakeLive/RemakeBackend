import { Database } from "bun:sqlite";
import {
  openSync,
  closeSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  fsyncSync,
  lstatSync,
  constants,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { digest } from "./wire";
import { stateSchema, initial, type State } from "./client-state";
const envelope = z.strictObject({
  formatVersion: z.literal([1, 2, 3]),
  generation: z.int().positive(),
  state: stateSchema,
});
export const maxSize = 48 * 1024 * 1024;
function check(path: string, dir = false) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (
    st &&
    (st.uid !== process.getuid!() ||
      st.mode & 0o077 ||
      (dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1))
  )
    throw Error("UnsafeDirectory");
  return st;
}
function directory(path: string) {
  if (!check(path, true))
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e) {
      if (!check(path, true)) throw e;
    }
  return path;
}
function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export class ClientStore {
  readonly directory: string;
  readonly path: string;
  readonly prefix: string;
  constructor(
    readonly root: string,
    readonly identity?: { origin: string; accountId: string },
  ) {
    directory(root);
    if (identity) {
      const { origin, accountId } = identity;
      initial(origin, accountId);
      const ns = directory(join(root, "bun-workspace-v2"));
      this.directory = directory(
        join(ns, digest(JSON.stringify(["workspace-v2", origin, accountId]))),
      );
    } else this.directory = root;
    this.prefix = join(this.directory, identity ? "workspace" : "sync");
    this.path = this.prefix + "-state.json";
  }
  private verify() {
    if (
      !check(this.root, true) ||
      (this.identity && !check(join(this.root, "bun-workspace-v2"), true)) ||
      !check(this.directory, true)
    )
      throw Error("UnsafeDirectory");
  }
  lock(operation = false, wait = false) {
    this.verify();
    const file = this.prefix + (operation ? "-operation.lock" : "-state.lock");
    if (!check(file))
      closeSync(
        openSync(
          file,
          constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    for (const suffix of ["", "-wal", "-shm", "-journal"]) check(file + suffix);
    const db = new Database(file, { readwrite: true });
    try {
      db.exec("PRAGMA busy_timeout=" + (wait ? 3000 : 0) + ";BEGIN IMMEDIATE");
      return () => db.close();
    } catch (e) {
      db.close();
      if ((e as any).code === "SQLITE_BUSY") return null;
      throw e;
    }
  }
  private read() {
    const st = check(this.path);
    if (!st) return null;
    if (st.size > maxSize) throw Error("InvalidState");
    let data;
    try {
      data = envelope.parse(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      throw Error("InvalidState");
    }
    this.validate(data.state);
    if (data.formatVersion !== this.format(data.state))
      throw Error("InvalidState");
    return data;
  }
  private format(s: State) {
    return this.identity ? (s.guarded ? 3 : 2) : 1;
  }
  private validate(s: State) {
    if (
      this.identity
        ? s.origin !== this.identity.origin ||
          s.accountId !== this.identity.accountId
        : s.guarded ||
          s.entries.some((e) => e.collection !== "plugin-selections")
    )
      throw Error("WrongIdentity");
  }
  load() {
    const unlock = this.lock(false, true);
    if (!unlock) throw Error("Busy");
    try {
      return this.read();
    } finally {
      unlock();
    }
  }
  save(
    expected: number | null,
    state: State,
    guard: (publish: () => void) => void = (publish) => publish(),
  ) {
    const unlock = this.lock(false, true);
    if (!unlock) throw Error("Busy");
    const tmp = this.path + "." + crypto.randomUUID();
    try {
      const prior = this.read();
      if ((prior?.generation ?? null) !== expected)
        throw Error("ConcurrentChange");
      this.validate(state);
      if (
        prior &&
        (prior.state.origin !== state.origin ||
          prior.state.accountId !== state.accountId)
      )
        throw Error("WrongIdentity");
      if (prior?.state.guarded && !state.guarded) throw Error("InvalidState");
      const next = envelope.parse({
        formatVersion: this.format(state),
        generation: (expected ?? 0) + 1,
        state,
      });
      const bytes = JSON.stringify(next);
      if (Buffer.byteLength(bytes) > maxSize) throw Error("InvalidState");
      writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
      sync(tmp);
      let attempts = 0,
        done = false,
        active = true;
      try {
        guard(() => {
          if (!active || ++attempts !== 1) throw Error("InvalidState");
          this.verify();
          check(this.path);
          renameSync(tmp, this.path);
          sync(this.directory);
          done = true;
        });
      } finally {
        active = false;
      }
      if (!done || attempts !== 1) throw Error("InvalidState");
      return next;
    } finally {
      try {
        if (check(tmp)) unlinkSync(tmp);
      } finally {
        unlock();
      }
    }
  }
}
