import { Legacy, legacyRecord } from "./legacy";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { checked } from "./library";
import { label } from "./assets";
import { inspect } from "./media";
import { canonical } from "./portable";
import { digest, reject } from "./wire";
import { view } from "./store";
import { Workspace } from "./workspace";
const id = z.guid().toLowerCase(),
  positive = z.int().positive(),
  date = z.iso.datetime({ offset: true });
const item = z.strictObject({
  id,
  kind: z.enum(["template", "profile"]),
  slug: z.string(),
  revision: positive.max(100),
  title: z.string(),
  document: z.json(),
  sha256: z.string(),
  status: z.literal("draft"),
});
const asset = z.strictObject({
  id,
  sha256: z.string(),
  mime: z.string(),
  width: positive,
  height: positive,
  size: positive,
  label: z.string().transform(label).nullable(),
  createdAt: date,
  contentBase64: z.base64(),
});
import { snapshot } from "./contracts";
const schema = z.object({
  schemaVersion: z.literal(1),
  createdAt: date,
  legacySync: z.strictObject({
    records: z
      .array(legacyRecord)
      .max(1000)
      .refine(
        (rows) =>
          new Set(rows.map((r) => r.collection + "/" + r.key)).size ===
          rows.length,
      ),
  }),
  mediaLibrary: z.strictObject({ documents: z.tuple([]) }),
  library: z.strictObject({ items: z.array(item).max(10000) }),
  assets: z.strictObject({ items: z.array(asset) }),
  workspaceSync: snapshot,
});
export function normalize(input: unknown) {
  const m = schema.parse(input);
  const seen = new Set<string>();
  for (const a of m.assets.items) {
    const b = Buffer.from(a.contentBase64, "base64");
    if (
      b.toString("base64") !== a.contentBase64 ||
      digest(b) !== a.sha256 ||
      b.length !== a.size ||
      seen.has(a.id) ||
      seen.has(a.sha256)
    )
      reject();
    seen.add(a.id);
    seen.add(a.sha256);
    let image;
    try {
      image = inspect(b);
    } catch {
      return reject();
    }
    if (
      image.width !== a.width ||
      image.height !== a.height ||
      image.mime !== a.mime
    )
      reject();
  }
  const revisions = new Map<string, number>();
  for (const i of m.library.items) {
    const doc = checked(i.kind, i.document);
    if (
      i.slug !== doc.slug ||
      doc.title !== i.title ||
      i.sha256 !== digest(doc.data) ||
      i.revision !== (revisions.get(i.id) ?? 0) + 1
    )
      reject();
    revisions.set(i.id, i.revision);
  }
  return m;
}
export const options = z.strictObject({
  mode: z.enum(["replace", "merge"]).default("replace"),
  dryRun: z.boolean().default(false),
});
export function restore(
  db: Database,
  user: string,
  input: unknown,
  { mode, dryRun }: z.infer<typeof options>,
) {
  const m = normalize(input),
    s = m.workspaceSync,
    workspace = new Workspace(db, user);
  const result = {
    mode,
    dryRun,
    applied: !dryRun,
    legacySync: m.legacySync.records.length,
    workspaceSync: s.records.length,
    library: new Set(m.library.items.map((i) => i.id)).size,
    mediaLibrary: 0,
    assets: m.assets.items.length,
  };
  const rollback = Symbol();
  try {
    db.transaction(() => {
      const legacy = new Legacy(db, user);
      const previous = legacy.snapshot();
      const before = new Map(
        previous.records.map((r) => [r.collection + "/" + r.key, r]),
      );
      for (const r of m.legacySync.records) {
        const old = before.get(r.collection + "/" + r.key);
        if (
          (old?.value as any)?.schemaVersion === 2 &&
          (r.value as any)?.schemaVersion === 1
        )
          reject("conflict");
      }
      if (mode === "replace")
        db.run("DELETE FROM cloud_sync_records WHERE user_id=?", [user]);
      if (previous.records.length || m.legacySync.records.length) {
        const head = Math.max(
          previous.cursor + 1,
          ...m.legacySync.records.map((r) => r.revision),
        );
        if (!Number.isSafeInteger(head)) reject();
        db.run("DELETE FROM cloud_sync_changes WHERE user_id=?", [user]);
        db.run(
          "INSERT INTO cloud_sync_cursors VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET cursor=excluded.cursor",
          [user, head],
        );
        for (const r of m.legacySync.records)
          db.run(
            "INSERT INTO cloud_sync_records VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
            [
              user,
              r.collection,
              r.key,
              r.revision,
              r.deleted ? null : JSON.stringify(r.value),
              Number(r.deleted),
            ],
          );
      }
      legacy.snapshot();
      const cursor = Math.max(workspace.state().cursor + 1, s.cursor);
      if (!Number.isSafeInteger(cursor)) reject();
      if (mode === "replace")
        db.run("DELETE FROM cloud_workspace_records WHERE user_id=?", [user]);
      db.run("DELETE FROM cloud_workspace_changes WHERE user_id=?", [user]);
      db.run(
        "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET cursor=excluded.cursor",
        [user, cursor],
      );
      for (const r of s.records)
        db.run(
          "INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
          [
            user,
            r.collection,
            r.key,
            r.revision,
            r.deleted ? null : canonical(r.value),
            Number(r.deleted),
          ],
        );
      for (const a of m.assets.items) {
        const existing = db
          .query(
            "SELECT 1 FROM cloud_assets WHERE id=? AND owner_user_id=? AND sha256=?",
          )
          .get(a.id, user, a.sha256);
        if (existing) continue;
        if (
          !db.run(
            "INSERT OR IGNORE INTO cloud_assets VALUES(?,?,?,?,?,?,?,?,?,?)",
            [
              a.id,
              user,
              a.sha256,
              a.mime,
              a.width,
              a.height,
              a.size,
              Buffer.from(a.contentBase64, "base64"),
              a.label,
              new Date(a.createdAt).toISOString().replace("Z", "000Z"),
            ],
          ).changes
        )
          reject("conflict");
      }
      for (const i of m.library.items) {
        const now = new Date().toISOString();
        if (i.revision === 1)
          db.run(
            "INSERT OR IGNORE INTO cloud_library_documents(id,owner_user_id,kind,slug,created_at) VALUES(?,?,?,?,?)",
            [i.id, user, i.kind, i.slug, now],
          );
        if (
          !db
            .query(
              "SELECT 1 FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind=? AND slug=?",
            )
            .get(i.id, user, i.kind, i.slug)
        )
          reject("conflict");
        if (
          db
            .query(
              "SELECT 1 FROM cloud_library_versions WHERE document_id=? AND revision=? AND sha256=?",
            )
            .get(i.id, i.revision, i.sha256)
        )
          continue;
        if (
          !db.run(
            "INSERT OR IGNORE INTO cloud_library_versions(document_id,revision,title,document,sha256,created_at) VALUES(?,?,?,?,?,?)",
            [i.id, i.revision, i.title, canonical(i.document), i.sha256, now],
          ).changes
        )
          reject("conflict");
        db.run(
          "UPDATE cloud_library_documents SET revision=max(revision,?) WHERE id=? AND owner_user_id=?",
          [i.revision, i.id, user],
        );
      }
      const { usage: u, limits: q } = view(db, user);
      if (
        u.records > q.maxRecords ||
        u.recordBytes > q.maxBytes ||
        u.assets > q.maxAssets ||
        u.assetBytes > q.maxAssetsBytes ||
        db
          .query(
            "SELECT 1 FROM cloud_library_documents d JOIN cloud_library_versions v ON d.id=v.document_id WHERE owner_user_id=? GROUP BY owner_user_id HAVING count(distinct d.id)>100 OR total(length(cast(v.document as blob)))>8388608",
          )
          .get(user)
      )
        reject("quotaExceeded");
      if (dryRun) throw rollback;
    }).immediate();
  } catch (e) {
    if (e !== rollback) throw e;
  }
  return result;
}
