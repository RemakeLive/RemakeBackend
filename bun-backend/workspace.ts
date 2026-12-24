import { Pool } from "pg";
import { pgBudget } from "./postgres";
import { PgWorkspace } from "./pg-workspace";
import { fits } from "./wire";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import { collection, collections, keyOk, valid, canonical } from "./portable";
import { limits, planFor, throttle, view } from "./store";
import { reject, integer, query } from "./wire";
export class HttpError extends Error {
  constructor(public status: 412 | 413 | 415 | 428 | 503) {
    super(String(status));
  }
}
export function epoch(raw: string | null) {
  if (raw === null) return null;
  if (!/^(0|[1-9]\d*)$/.test(raw)) reject();
  return integer(raw);
}
export function precondition(h: Headers) {
  const match = h.get("if-match"),
    none = h.get("if-none-match");
  if (match === null && none === null) throw new HttpError(428);
  if (none === "*" && match === null) return null;
  if (none !== null || !match || !/^"[1-9]\d*"$/.test(match)) reject();
  return integer(match.slice(1, -1));
}
type Row = {
  collection: string;
  key: string;
  value: string | null;
  deleted: number;
  revision: number;
};
const fields = "collection,key,value,deleted,revision";
type Quota = Pick<
  ReturnType<typeof limits>,
  "maxRecords" | "maxChanges" | "maxBytes" | "maxChangeBytes"
>;
export class Workspace {
  constructor(
    readonly db: Database,
    readonly user: string,
  ) {}
  state() {
    return (
      this.db
        .query<
          { cursor: number; writeEpoch: string; epochRequired: number },
          [string]
        >(
          "SELECT cursor,cast(write_epoch as text) writeEpoch, write_epoch_required epochRequired FROM cloud_workspace_cursors WHERE user_id=?",
        )
        .get(this.user) ?? { cursor: 0, writeEpoch: "0", epochRequired: 0 }
    );
  }
  advance(required: boolean) {
    const { db, user } = this;
    return db
      .transaction(() => {
        db.run(
          "INSERT OR IGNORE INTO cloud_workspace_cursors(user_id) VALUES(?)",
          [user],
        );
        if (
          !db.run(
            "UPDATE cloud_workspace_cursors SET write_epoch=write_epoch+1,write_epoch_required=max(write_epoch_required,?) WHERE user_id=? AND write_epoch<9223372036854775807",
            [Number(required), user],
          ).changes
        )
          throw new HttpError(503);
        return this.state().writeEpoch;
      })
      .immediate();
  }
  private project(row: Row, head: number) {
    const value = row.value === null ? null : JSON.parse(row.value);
    if (
      row.revision < 1 ||
      row.revision > head ||
      !keyOk(row.collection, row.key) ||
      (row.deleted ? value !== null : !valid(row.collection, row.key, value))
    )
      throw Error("invalid record");
    return { ...row, value, deleted: Boolean(row.deleted) };
  }
  get(c: string, k: string) {
    if (!keyOk(c, k)) reject();
    const row = this.db
      .query<Row, string[]>(
        "SELECT " +
          fields +
          " FROM cloud_workspace_records WHERE user_id=? AND collection=? AND key=?",
      )
      .get(this.user, c, k);
    if (row) return this.project(row, this.state().cursor);
  }
  mutate(
    c: string,
    k: string,
    value: unknown,
    expected: bigint | null,
    fence: bigint | null,
    quota?: Quota,
  ) {
    if (
      !keyOk(c, k) ||
      (value === null ? expected === null : !valid(c, k, value))
    )
      reject();
    const data = value === null ? null : canonical(value);
    const { db, user } = this;
    return db
      .transaction(() => {
        const q = quota ?? limits(planFor(db, user));
        db.run(
          "INSERT OR IGNORE INTO cloud_workspace_cursors(user_id) VALUES(?)",
          [user],
        );
        const { cursor, epochRequired, writeEpoch } = this.state();
        if (epochRequired && fence === null) throw new HttpError(428);
        if (fence !== null && String(fence) !== writeEpoch)
          throw new HttpError(412);
        const old = this.get(c, k);
        if (expected !== (old ? BigInt(old.revision) : null))
          reject("conflict");
        if (old && (old.deleted ? null : canonical(old.value)) === data)
          return { created: false, record: old };
        const { records, recordBytes } = view(db, user).usage;
        const prev =
          old && !old.deleted ? Buffer.byteLength(canonical(old.value)) : 0;
        if (
          (!old && records >= q.maxRecords) ||
          !fits(recordBytes - prev, Buffer.byteLength(data ?? ""), q.maxBytes)
        )
          reject("quotaExceeded");
        const rev = cursor + 1;
        if (!Number.isSafeInteger(rev)) throw new HttpError(503);
        db.run("UPDATE cloud_workspace_cursors SET cursor=? WHERE user_id=?", [
          rev,
          user,
        ]);
        const deleted = Number(data === null);
        db.run(
          "INSERT INTO cloud_workspace_records VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
          [user, c, k, rev, data, deleted],
        );
        db.run("INSERT INTO cloud_workspace_changes VALUES(?,?,?,?,?,?)", [
          user,
          rev,
          c,
          k,
          data,
          deleted,
        ]);
        db.run(
          `DELETE FROM cloud_workspace_changes WHERE user_id=? AND cursor IN
 (SELECT cursor FROM (SELECT cursor,row_number() OVER (ORDER BY cursor DESC) n,
 sum(coalesce(length(cast(value AS blob)),0)+256) OVER (ORDER BY cursor DESC) bytes
 FROM cloud_workspace_changes WHERE user_id=?) WHERE n>? OR bytes>?)`,
          [user, user, q.maxChanges, q.maxChangeBytes],
        );
        return { created: !old, record: this.get(c, k)! };
      })
      .immediate();
  }
  list(c: string, after?: string) {
    if (!collection(c) || (after !== undefined && !keyOk(c, after))) reject();
    const head = this.state().cursor;
    const rows = this.db
      .query<Row, string[]>(
        "SELECT " +
          fields +
          " FROM cloud_workspace_records WHERE user_id=? AND collection=? AND key>? ORDER BY key LIMIT 51",
      )
      .all(this.user, c, after ?? "");
    return {
      records: rows.slice(0, 50).map((r) => this.project(r, head)),
      nextAfter: rows.length > 50 ? rows[49].key : null,
    };
  }
  snapshot() {
    return this.db.transaction(() => {
      const { cursor } = this.state();
      const max = limits(planFor(this.db, this.user)).maxRecords;
      const rows = this.db
        .query<Row, [string, number]>(
          "SELECT " +
            fields +
            " FROM cloud_workspace_records WHERE user_id=? ORDER BY collection,key LIMIT ?",
        )
        .all(this.user, max + 1);
      if (rows.length > max) throw Error("invalid snapshot");
      return {
        schemaVersion: 2,
        cursor,
        records: rows.map((r) => this.project(r, cursor)),
      };
    })();
  }
  changes(after: number) {
    return this.db.transaction(() => {
      const head = this.state().cursor;
      if (after < 0 || after > head) reject();
      const rows = this.db
        .query<Row, [string, number]>(
          "SELECT collection,key,value,deleted,cursor revision FROM cloud_workspace_changes WHERE user_id=? AND cursor>? ORDER BY cursor LIMIT 51",
        )
        .all(this.user, after);
      if (after < head && rows[0]?.revision !== after + 1) {
        if (
          !this.db
            .query(
              "SELECT 1 FROM cloud_workspace_changes WHERE user_id=? AND cursor<=?",
            )
            .get(this.user, after)
        )
          reject("expired");
        throw Error("missing change");
      }
      if (
        rows.length !== Math.min(51, head - after) ||
        rows.some((r, i) => r.revision !== after + i + 1)
      )
        throw Error("incomplete feed");
      const changes = rows.slice(0, 50).map((r) => this.project(r, head));
      return {
        changes,
        cursor: after + changes.length,
        has_more: rows.length > 50,
      };
    })();
  }
}
export function sync(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  const p = "/api/v2/sync";
  app.get("/api/v2/capabilities", (c) =>
    c.json({
      apiVersion: 2,
      instanceMode: "single",
      userConfigurableRegistries: false,
      ...(db instanceof Pool
        ? {}
        : {
            library: {
              documents: "/api/v2/library/documents",
              kinds: ["template", "profile"],
              independentReview: true,
              fork: {
                path: "/api/v2/catalog/documents/{id}/fork",
                method: "POST",
                provenance: "metadata",
                available: true,
              },
            },
            presentationCatalog: {
              apiVersion: 3,
              itemsPath: "/api/v3/catalog/items",
              resolvePath: "/api/v3/catalog/items/resolve",
              kinds: ["template", "profile"],
              available: true,
            },
            media: {
              assetsPath: "/api/v3/assets",
              formats: ["image/png", "image/jpeg", "image/webp"],
              maxBytes: 524288,
              available: true,
              operations: ["upload", "list", "read", "rename", "delete"],
              pageLimit: 50,
              labelMaxChars: 120,
              maxAssets: 200,
              maxTotalBytes: 33554432,
            },
            integrations: {
              providersPath: "/api/v3/integrations/providers",
              providers: 0,
            },
          }),
      sync: {
        basePath: p,
        schemaVersion: 2,
        collections,
        optionalCollections: ["variables"],
        maxRecords: 1000,
        maxBytes: 8388608,
        maxDocumentBytes: 262144,
        conflictStatus: 409,
        expiredCursorStatus: 410,
        preconditionsRequired: true,
        writeEpochBarrier: {
          epochPath: p + "/write-epoch",
          barrierPath: p + "/write-barrier",
          header: "X-Workspace-Write-Epoch",
          staleStatus: 412,
          requireEpochPath: p + "/require-write-epoch",
          missingEpochStatus: 428,
        },
      },
      variables: {
        collection: "variables",
        path: p + "/collections/variables",
        schemaVersion: 1,
        types: ["text", "number", "boolean", "list"],
        secretsSync: false,
        maxNameBytes: 64,
        maxTextBytes: 4096,
        maxListItems: 100,
        maxListItemChars: 256,
        available: true,
      },
    }),
  );
  app.use(p + "/*", session, async (c, next) => {
    const mode =
      c.req.path === p + "/export"
        ? "export"
        : c.req.method === "GET"
          ? "read"
          : "write";
    const key = mode + ":" + c.var.user.id;
    const max = { read: 300, write: 120, export: 10 }[mode];
    if (db instanceof Pool) await pgBudget(db, key, max);
    else throttle(db, key, max);
    await next();
  });
  const repo = (user: string) =>
    db instanceof Pool ? new PgWorkspace(db, user) : new Workspace(db, user);
  app.get(p + "/head", async (c) =>
    c.json({ cursor: (await repo(c.var.user.id).state()).cursor }),
  );
  app.get(p + "/write-epoch", async (c) => {
    const { writeEpoch, epochRequired } = await repo(c.var.user.id).state();
    return c.json({ writeEpoch, epochRequired: !!epochRequired });
  });
  app.post(p + "/write-barrier", async (c) =>
    c.json({ writeEpoch: await repo(c.var.user.id).advance(false) }),
  );
  app.post(p + "/require-write-epoch", async (c) =>
    c.json({
      writeEpoch: await repo(c.var.user.id).advance(true),
      epochRequired: true,
    }),
  );
  app.get(p + "/export", async (c) =>
    c.json(await repo(c.var.user.id).snapshot()),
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
  const record = p + "/collections/:name/:key";
  app.get(record, async (c) => {
    const row =
      (await repo(c.var.user.id).get(
        c.req.param("name")!,
        c.req.param("key")!,
      )) ?? reject("notFound");
    c.header("etag", '"' + row.revision + '"');
    return c.json(row);
  });
  app.on(["PUT", "DELETE"], record, async (c) => {
    let value = null;
    if (c.req.method === "PUT") {
      if (
        !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "")
      )
        throw new HttpError(415);
      value = (await c.req.json()) ?? reject();
    }
    const h = c.req.raw.headers;
    const r = await repo(c.var.user.id).mutate(
      c.req.param("name")!,
      c.req.param("key")!,
      value,
      precondition(h),
      epoch(h.get("x-workspace-write-epoch")),
    );
    c.header("etag", '"' + r.record.revision + '"');
    return c.json(r.record, r.created ? 201 : 200);
  });
}
