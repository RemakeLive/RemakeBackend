import { Pool } from "pg";
import { pgBudget } from "./postgres";
import { PgLibrary } from "./pg-library";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler, Context } from "hono";
import type { Env } from "./app";
import { z } from "zod";
import { digest, reject, query, integer } from "./wire";
import { valid, canonical } from "./portable";
import { HttpError, precondition } from "./workspace";
import { throttle } from "./store";
export const kinds = z.enum(["template", "profile"]);
export type Kind = z.infer<typeof kinds>;
export type Row = {
  id: string;
  owner: string;
  kind: Kind;
  slug: string;
  revision: number;
  title: string;
  sha256: string;
  status: string;
  document: string;
  source: string | null;
  sourceRev: number | null;
};
const select = `SELECT d.id,d.owner_user_id owner,d.kind,d.slug,d.fork_of_document source,d.fork_of_revision sourceRev,v.revision,v.title,v.document,v.status,v.sha256
FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.kind IN ('template','profile') AND `;
export const guid = (id: string) => z.guid().parse(id).toLowerCase();
export function checked(kind: Kind, doc: unknown) {
  const obj = z.record(z.string(), z.unknown()).parse(doc);
  const slug = z.string().parse(obj.id);
  if (!valid(kind === "template" ? "rule-templates" : "profiles", slug, obj))
    reject();
  const title = obj[kind === "template" ? "title" : "name"];
  return {
    slug,
    title:
      typeof title === "string"
        ? title
        : z.object({ default: z.string() }).parse(title).default,
    data: canonical(doc),
  };
}
export function project(row: Row, privateView: boolean, content = true) {
  const { owner, source, sourceRev, document, ...meta } = row;
  let doc;
  try {
    doc = JSON.parse(document);
    const checkedDoc = checked(row.kind, doc);
    if (checkedDoc.slug !== row.slug || digest(checkedDoc.data) !== row.sha256)
      throw Error();
  } catch {
    throw new HttpError(503);
  }
  return {
    ...meta,
    ...(privateView && source
      ? { forkOf: { documentId: source, revision: sourceRev } }
      : {}),
    ...(content ? { document: doc } : {}),
  };
}
export class Library {
  constructor(
    readonly db: Database,
    readonly actor: string,
  ) {}
  private audit(id: string, action: string) {
    this.db.run(
      "INSERT INTO cloud_audit_events(id,actor_user_id,subject_id,action,created_at) VALUES(?,?,?,?,?)",
      [
        crypto.randomUUID(),
        this.actor,
        id,
        "library." + action,
        new Date().toISOString(),
      ],
    );
  }
  private requireReviewer() {
    if (
      !this.db
        .query(
          "SELECT 1 FROM cloud_account_roles WHERE user_id=? AND role IN ('admin','moderator')",
        )
        .get(this.actor)
    )
      reject("forbidden");
  }
  private row(
    id: string,
    revision?: number,
    access: "owner" | "public" | "review" = "owner",
  ) {
    const scope =
      access === "owner"
        ? "d.owner_user_id=?3"
        : access === "public"
          ? "v.status='published'"
          : "1";
    const head = access === "public" ? "d.published_revision" : "d.revision";
    const stmt = this.db.query<Row, (string | number | null)[]>(
      select + "d.id=?1 AND v.revision=coalesce(?2," + head + ") AND " + scope,
    );
    return (
      stmt.get(
        guid(id),
        revision ?? null,
        ...(access === "owner" ? [this.actor] : []),
      ) ?? reject("notFound")
    );
  }
  get(id: string, revision?: number, published = false) {
    return project(
      this.row(id, revision, published ? "public" : "owner"),
      !published,
    );
  }
  list(mode: "public" | "owner" | "queue", search = "") {
    const { after, kind, q } = query(search, ["after", "kind", "q"]);
    if (kind !== undefined) kinds.parse(kind);
    if (q && Buffer.byteLength(q) > 100) reject();
    if (mode === "queue") this.requireReviewer();
    const filter =
      mode === "public"
        ? "v.status='published' AND v.revision=d.published_revision"
        : mode === "owner"
          ? "d.owner_user_id=?4 AND v.revision=d.revision"
          : `d.owner_user_id<>?4 AND v.status='pending' AND v.revision=(SELECT min(r.revision) FROM cloud_library_versions r WHERE r.document_id=d.id AND r.status='pending' AND instr(lower(r.title),lower(?3))>0)`;
    const rows = this.db
      .query<Row, (string | null)[]>(
        select +
          `d.id>?1 AND (?2 IS NULL OR d.kind=?2) AND instr(lower(v.title),lower(?3))>0 AND ${filter} ORDER BY d.id LIMIT 51`,
      )
      .all(
        after === undefined ? "" : guid(after),
        kind ?? null,
        q ?? "",
        ...(mode === "public" ? [] : [this.actor]),
      );
    return {
      items: rows
        .slice(0, 50)
        .map((r) => project(r, mode === "owner", mode === "queue")),
      nextCursor: rows.length > 50 ? rows[49].id : null,
    };
  }
  versions(id: string, after = 0) {
    if (after < 0) reject();
    this.row(id);
    const rows = this.db
      .query<Row, [string, string, number]>(
        select +
          "d.owner_user_id=? AND d.id=? AND v.revision>? ORDER BY v.revision LIMIT 51",
      )
      .all(this.actor, guid(id), after);
    return {
      items: rows.slice(0, 50).map((r) => project(r, true, false)),
      nextCursor: rows.length > 50 ? rows[49].revision : null,
    };
  }
  export() {
    const rows = this.db
      .query<Row, [string]>(
        select + "d.owner_user_id=? ORDER BY d.id,v.revision LIMIT 10001",
      )
      .all(this.actor);
    if (rows.length > 10000) throw new HttpError(413);
    return rows.map((r) => project(r, true));
  }
  private save(kind: Kind, doc: unknown, old?: Row, source?: Row) {
    const { db, actor } = this;
    if (!db.query('SELECT 1 FROM "user" WHERE id=?').get(actor))
      reject("unauthorized");
    const { slug, title, data } = checked(kind, doc);
    if (old && old.slug !== slug) reject();
    const id = old?.id ?? crypto.randomUUID(),
      revision = (old?.revision ?? 0) + 1;
    const totals = db
      .query<{ n: number; size: number }, [string]>(
        "SELECT count(distinct d.id) n,total(length(cast(v.document AS blob))) size FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.owner_user_id=? AND d.kind IN ('template','profile')",
      )
      .get(actor)!;
    if (
      revision > 100 ||
      (!old && totals.n >= 100) ||
      totals.size + Buffer.byteLength(data) > 8388608
    )
      reject("quotaExceeded");
    const now = new Date().toISOString();
    if (old)
      db.run("UPDATE cloud_library_documents SET revision=? WHERE id=?", [
        revision,
        id,
      ]);
    else if (
      !db.run(
        "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,created_at,fork_of_document,fork_of_revision) VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_user_id,kind,slug) DO NOTHING",
        [
          id,
          actor,
          kind,
          slug,
          now,
          source?.id ?? null,
          source?.revision ?? null,
        ],
      ).changes
    )
      reject("conflict");
    db.run(
      "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,created_at) VALUES(?,?,?,?,?,?)",
      [id, revision, title, data, digest(data), now],
    );
    this.audit(id, old ? "updated" : source ? "forked" : "created");
    return {
      id,
      revision,
      status: "draft",
      ...(source
        ? { forkOf: { documentId: source.id, revision: source.revision } }
        : {}),
    };
  }
  create(kind: Kind, doc: unknown) {
    return this.db.transaction(() => this.save(kind, doc)).immediate();
  }
  fork(id: string, revision?: number) {
    return this.db
      .transaction(() => {
        const row = this.row(id, revision, "public");
        return this.save(
          row.kind,
          project(row, false).document,
          undefined,
          row,
        );
      })
      .immediate();
  }
  update(id: string, expected: bigint, doc: unknown) {
    return this.db
      .transaction(() => {
        const row = this.row(id);
        if (BigInt(row.revision) !== expected) reject("conflict");
        return this.save(row.kind, doc, row);
      })
      .immediate();
  }
  delete(id: string, expected: bigint) {
    this.db
      .transaction(() => {
        const row = this.row(id);
        if (BigInt(row.revision) !== expected) reject("conflict");
        this.db.run("DELETE FROM cloud_library_versions WHERE document_id=?", [
          row.id,
        ]);
        this.db.run("DELETE FROM cloud_library_documents WHERE id=?", [row.id]);
        this.audit(row.id, "deleted");
      })
      .immediate();
  }
  transition(
    id: string,
    revision: number,
    action: "submit" | "approve" | "reject" | "withdraw" | "moderate",
    reason = "",
  ) {
    return this.db
      .transaction(() => {
        const review = !["submit", "withdraw"].includes(action);
        if (review) this.requireReviewer();
        const row = this.row(id, revision, review ? "review" : "owner");
        const key: [string, number] = [row.id, revision];
        if (action === "submit") {
          project(row, true);
          if (row.status === "pending") return true;
          if (row.status !== "draft") reject("conflict");
          this.db.run(
            "UPDATE cloud_library_versions SET status='pending' WHERE document_id=? AND revision=?",
            key,
          );
          this.audit(row.id, "submitted");
        } else if (action === "withdraw" || action === "moderate") {
          if (row.status === "withdrawn") return true;
          this.db.run(
            "UPDATE cloud_library_versions SET status='withdrawn',reason=? WHERE document_id=? AND revision=?",
            [reason, ...key],
          );
          this.db.run(
            "UPDATE cloud_library_documents SET published_revision=NULL WHERE id=? AND published_revision=?",
            key,
          );
          this.audit(row.id, "withdrawn");
        } else {
          if (row.owner === this.actor) reject("forbidden");
          if (row.status !== "pending") reject("conflict");
          project(row, false);
          this.db.run(
            "UPDATE cloud_library_versions SET status=?,reviewed_by=?,reason=? WHERE document_id=? AND revision=?",
            [
              action === "approve" ? "published" : "rejected",
              this.actor,
              reason,
              ...key,
            ],
          );
          if (action === "approve")
            this.db.run(
              "UPDATE cloud_library_documents SET published_revision=? WHERE id=? AND coalesce(published_revision,0)<?",
              [revision, ...key],
            );
          this.audit(row.id, action === "approve" ? "approved" : "rejected");
        }
        return false;
      })
      .immediate();
  }
}
const reason = z
  .string()
  .refine((s) => !!s.trim() && Buffer.byteLength(s) <= 500);
export function library(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  const own = "/api/v2/library/documents",
    catalog = "/api/v2/catalog/documents",
    mod = "/api/v2/moderation/documents";
  const repo = (c: Context<Env>) =>
    db instanceof Pool
      ? new PgLibrary(db, c.var.user?.id ?? "")
      : new Library(db, c.var.user?.id ?? "");
  const guard: MiddlewareHandler<Env> = async (c, next) => {
    const action =
      c.req.method === "GET"
        ? "read"
        : c.req.path.startsWith(mod)
          ? "library-review"
          : "library-write";
    if (db instanceof Pool)
      await pgBudget(
        db,
        action + ":" + c.var.user.id,
        action === "read" ? 300 : 60,
      );
    else
      throttle(db, action + ":" + c.var.user.id, action === "read" ? 300 : 60);
    await next();
  };
  for (const root of [own, mod]) app.use(root + "/*", session, guard);
  const id = (c: Context<Env>) => c.req.param("id")!;
  const rev = (c: Context<Env>) => Number(integer(c.req.param("rev")!));
  const expected = (c: Context<Env>) =>
    precondition(c.req.raw.headers) ?? reject();
  const etag = (c: Context<Env>, n: number) => c.header("etag", '"' + n + '"');
  for (const root of [own, mod, catalog]) {
    app.get(root, async (c) =>
      c.json(
        await repo(c).list(
          root === own ? "owner" : root === mod ? "queue" : "public",
          new URL(c.req.url).search,
        ),
      ),
    );
    if (root === mod) continue;
    for (const suffix of ["/:id", "/:id/versions/:rev"])
      app.get(root + suffix, async (c) => {
        const item = await repo(c).get(
          id(c),
          suffix.endsWith("rev") ? rev(c) : undefined,
          root === catalog,
        );
        etag(c, item.revision);
        return c.json(item);
      });
  }
  app.post(own, async (c) => {
    const body = z
      .strictObject({ kind: kinds, document: z.unknown() })
      .parse(await c.req.json());
    const item = await repo(c).create(body.kind, body.document);
    etag(c, 1);
    return c.json(item, 201);
  });
  app.put(own + "/:id", async (c) => {
    const input = z
      .strictObject({ document: z.unknown() })
      .parse(await c.req.json());
    const result = await repo(c).update(id(c), expected(c), input.document);
    etag(c, result.revision);
    return c.json(result);
  });
  app.delete(own + "/:id", async (c) => {
    await repo(c).delete(id(c), expected(c));
    return c.body(null, 204);
  });
  app.get(own + "/:id/versions", async (c) =>
    c.json(
      await repo(c).versions(
        id(c),
        Number(
          integer(query(new URL(c.req.url).search, ["after"]).after ?? "0"),
        ),
      ),
    ),
  );
  app.post(catalog + "/:id/fork", session, guard, async (c) => {
    const raw = await c.req.text();
    const input = z
      .strictObject({ revision: z.int().positive().nullish() })
      .parse(raw ? (JSON.parse(raw) ?? {}) : {});
    const item = await repo(c).fork(id(c), input.revision ?? undefined);
    etag(c, 1);
    return c.json(item, 201);
  });
  const path = "/:id/versions/:rev/";
  app.post(own + path + "submit", async (c) => {
    await repo(c).transition(id(c), rev(c), "submit");
    return c.body(null, 204);
  });
  app.post(mod + path + "decision", async (c) => {
    const body = z
      .strictObject({ reason, decision: z.enum(["approve", "reject"]) })
      .parse(await c.req.json());
    await repo(c).transition(id(c), rev(c), body.decision, body.reason);
    return c.body(null, 204);
  });
  for (const root of [own, mod])
    app.post(root + path + "withdraw", async (c) => {
      const body = z.strictObject({ reason }).parse(await c.req.json());
      await repo(c).transition(
        id(c),
        rev(c),
        root === own ? "withdraw" : "moderate",
        body.reason,
      );
      return c.body(null, 204);
    });
}
