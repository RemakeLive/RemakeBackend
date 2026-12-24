import { z } from "zod";
import semver from "semver";
import { request, ResponseError } from "./client";
import { isDeepStrictEqual } from "node:util";
const id = z.string().regex(/^[a-z][a-z0-9._-]{1,127}$/);
const selection = z
  .strictObject({
    schemaVersion: z.literal(1),
    pluginId: id,
    version: z
      .string()
      .max(64)
      .refine((s) => /^\d/.test(s) && s === s.trim() && !!semver.valid(s)),
    enabled: z.boolean(),
  })
  .nullable();
const row = z
  .strictObject({
    collection: z.literal("plugin-selections"),
    key: id,
    revision: z.int().positive(),
    deleted: z.boolean(),
    value: selection,
  })
  .refine((r) => (r.deleted ? r.value === null : r.value?.pluginId === r.key));
const cursor = z.int().nonnegative();
export const syncExport = z
  .strictObject({
    schemaVersion: z.literal(1),
    cursor,
    records: z.array(row).max(1000),
  })
  .refine(
    (x) =>
      new Set(x.records.map((r) => r.key)).size === x.records.length &&
      x.records.every((r) => r.revision <= x.cursor),
  );
const reserved = new Set([
  "token",
  "sessionToken",
  "accessToken",
  "refreshToken",
  "password",
  "passwordHash",
  "privateKey",
  "objectKey",
  "versionId",
  "signedUrl",
]);
function clean(v: unknown): boolean {
  return (
    !v ||
    typeof v !== "object" ||
    Object.entries(v).every(([key, val]) => !reserved.has(key) && clean(val))
  );
}
const section = z.array(z.record(z.string(), z.json()).refine(clean)).max(1000);
export function accountExport(account: string) {
  return z.strictObject({
    schemaVersion: z.literal(1),
    profile: z.strictObject({
      id: z.literal(account),
      email: z.string(),
      name: z.string(),
    }),
    cloudRoles: z.array(z.enum(["admin", "moderator"])).max(1000),
    publisherMemberships: section,
    publisherKeysRequested: section,
    releasesSubmitted: section,
    uploadsRequested: section,
    reviewsRecorded: section,
    publicationRequests: section,
    ownershipTransfers: section,
    auditEventsByActor: section,
    yanksRecorded: section,
    advisoriesRecorded: section,
    sync: syncExport,
  });
}
const page = z.strictObject({
  changes: z.array(row),
  cursor,
  has_more: z.boolean(),
});
type Entry = {
  remote?: z.infer<typeof row>;
  pending?: {
    edit: z.infer<typeof selection>;
    base?: number;
    conflict: boolean;
  };
};
export class Selections {
  cursor = 0;
  entries = new Map<string, Entry>();
  constructor(
    readonly origin: string,
    readonly account: string,
  ) {}
  stage(key: string, value: unknown) {
    id.parse(key);
    const edit = selection.parse(value);
    if (edit && edit.pluginId !== key) throw Error("Identity mismatch");
    const e = this.entries.get(key) ?? {};
    e.pending = {
      base: e.remote?.revision,
      conflict: false,
      ...e.pending,
      edit,
    };
    this.entries.set(key, e);
  }
  resolve(key: string, action: "discard" | "rebase") {
    const e = this.entries.get(key);
    if (!e?.pending) throw Error("No pending edit");
    if (action === "discard") delete e.pending;
    else if (action === "rebase") {
      e.pending.base = e.remote?.revision;
      e.pending.conflict = false;
    } else throw Error("Invalid choice");
  }
  apply(value: unknown) {
    const r = row.parse(value);
    const e = this.entries.get(r.key) ?? {};
    if (e.remote && e.remote.revision >= r.revision) return;
    if (e.pending) {
      if (isDeepStrictEqual(e.pending.edit, r.value)) delete e.pending;
      else if (e.pending.base !== r.revision) e.pending.conflict = true;
    }
    e.remote = r;
    this.entries.set(r.key, e);
  }
}
export async function selectionClient(origin: string, cookie: string) {
  const headers = { origin, cookie, "content-type": "application/json" };
  const send = (
    p: string,
    method = "GET",
    tag: Record<string, string> = {},
    body?: string,
  ) =>
    request(
      origin,
      "/api/v1/" + p,
      { ...headers, ...tag },
      method,
      body,
      1048576,
    );
  const { id: account } = z
    .object({ id: z.string().min(1) })
    .parse(await send("me"));
  const state = new Selections(origin, account);
  let busy = false;
  async function exclusive<T>(operation: () => Promise<T>) {
    if (busy) throw Error("Busy");
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }
  async function pull(target = state): Promise<[boolean, number]> {
    const p = page.parse(await send("sync/changes?cursor=" + target.cursor));
    let last = target.cursor;
    for (const r of p.changes) {
      if (r.revision <= last || r.revision > p.cursor) throw Error("Protocol");
      last = r.revision;
    }
    if (last !== p.cursor || (!p.changes.length && p.has_more))
      throw Error("Protocol");
    for (const r of p.changes) target.apply(r);
    target.cursor = p.cursor;
    return [p.has_more, p.changes.length];
  }
  async function rebuild() {
    const head = z.strictObject({ cursor }).parse(await send("sync/head"));
    if (head.cursor < state.cursor) throw Error("Protocol");
    const candidate = new Selections(origin, account);
    candidate.cursor = head.cursor;
    let count = 0,
      after = "";
    for (let i = 0; ; i++) {
      if (i >= 100) throw Error("Too many pages");
      const listing = z
        .strictObject({
          records: z.array(row).max(100),
          nextAfter: id.nullable(),
        })
        .parse(
          await send(
            "sync/collections/plugin-selections" +
              (after ? "?after=" + encodeURIComponent(after) : ""),
          ),
        );
      for (const r of listing.records) {
        if (r.key <= after) throw Error("Protocol");
        after = r.key;
        candidate.apply(r);
        count++;
      }
      if (listing.nextAfter === null) break;
      if (listing.nextAfter !== after || !listing.records.length)
        throw Error("Protocol");
    }
    for (const [key, old] of state.entries) {
      if (!old.pending) continue;
      const entry: Entry = candidate.entries.get(key) ?? {};
      if (
        entry.remote &&
        isDeepStrictEqual(old.pending.edit, entry.remote.value)
      )
        continue;
      entry.pending = structuredClone(old.pending);
      if (entry.pending.base !== entry.remote?.revision)
        entry.pending.conflict = true;
      candidate.entries.set(key, entry);
    }
    for (let i = 0; i < 100; i++) {
      const [more, n] = await pull(candidate);
      count += n;
      if (!more) {
        state.cursor = candidate.cursor;
        state.entries = candidate.entries;
        return count;
      }
    }
    throw Error("Too many pages");
  }
  async function push(key: string) {
    const e = state.entries.get(id.parse(key)),
      pending = e?.pending;
    if (!pending) throw Error("No pending edit");
    if (pending.conflict || (!pending.base && !pending.edit)) {
      pending.conflict = true;
      throw Error("Conflict");
    }
    try {
      const r = row.parse(
        await send(
          "sync/collections/plugin-selections/" + key,
          pending.edit ? "PUT" : "DELETE",
          pending.base
            ? { "if-match": JSON.stringify(String(pending.base)) }
            : { "if-none-match": "*" },
          pending.edit ? JSON.stringify(pending.edit) : undefined,
        ),
      );
      if (
        r.key !== key ||
        r.revision <= (pending.base ?? 0) ||
        !isDeepStrictEqual(r.value, pending.edit)
      )
        throw Error("Protocol");
      state.apply(r);
    } catch (error) {
      if (!(error instanceof ResponseError) || error.status !== 409)
        throw error;
      try {
        for (let i = 0; i < 200; i++)
          if (!(await pull())[0]) {
            if (!e.pending) return;
            break;
          }
      } finally {
        if (e.pending) e.pending.conflict = true;
      }
      throw Error("Conflict");
    }
  }
  return {
    read: () =>
      structuredClone({ cursor: state.cursor, entries: state.entries }),
    stage(key: string, value: unknown) {
      if (busy) throw Error("Busy");
      state.stage(key, value);
    },
    resolve(key: string, action: "discard" | "rebase") {
      if (busy) throw Error("Busy");
      state.resolve(key, action);
    },
    rebuild: () => exclusive(rebuild),
    pull: () => exclusive(async () => (await pull())[0]),
    pullCount: () => exclusive(pull),
    push: (key: string) => exclusive(() => push(key)),
    snapshot: async () => syncExport.parse(await send("sync/export")),
  };
}
