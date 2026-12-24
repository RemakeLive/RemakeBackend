import { Pool } from "pg";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import { z } from "zod";
import {
  reject,
  localized,
  query,
  kinds,
  encode,
  catalogCursor,
  page,
} from "./wire";
type Row = {
  kind: string;
  id: string;
  title: string;
  slug: string;
  revision: number;
  status: string;
  document: string;
  sha256: string;
};
function item(row: Row) {
  const { kind, id, title, revision, sha256, status } = row;
  return {
    identity: { kind, id },
    presentation: {
      title,
      summary: localized(JSON.parse(row.document).description, 500) ?? null,
      publisher: null,
      authors: [],
      categories: [],
      tags: [],
    },
    media: { iconAssetId: null },
    compatibility: { targets: [], engine: null, homepage: null },
    releaseRef: { type: "documentRevision", revision, sha256 },
    publication: { status },
    hasScript: false,
    requirements: { dependencies: {} },
  };
}
const guid = (s: string) => z.guid().parse(s).toLowerCase();
export class Catalog {
  constructor(
    readonly db: Database | Pool,
    readonly user: string | null = null,
  ) {}
  async rows(
    kind: string | null,
    q: string | null,
    after: string,
    limit: number,
    id?: string,
  ) {
    if (this.db instanceof Pool) {
      const visible =
        this.user === null
          ? "v.status='published' AND v.revision=d.published_revision"
          : "d.owner_user_id=$6 AND v.revision=d.revision";
      const description =
        this.user === null
          ? " OR strpos(lower(coalesce(v.document->>'description','')),lower($3))>0"
          : "";
      return (
        await this.db.query<Row>(
          `SELECT d.id,d.slug,d.kind,v.title,v.revision::float8 revision,v.status,v.document::text document,v.sha256 FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id
      WHERE d.kind IN ('template','profile') AND ${visible} AND ($1::text IS NULL OR d.kind=$1) AND ($2::uuid IS NULL OR d.id>$2) AND ($3::text IS NULL OR strpos(lower(v.title),lower($3))>0 ${description}) AND ($4::uuid IS NULL OR d.id=$4) ORDER BY d.id LIMIT $5`,
          [
            kind,
            after || null,
            q,
            id ?? null,
            limit,
            ...(this.user === null ? [] : [this.user]),
          ],
        )
      ).rows;
    }
    const visibility =
      this.user === null
        ? "v.status='published' AND v.revision=d.published_revision"
        : "d.owner_user_id=?6 AND v.revision=d.revision";
    const search =
      this.user === null
        ? " OR instr(lower(coalesce(json_extract(v.document,'$.description'),'')),lower(?3))>0"
        : "";
    return this.db
      .query<Row, (string | null | number)[]>(
        `SELECT d.id,d.slug,d.kind,v.title,v.revision,v.status,v.document,v.sha256 FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id
 WHERE d.kind IN ('template','profile') AND ${visibility} AND (?1 IS NULL OR d.kind=?1) AND d.id>?2 AND (?3 IS NULL OR instr(lower(v.title),lower(?3))>0 ${search}) AND (?4 IS NULL OR d.id=?4) ORDER BY d.id LIMIT ?5`,
      )
      .all(
        kind,
        after,
        q,
        id ?? null,
        limit,
        ...(this.user === null ? [] : [this.user]),
      );
  }
  async get(id: string, kind: string | null) {
    if (kind === "plugin") return;
    if (kind !== null && !["profile", "template", "overlay"].includes(kind))
      reject();
    const row = (await this.rows(kind, null, "", 1, guid(id)))[0];
    if (row) return item(row);
  }
  async list(raw: string) {
    const priv = this.user !== null;
    const params = query(raw, [
      "q",
      "kind",
      "cursor",
      "limit",
      ...(priv ? [] : ["target"]),
    ]);
    const { limit } = page(
      params.limit === undefined
        ? ""
        : "limit=" + encodeURIComponent(params.limit),
    );
    const q = params.q?.trim() || null,
      kind = params.kind ?? null,
      target = params.target ?? null;
    if (q && ([...q].length > 100 || /\p{Cc}/u.test(q))) reject();
    if (target !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(target)) reject();
    if (priv) {
      if (kind && !["template", "profile", "overlay", "package"].includes(kind))
        reject();
      const rows = await this.rows(
        kind || null,
        q,
        params.cursor === undefined ? "" : guid(params.cursor),
        limit + 1,
      );
      return {
        apiVersion: 3,
        items: rows.slice(0, limit).map(item),
        nextCursor: rows.length > limit ? rows[limit - 1].id : null,
      };
    }
    const allowed = kinds(params.kind);
    const cursor =
      params.cursor === undefined ? null : catalogCursor(params.cursor);
    if (cursor) {
      if (
        (cursor.q ?? null) !== q ||
        (cursor.kind ?? null) !== kind ||
        (cursor.target ?? null) !== target
      )
        reject();
      if (cursor.gen != null) reject("expired");
    }
    const active =
      "SELECT 1 FROM cloud_registry_generations WHERE status='active' LIMIT 1";
    if (
      this.db instanceof Pool
        ? (await this.db.query(active)).rowCount
        : this.db.query(active).get()
    )
      reject("unsupported");
    const rows: Row[] = [];
    for (const [rank, k] of kinds().entries()) {
      if (
        !allowed.includes(k) ||
        rank === 0 ||
        rank < (cursor?.rank ?? 0) ||
        rows.length > limit
      )
        continue;
      rows.push(
        ...(await this.rows(
          k,
          q,
          cursor?.rank === rank ? guid(cursor.id) : "",
          limit + 1 - rows.length,
        )),
      );
    }
    const last = rows[limit - 1];
    return {
      apiVersion: 3,
      dataState: "noActiveGeneration",
      generation: null,
      items: rows.slice(0, limit).map(item),
      nextCursor:
        rows.length > limit
          ? encode({
              v: 1,
              gen: null,
              q,
              kind,
              target,
              rank: kinds().indexOf(last.kind),
              id: last.id,
            })
          : null,
    };
  }
}
export function catalog(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  const pub = "/api/v3/catalog/items",
    own = "/api/v3/library/items";
  const store = new Catalog(db);
  app.get(pub, async (c) =>
    c.json(await store.list(new URL(c.req.url).search)),
  );
  app.get(pub + "/:kind/:id", async (c) => {
    query(new URL(c.req.url).search, ["target"]);
    return c.json({
      apiVersion: 3,
      item:
        (await store.get(c.req.param("id")!, c.req.param("kind")!)) ??
        reject("notFound"),
    });
  });
  app.post(pub + "/resolve", async (c) => {
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > 16384) reject();
    const data = z
      .strictObject({
        items: z
          .array(z.object({ kind: z.string(), id: z.string() }))
          .min(1)
          .max(50),
      })
      .parse(
        JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
      );
    const items = [],
      missing = [];
    for (const ref of data.items) {
      const found =
        ["profile", "template"].includes(ref.kind) &&
        z.guid().safeParse(ref.id).success &&
        (await store.get(ref.id, ref.kind));
      if (found) items.push(found);
      else missing.push(ref);
    }
    return c.json({ apiVersion: 3, items, missing });
  });
  app.get(own, session, async (c) =>
    c.json(
      await new Catalog(db, c.var.user.id).list(new URL(c.req.url).search),
    ),
  );
  app.get(own + "/:id", session, async (c) =>
    c.json({
      apiVersion: 3,
      item:
        (await new Catalog(db, c.var.user.id).get(c.req.param("id")!, null)) ??
        reject("notFound"),
    }),
  );
}
