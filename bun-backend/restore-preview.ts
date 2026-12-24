// Offline staging for trusted pre-validated repository rows. This database is never opened by the service.
// Keep original bytes and metadata for review. Staged media cannot retain publication status.
import { Database } from "bun:sqlite";
import { z } from "zod";
import { migrateHistory } from "./history";
const positive = z.int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const record = z
  .strictObject({
    collection: z.string().min(1),
    key: z.string().min(1).max(128),
    revision: positive,
    deleted: z.boolean(),
    value: z.json(),
  })
  .refine((r) => r.deleted === (r.value === null));
const version = z.strictObject({
  revision: positive,
  title: z.string().min(1),
  document: z.json(),
  sha256: digest,
  status: z.enum(["published", "draft", "withdrawn", "rejected", "pending"]),
});
const doc = z.strictObject({
  id: z.guid(),
  slug: z.string().min(1),
  revision: positive,
});
const input = z.strictObject({
  workspaceCursor: z.int().nonnegative(),
  workspaceRecords: z.array(record),
  legacyRecords: z.array(record),
  library: z.array(
    doc.extend({
      kind: z.enum(["automation", "template", "profile"]),
      versions: z.array(version).min(1),
    }),
  ),
  media: z.array(doc.extend({ kind: z.enum(["overlay", "package"]), version })),
  assets: z.array(
    z
      .strictObject({
        id: z.guid(),
        sha256: digest,
        mime: z.string(),
        width: positive,
        height: positive,
        size: positive,
        content: z.instanceof(Uint8Array),
        label: z.string().nullable(),
      })
      .refine((a) => a.size === a.content.length),
  ),
});
export class RestorePreview {
  #db = new Database(":memory:");
  constructor() {
    migrateHistory(this.#db);
  }
  close() {
    this.#db.close();
  }
  apply(owner: string, replace: boolean, raw: unknown) {
    const data = input.parse(raw),
      now = new Date().toISOString(),
      db = this.#db;
    z.string().min(1).parse(owner);
    return db
      .transaction(() => {
        db.run(
          "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET cursor=max(cursor,excluded.cursor)",
          [owner, data.workspaceCursor],
        );
        for (const [table, rows] of [
          ["cloud_workspace_records", data.workspaceRecords],
          ["cloud_sync_records", data.legacyRecords],
        ] as const) {
          if (replace)
            db.run("DELETE FROM " + table + " WHERE user_id=?", [owner]);
          for (const r of rows)
            db.run(
              "INSERT INTO " +
                table +
                "(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
              [
                owner,
                r.collection,
                r.key,
                r.revision,
                r.deleted ? null : JSON.stringify(r.value),
                Number(r.deleted),
              ],
            );
        }
        for (const d of [...data.library, ...data.media]) {
          db.run(
            "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
            [d.id, owner, d.kind, d.slug, d.revision, now],
          );
          if (
            !db
              .query(
                "SELECT 1 FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind=? AND slug=? AND revision=?",
              )
              .get(d.id, owner, d.kind, d.slug, d.revision)
          )
            throw Error("Document collision");
          for (const v of "versions" in d ? d.versions : [d.version]) {
            const status = "versions" in d ? v.status : "draft",
              body = JSON.stringify(v.document);
            db.run(
              "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(document_id,revision) DO NOTHING",
              [d.id, v.revision, v.title, body, v.sha256, status, now],
            );
            if (
              !db
                .query(
                  "SELECT 1 FROM cloud_library_versions WHERE document_id=? AND revision=? AND title=? AND document=? AND sha256=? AND status=?",
                )
                .get(d.id, v.revision, v.title, body, v.sha256, status)
            )
              throw Error("Version collision");
          }
        }
        for (const a of data.assets) {
          db.run(
            "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,content,label,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
            [
              a.id,
              owner,
              a.sha256,
              a.mime,
              a.width,
              a.height,
              a.size,
              a.content,
              a.label,
              now,
            ],
          );
          if (
            !db
              .query(
                "SELECT 1 FROM cloud_assets WHERE id=? AND owner_user_id=? AND sha256=? AND content=? AND mime=? AND width=? AND height=? AND size=? AND label IS ?",
              )
              .get(
                a.id,
                owner,
                a.sha256,
                a.content,
                a.mime,
                a.width,
                a.height,
                a.size,
                a.label,
              )
          )
            throw Error("Asset collision");
        }
      })
      .immediate();
  }
  parts(owner: string, max: number) {
    const db = this.#db;
    z.int().min(1).max(10000).parse(max);
    return db.transaction(() => {
      const rows = (sql: string) => {
        const result = db
          .query<Record<string, any>, [string, number]>(sql + " LIMIT ?")
          .all(owner, max + 1);
        if (result.length > max) throw Error("Payload too large");
        return result;
      };
      const records = (table: string) =>
        rows(
          "SELECT collection,key,revision,deleted,value FROM " +
            table +
            " WHERE user_id=? ORDER BY collection,key",
        ).map((r) => ({
          ...r,
          deleted: !!r.deleted,
          value: r.deleted ? null : JSON.parse(r.value),
        }));
      const docs = rows(
        "SELECT d.id,d.kind,d.slug,d.revision,d.published_revision,d.fork_of_document,d.fork_of_revision,v.revision n,v.title,v.document,v.sha256,v.status FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.owner_user_id=? ORDER BY d.id,v.revision",
      ).map(({ n, title, document, sha256, status, ...d }) => ({
        ...d,
        kind: d.kind,
        version: {
          revision: n,
          title,
          document: JSON.parse(document),
          sha256,
          status,
        },
      }));
      const media = (r: { kind: string }) =>
        r.kind === "overlay" || r.kind === "package";
      return {
        cursor:
          db
            .query<{ cursor: number }, [string]>(
              "SELECT cursor FROM cloud_workspace_cursors WHERE user_id=?",
            )
            .get(owner)?.cursor ?? 0,
        legacyRecords: records("cloud_sync_records"),
        workspaceRecords: records("cloud_workspace_records"),
        mediaRows: docs.filter(media),
        libraryRows: docs.filter((r) => !media(r)),
        assets: rows(
          "SELECT id,sha256,mime,width,height,size,label,created_at,content FROM cloud_assets WHERE owner_user_id=? ORDER BY created_at,id",
        ),
      };
    })();
  }
}
