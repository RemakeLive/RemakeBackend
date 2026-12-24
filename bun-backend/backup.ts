import { Legacy } from "./legacy";
import { normalize, options, restore } from "./restore";
import { fits } from "./wire";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import { z } from "zod";
import { Workspace, HttpError } from "./workspace";
import { Library } from "./library";
import { throttle, view } from "./store";
import { digest, reject } from "./wire";
const metadata =
  "id,name,created_at createdAt,size_bytes sizeBytes,workspace_records workspaceSync,library_documents library,media_documents mediaLibrary,assets";
type Meta = {
  id: string;
  name: string;
  createdAt: string;
  sizeBytes: number;
  workspaceSync: number;
  library: number;
  mediaLibrary: number;
  assets: number;
};
const bound = 64 * 1024 * 1024;
export class Backups {
  constructor(
    readonly db: Database,
    readonly owner: string,
  ) {}
  build() {
    const { db, owner } = this;
    return db.transaction(() => {
      if (
        db
          .query(
            "SELECT 1 FROM cloud_library_documents WHERE owner_user_id=? AND kind NOT IN ('template','profile')",
          )
          .get(owner)
      )
        reject("unsupported");
      const workspaceSync = new Workspace(db, owner).snapshot();
      const library = { items: new Library(db, owner).export() };
      const items = [];
      let bytes = 0;
      for (const r of db
        .query<
          {
            id: string;
            sha256: string;
            mime: string;
            width: number;
            height: number;
            size: number;
            label: string | null;
            createdAt: string;
            content: Uint8Array;
          },
          [string]
        >(
          "SELECT id,sha256,mime,width,height,size,label,created_at createdAt,content FROM cloud_assets WHERE owner_user_id=? ORDER BY created_at,id",
        )
        .iterate(owner)) {
        const { content, ...row } = r;
        bytes += content.length;
        if (bytes > bound) throw new HttpError(413);
        const buf = Buffer.from(content);
        if (digest(buf) !== row.sha256 || buf.length !== row.size)
          throw new HttpError(503);
        items.push({
          ...row,
          createdAt: row.createdAt.replace(/000Z$/, "+00:00"),
          contentBase64: buf.toString("base64"),
        });
      }
      const manifest = {
        schemaVersion: 1,
        createdAt: new Date().toISOString().replace("Z", "+00:00"),
        legacySync: { records: new Legacy(db, owner).snapshot().records },
        workspaceSync,
        library,
        mediaLibrary: { documents: [] },
        assets: { items },
      };
      if (Buffer.byteLength(JSON.stringify(manifest)) > bound)
        throw new HttpError(413);
      return manifest;
    })();
  }
  list() {
    return this.db
      .query<Meta, [string]>(
        "SELECT " +
          metadata +
          " FROM cloud_backups WHERE owner_user_id=? ORDER BY created_at DESC,id DESC LIMIT 100",
      )
      .all(this.owner);
  }
  insert(
    id: string,
    name: string,
    data: string,
    size: number,
    counts: [number, number, number, number],
  ) {
    return this.db
      .query<
        Meta,
        [
          string,
          string,
          string,
          string,
          number,
          number,
          number,
          number,
          number,
          string,
        ]
      >(
        "INSERT INTO cloud_backups VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING " +
          metadata,
      )
      .get(
        id,
        this.owner,
        name,
        data,
        size,
        ...counts,
        new Date().toISOString().replace("Z", "+00:00"),
      )!;
  }
  save(name: string, input?: unknown) {
    return this.db
      .transaction(() => {
        const { limits, usage } = view(this.db, this.owner);
        if (usage.backups >= limits.maxBackups) throw new HttpError(413);
        const m = input == null ? this.build() : normalize(input),
          data = JSON.stringify(m),
          size = Buffer.byteLength(data);
        if (!fits(usage.backupBytes, size, limits.maxBackupBytes))
          throw new HttpError(413);
        return this.insert(crypto.randomUUID(), name, data, size, [
          m.workspaceSync.records.length,
          m.library.items.length,
          0,
          m.assets.items.length,
        ]);
      })
      .immediate();
  }
  get(id: string) {
    const row =
      this.db
        .query<{ manifest: string }, string[]>(
          "SELECT manifest FROM cloud_backups WHERE id=? AND owner_user_id=?",
        )
        .get(z.guid().parse(id).toLowerCase(), this.owner) ??
      reject("notFound");
    return JSON.parse(row.manifest);
  }
  delete(id: string) {
    if (
      !this.db.run("DELETE FROM cloud_backups WHERE id=? AND owner_user_id=?", [
        z.guid().parse(id).toLowerCase(),
        this.owner,
      ]).changes
    )
      reject("notFound");
    return { deleted: true };
  }
}
export function backups(
  app: Hono<Env>,
  db: Database,
  session: MiddlewareHandler<Env>,
) {
  const p = "/api/v2/me/backups";
  app.get("/api/v2/me/backup", session, (c) => {
    throttle(db, "export:" + c.var.user.id, 10);
    return c.json(new Backups(db, c.var.user.id).build());
  });
  app.get(p, session, (c) => {
    throttle(db, "read:" + c.var.user.id, 60);
    return c.json({ items: new Backups(db, c.var.user.id).list() });
  });
  app.post(p, session, async (c) => {
    throttle(db, "write:" + c.var.user.id, 10);
    const input = z
      .strictObject({
        name: z
          .string()
          .trim()
          .min(1)
          .refine((s) => [...s].length <= 120),
        manifest: z.unknown().optional(),
      })
      .parse(await c.req.json());
    return c.json(
      new Backups(db, c.var.user.id).save(input.name, input.manifest),
    );
  });
  app.get(p + "/:id", session, (c) =>
    c.json(new Backups(db, c.var.user.id).get(c.req.param("id")!)),
  );
  app.delete(p + "/:id", session, (c) => {
    throttle(db, "write:" + c.var.user.id, 30);
    return c.json(new Backups(db, c.var.user.id).delete(c.req.param("id")!));
  });
  app.post("/api/v2/me/restore", session, async (c) => {
    const user = c.var.user.id;
    throttle(db, "write:" + user, 30);
    const body = options
      .extend({ manifest: z.json() })
      .parse(await c.req.json());
    return c.json(restore(db, user, body.manifest, body));
  });
  app.post(p + "/:id/restore", session, async (c) => {
    const user = c.var.user.id;
    throttle(db, "write:" + user, 30);
    const body = options.parse(await c.req.json());
    return c.json(
      restore(db, user, new Backups(db, user).get(c.req.param("id")!), body),
    );
  });
}
