import { Pool } from "pg";
import { PgAssets } from "./pg-media";
import { pgBudget } from "./postgres";
import { fits } from "./wire";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Env } from "./app";
import { inspect } from "./media";
import { digest, cursor, position, page, query, reject } from "./wire";
import { view, throttle } from "./store";
export function label(s: string) {
  s = s.trim();
  if (!s || [...s].length > 120 || /[\p{Cc}\u2028\u2029]/u.test(s)) reject();
  return s;
}
type Image = ReturnType<typeof inspect>;
type Row = Image & {
  id: string;
  sha256: string;
  size: number;
  label: string | null;
  createdAt: string;
};
const fields = "id,sha256,mime,width,height,size,label,created_at createdAt";
function project(r: Row) {
  return {
    ...r,
    label: r.label ?? undefined,
    createdAt: r.createdAt.replace(/000Z$/, "+00:00"),
  };
}
const guid = (id: string) => z.guid().parse(id).toLowerCase();
export class Assets {
  constructor(
    readonly db: Database,
    readonly user: string,
  ) {}
  upload(
    bytes: Buffer,
    hash: string,
    image: Image,
    name: string | null,
    quota?: { maxAssets: number; maxAssetsBytes: number },
  ) {
    const { db, user } = this;
    return db
      .transaction(() => {
        const prior = db
          .query<Row, string[]>(
            "SELECT " +
              fields +
              " FROM cloud_assets WHERE owner_user_id=? AND sha256=?",
          )
          .get(user, hash);
        if (prior) return { created: false, item: project(prior) };
        const { usage, limits } = view(db, user);
        const q = quota ?? limits;
        if (
          usage.assets >= q.maxAssets ||
          !fits(usage.assetBytes, bytes.length, q.maxAssetsBytes)
        )
          reject("quotaExceeded");
        const id = crypto.randomUUID();
        const now = new Date().toISOString().replace("Z", "000Z");
        db.run("INSERT INTO cloud_assets VALUES(?,?,?,?,?,?,?,?,?,?)", [
          id,
          user,
          hash,
          image.mime,
          image.width,
          image.height,
          bytes.length,
          bytes,
          name,
          now,
        ]);
        return {
          created: true,
          item: project({
            id,
            sha256: hash,
            ...image,
            size: bytes.length,
            label: name,
            createdAt: now,
          }),
        };
      })
      .immediate();
  }
  list(raw: string) {
    const { limit, cursor: after } = page(raw);
    const p =
      after === undefined ? undefined : position(after, "assets", this.user);
    if (p && !("t" in p)) reject();
    const rows = this.db
      .query<Row, [string, string | null, string | null, number]>(
        `SELECT ${fields} FROM cloud_assets WHERE owner_user_id=?1 AND (?2 IS NULL OR (created_at,id)<(?2,?3)) ORDER BY created_at DESC,id DESC LIMIT ?4`,
      )
      .all(this.user, p?.t ?? null, p?.id ?? null, limit + 1);
    const last = rows[limit - 1];
    return {
      items: rows.slice(0, limit).map(project),
      nextCursor:
        rows.length > limit
          ? cursor("assets", this.user, { id: last.id, t: last.createdAt })
          : null,
    };
  }
  read(id: string) {
    return (
      this.db
        .query<{ content: Uint8Array; mime: string }, string[]>(
          "SELECT content,mime FROM cloud_assets WHERE owner_user_id=? AND id=?",
        )
        .get(this.user, guid(id)) ?? reject("notFound")
    );
  }
  rename(id: string, name: string | null) {
    return project(
      this.db
        .query<Row, [string | null, string, string]>(
          "UPDATE cloud_assets SET label=? WHERE owner_user_id=? AND id=? RETURNING " +
            fields,
        )
        .get(name, this.user, guid(id)) ?? reject("notFound"),
    );
  }
  remove(raw: string) {
    const id = guid(raw);
    const { db, user } = this;
    return db
      .transaction(() => {
        const rows = db
          .query<{ document: string }, [string]>(
            "SELECT v.document FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.owner_user_id=? AND d.kind='overlay'",
          )
          .iterate(user);
        for (const r of rows) {
          const doc = JSON.parse(r.document);
          for (const element of doc.elements ?? []) {
            if (
              typeof element.assetId === "string" &&
              element.assetId
                .trim()
                .toLowerCase()
                .replace(/^urn:uuid:/, "")
                .replace(/[{}-]/g, "") === id.replaceAll("-", "")
            )
              reject("conflict");
          }
        }
        if (
          !db.run("DELETE FROM cloud_assets WHERE owner_user_id=? AND id=?", [
            user,
            id,
          ]).changes
        )
          reject("notFound");
        return { id, deleted: true };
      })
      .immediate();
  }
}
export function assets(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  const repo = (user: string) =>
    db instanceof Pool ? new PgAssets(db, user) : new Assets(db, user);
  const budget = (scope: string, max: number) =>
    db instanceof Pool ? pgBudget(db, scope, max) : throttle(db, scope, max);
  const p = "/api/v3/assets";
  const path = p + "/:id";
  app.get(p, session, async (c) =>
    c.json(await repo(c.var.user.id).list(new URL(c.req.url).search)),
  );
  app.post(p, session, async (c) => {
    const user = c.var.user.id;
    await budget("asset-upload:" + user, 30);
    const name = query(new URL(c.req.url).search, ["label"]).label;
    const b = Buffer.from(await c.req.arrayBuffer());
    let image;
    try {
      image = inspect(b);
    } catch {
      reject();
    }
    const result = await repo(user).upload(
      b,
      digest(b),
      image,
      name === undefined ? null : label(name),
    );
    return c.json(result.item, result.created ? 201 : 200);
  });
  app.get(path, session, async (c) => {
    const row = await repo(c.var.user.id).read(c.req.param("id")!);
    return new Response(Buffer.from(row.content), {
      headers: {
        "content-type": row.mime,
        "cache-control": "private, max-age=300",
      },
    });
  });
  app.patch(path, session, async (c) => {
    const user = c.var.user.id;
    await budget("asset-write:" + user, 60);
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > 2048) reject();
    const input = z
      .strictObject({ label: z.string().nullable() })
      .parse(
        JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
      );
    return c.json(
      await repo(user).rename(
        c.req.param("id")!,
        input.label === null ? null : label(input.label),
      ),
    );
  });
  app.delete(path, session, async (c) => {
    await budget("asset-write:" + c.var.user.id, 60);
    return c.json(await repo(c.var.user.id).remove(c.req.param("id")!));
  });
}
