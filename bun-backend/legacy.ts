import { Pool } from "pg";
import { PgLegacy } from "./pg-legacy";
import { pgBudget } from "./postgres";
import { z } from "zod";
import semver from "semver";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import { reject, query, integer } from "./wire";
import { precondition, HttpError } from "./workspace";
import { throttle } from "./store";
export const plugins = "plugin-selections",
  profiles = "automation-profiles";
export const allowed = (c: string) => c === plugins || c === profiles;
export const keyOk = (c: string, k: string) =>
  c === plugins
    ? k.length <= 128 && /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(k)
    : c === profiles && k === "library";
const text = (max: number) =>
  z
    .string()
    .min(1)
    .refine((s) => [...s].length <= max);
const id = (max: number) =>
  text(max).refine((s) => s.trim() === s && !/\p{Cc}/u.test(s));
const profile = id(64),
  record = z.looseObject({ id: id(128).refine((s) => !s.includes("*")) });
const v2 = z
  .strictObject({
    format: z.literal("automation-library-sync/v2"),
    hostId: text(128),
    hostInstanceId: text(128),
    revision: text(128),
    migration: z
      .strictObject({
        fromSchemaVersion: z.literal(1),
        sourceRevision: z.string(),
        sourceToken: z.string(),
        migratedByHostId: z.string(),
      })
      .optional(),
    manifest: z.strictObject({
      activeProfile: profile,
      profiles: z.array(
        z.strictObject({
          id: profile,
          name: text(256),
          description: z.string(),
        }),
      ),
      templates: z.array(z.string()),
    }),
    profiles: z.record(
      profile,
      z.strictObject({ actions: z.array(record), events: z.array(record) }),
    ),
    templates: z.array(z.looseObject({ id: z.string().min(1) })),
  })
  .refine((s) => {
    const ids = new Set(["default", ...s.manifest.profiles.map((p) => p.id)]);
    if (
      ids.size !== s.manifest.profiles.length + 1 ||
      ids.size !== Object.keys(s.profiles).length ||
      !ids.has(s.manifest.activeProfile) ||
      !Object.keys(s.profiles).every((k) => ids.has(k))
    )
      return false;
    for (const type of ["actions", "events"] as const) {
      const rows = Object.values(s.profiles).flatMap((p) => p[type]);
      if (new Set(rows.map((r) => r.id)).size !== rows.length) return false;
    }
    const names = new Set(s.manifest.templates);
    return (
      names.size === s.manifest.templates.length &&
      names.size === s.templates.length &&
      s.templates.every((t) => names.delete(t.id))
    );
  });
const library = z.strictObject({
  schemaVersion: z.literal([1, 2]),
  origin: z.enum(["ui", "agent"]),
  revision: text(64),
  updatedAt: z.number().optional(),
  snapshot: z.record(z.string(), z.unknown()),
});
export function validate(c: string, k: string, v: unknown) {
  if (!keyOk(c, k)) return false;
  if (c === plugins)
    return z
      .strictObject({
        schemaVersion: z.literal(1),
        pluginId: z.literal(k),
        version: z
          .string()
          .max(64)
          .refine((s) => /^\d/.test(s) && s.trim() === s && !!semver.valid(s)),
        enabled: z.boolean(),
      })
      .safeParse(v).success;
  const result = library.safeParse(v);
  if (!result.success || Buffer.byteLength(JSON.stringify(v)) > 1048576)
    return false;
  const { schemaVersion, snapshot } = result.data;
  return schemaVersion === 1
    ? !Object.hasOwn(snapshot, "format")
    : v2.safeParse(snapshot).success;
}
export const legacyRecord = z
  .strictObject({
    collection: z.string(),
    key: z.string(),
    revision: z.int().positive(),
    value: z.json(),
    deleted: z.boolean(),
  })
  .refine((r) =>
    r.deleted
      ? r.value === null && keyOk(r.collection, r.key)
      : validate(r.collection, r.key, r.value),
  );
export function complete(
  after: bigint,
  current: bigint,
  items: bigint[],
  more: boolean,
) {
  if (after < 0n || after > current || current > 9223372036854775807n)
    return false;
  let last = after;
  for (const n of items) if (n !== ++last || n > current) return false;
  return more ? last > after : last === current;
}
type Row = {
  collection: string;
  key: string;
  revision: number;
  deleted: number;
  value: string | null;
};
export function project(r: Row, cursor: number) {
  if (!Number.isSafeInteger(cursor) || r.revision > cursor)
    throw Error("Invalid stored revision");
  const checked = legacyRecord.safeParse({
    ...r,
    deleted: !!r.deleted,
    value: r.value === null ? null : JSON.parse(r.value),
  });
  if (!checked.success) throw Error("Invalid stored record");
  return checked.data;
}
const fields = "collection,key,revision,deleted,value";
export class Legacy {
  constructor(
    readonly db: Database,
    readonly user: string,
  ) {}
  head() {
    return (
      this.db
        .query<{ cursor: number }, [string]>(
          "SELECT cursor FROM cloud_sync_cursors WHERE user_id=?",
        )
        .get(this.user)?.cursor ?? 0
    );
  }
  list(c: string, after?: string, limit = 100) {
    if (!allowed(c) || (after !== undefined && !keyOk(c, after))) reject();
    return this.db.transaction(() => {
      const head = this.head();
      const rows = this.db
        .query<Row, [string, string, string, number]>(
          "SELECT " +
            fields +
            " FROM cloud_sync_records WHERE user_id=? AND collection=? AND key>? ORDER BY key LIMIT ?",
        )
        .all(this.user, c, after ?? "", limit + 1);
      return {
        records: rows.map((r) => project(r, head)).slice(0, limit),
        nextAfter: rows.length > limit ? rows[limit - 1].key : null,
      };
    })();
  }
  snapshot() {
    return this.db.transaction(() => {
      const cursor = this.head();
      const rows = this.db
        .query<Row, [string]>(
          "SELECT " +
            fields +
            " FROM cloud_sync_records WHERE user_id=? ORDER BY collection,key LIMIT 1001",
        )
        .all(this.user);
      if (rows.length > 1000) throw new HttpError(503);
      return {
        schemaVersion: 1,
        cursor,
        records: rows.map((r) => project(r, cursor)),
      };
    })();
  }
  changes(after: number, limit = 100) {
    return this.db.transaction(() => {
      const head = this.head();
      if (after < 0 || after > head || !Number.isSafeInteger(after)) reject();
      if (after < head - 10000) reject("expired");
      const rows = this.db
        .query<Row, [string, number, number]>(
          "SELECT collection,key,cursor revision,deleted,value FROM cloud_sync_changes WHERE user_id=? AND cursor>? ORDER BY cursor LIMIT ?",
        )
        .all(this.user, after, limit + 1);
      if (
        after < head &&
        rows[0]?.revision !== after + 1 &&
        !this.db
          .query(
            "SELECT 1 FROM cloud_sync_changes WHERE user_id=? AND cursor<=?",
          )
          .get(this.user, after)
      )
        reject("expired");
      const changes = rows.map((r) => project(r, head)).slice(0, limit);
      if (
        !complete(
          BigInt(after),
          BigInt(head),
          changes.map((r) => BigInt(r.revision)),
          rows.length > limit,
        )
      )
        throw new HttpError(503);
      return {
        changes,
        cursor: after + changes.length,
        has_more: rows.length > limit,
      };
    })();
  }
  mutate(c: string, k: string, v: unknown, expected: bigint | null) {
    if (!keyOk(c, k) || (v === null ? expected === null : !validate(c, k, v)))
      reject();
    const { db, user } = this;
    return db
      .transaction(() => {
        const head = this.head(),
          revision = head + 1;
        if (!Number.isSafeInteger(revision)) throw new HttpError(503);
        const old = db
          .query<Row, string[]>(
            "SELECT " +
              fields +
              " FROM cloud_sync_records WHERE user_id=? AND collection=? AND key=?",
          )
          .get(user, c, k);
        const prior = old ? project(old, head) : null;
        if (
          expected !== (prior ? BigInt(prior.revision) : null) ||
          (c === profiles &&
            (prior?.value as any)?.schemaVersion === 2 &&
            (v as any)?.schemaVersion === 1)
        )
          reject("conflict");
        if (
          !old &&
          db
            .query(
              "SELECT 1 FROM cloud_sync_records WHERE user_id=? LIMIT 1 OFFSET 999",
            )
            .get(user)
        )
          reject("quotaExceeded");
        const data = v === null ? null : JSON.stringify(v),
          deleted = Number(v === null);
        db.run(
          "INSERT INTO cloud_sync_cursors VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET cursor=excluded.cursor",
          [user, revision],
        );
        db.run(
          "INSERT INTO cloud_sync_records VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
          [user, c, k, revision, data, deleted],
        );
        db.run("INSERT INTO cloud_sync_changes VALUES(?,?,?,?,?,?)", [
          user,
          revision,
          c,
          k,
          data,
          deleted,
        ]);
        db.run("DELETE FROM cloud_sync_changes WHERE user_id=? AND cursor<=?", [
          user,
          revision - 10000,
        ]);
        return {
          created: !old,
          record: {
            collection: c,
            key: k,
            revision,
            deleted: !!deleted,
            value: v,
          },
        };
      })
      .immediate();
  }
}
export function legacy(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  const repo = (id: string) =>
    db instanceof Pool ? new PgLegacy(db, id) : new Legacy(db, id);
  const p = "/api/v1/sync";
  app.use(p + "/*", session, async (c, next) => {
    const action =
      c.req.method !== "GET"
        ? "write"
        : c.req.path.endsWith("/export")
          ? "export"
          : "read";
    if (db instanceof Pool)
      await pgBudget(
        db,
        "legacy:" + action + ":" + c.var.user.id,
        { read: 300, write: 120, export: 30 }[action],
      );
    else
      throttle(
        db,
        "legacy:" + action + ":" + c.var.user.id,
        { read: 300, write: 120, export: 30 }[action],
      );
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.get(p + "/export", async (c) =>
    c.json(await repo(c.var.user.id).snapshot()),
  );
  app.get(p + "/head", async (c) =>
    c.json({ cursor: await repo(c.var.user.id).head() }),
  );
  app.get(p + "/changes", async (c) =>
    c.json(
      await repo(c.var.user.id).changes(
        Number(
          integer(query(new URL(c.req.url).search, ["cursor"]).cursor ?? "0"),
        ),
      ),
    ),
  );
  app.get(p + "/collections/:name", async (c) =>
    c.json(
      await repo(c.var.user.id).list(
        c.req.param("name")!,
        query(new URL(c.req.url).search, ["after"]).after,
      ),
    ),
  );
  app.on(["PUT", "DELETE"], p + "/collections/:name/:key", async (c) => {
    if (
      c.req.method === "PUT" &&
      !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "")
    )
      throw new HttpError(415);
    const v =
      c.req.method === "DELETE" ? null : ((await c.req.json()) ?? reject());
    const r = await repo(c.var.user.id).mutate(
      c.req.param("name")!,
      c.req.param("key")!,
      v,
      precondition(c.req.raw.headers),
    );
    c.header("ETag", '"' + r.record.revision + '"');
    return c.json(r.record, r.created ? 201 : 200);
  });
}
