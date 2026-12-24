import { Database } from "bun:sqlite";
import { z } from "zod";
import { reject, integer, query, rules } from "./wire";
export const planSchema = z.enum(["free", "pro", "max"]);
type Plan = z.infer<typeof planSchema>;
const M = 1024 * 1024;
export function limits(plan: Plan) {
  const i = planSchema.options.indexOf(plan);
  return {
    maxRecords: [1000, 10000, 50000][i],
    maxBytes: [8, 64, 256][i] * M,
    maxChanges: [10000, 100000, 500000][i],
    maxChangeBytes: [16, 128, 512][i] * M,
    maxAssets: [200, 1000, 5000][i],
    maxAssetsBytes: [32, 256, 1024][i] * M,
    maxOverlays: [50, 250, 1000][i],
    maxRevisionsPerOverlay: [100, 500, 2000][i],
    maxOverlayBytes: [16, 64, 256][i] * M,
    maxBackups: [3, 20, 100][i],
    maxBackupBytes: [16, 128, 1024][i] * M,
  };
}
export function planFor(db: Database, user: string) {
  const row = db
    .query<{ plan: string }, [string]>(
      "SELECT plan FROM cloud_account_plan WHERE user_id=?",
    )
    .get(user);
  return planSchema.safeParse(row?.plan).data ?? "free";
}
export function assign(db: Database, actor: string, user: string, plan: Plan) {
  db.transaction(() => {
    if (
      !db
        .query(
          "SELECT 1 FROM cloud_account_roles WHERE user_id=? AND role='admin'",
        )
        .get(actor)
    )
      reject("forbidden");
    db.run(
      "INSERT INTO cloud_account_plan VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan,updated_at=excluded.updated_at",
      [user, planSchema.parse(plan), Date.now()],
    );
  }).immediate();
}
export function view(db: Database, user: string) {
  const plan = planFor(db, user);
  const usage = db
    .query<Record<string, number>, string[]>(
      `SELECT
 (SELECT count(*) FROM cloud_workspace_records WHERE user_id=?1) records,
 (SELECT total(length(cast(value AS blob))) FROM cloud_workspace_records WHERE user_id=?1) recordBytes,
 (SELECT count(*) FROM cloud_assets WHERE owner_user_id=?1) assets,
 (SELECT total(size) FROM cloud_assets WHERE owner_user_id=?1) assetBytes,
 (SELECT count(*) FROM cloud_library_documents WHERE owner_user_id=?1 AND kind='overlay') overlays,
 (SELECT total(length(cast(document AS blob))) FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.owner_user_id=?1 AND kind='overlay') overlayBytes,
 (SELECT count(*) FROM cloud_backups WHERE owner_user_id=?1) backups,
 (SELECT total(size_bytes) FROM cloud_backups WHERE owner_user_id=?1) backupBytes`,
    )
    .get(user)!;
  return { plan, limits: limits(plan), usage };
}
export function throttle(db: Database, scope: string, max: number) {
  db.transaction(() => {
    db.run("DELETE FROM bun_throttle WHERE started<=?", [Date.now() - 60000]);
    db.run(
      "INSERT INTO bun_throttle VALUES(?,?,1) ON CONFLICT(scope) DO UPDATE SET hits=hits+1",
      [scope, Date.now()],
    );
    if (
      db
        .query("SELECT 1 FROM bun_throttle WHERE scope=? AND hits>?")
        .get(scope, max)
    )
      reject("rateLimited");
  }).immediate();
}
export function notify(
  db: Database,
  user: string,
  kind: string,
  title: string,
  body: string,
  subject: string | null,
) {
  const id = crypto.randomUUID();
  db.run(
    "INSERT INTO cloud_notifications(id,user_id,kind,title,body,subject_id,created_at) VALUES(?,?,?,?,?,?,?)",
    [id, user, kind, title, body, subject, new Date().toISOString()],
  );
  return id;
}
export function reviewers(
  db: Database,
  exclude: string,
  ...args: [string, string, string, string | null]
) {
  const ids = db
    .query<{ user_id: string }, [string]>(
      "SELECT DISTINCT user_id FROM cloud_account_roles WHERE role IN ('admin','moderator') AND user_id<>?",
    )
    .all(exclude);
  for (const row of ids) notify(db, row.user_id, ...args);
  return ids.length;
}
export function notifications(db: Database, user: string, raw: string) {
  const { limit } = query(raw, ["limit"]);
  const n = integer(limit ?? "0");
  const size = Number(
    rules.notification_limit(limit !== undefined, n < 0n ? 0n : n),
  );
  const items = db
    .query<{ isRead: number; createdAt: string; id: string }, [string, number]>(
      "SELECT id,kind,title,body,subject_id subjectId,is_read isRead,created_at createdAt FROM cloud_notifications WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT ?",
    )
    .all(user, size)
    .map((r) => ({
      ...r,
      isRead: !!r.isRead,
      createdAt: r.createdAt.replace(" ", "T").replace(/Z$/, "+00:00"),
    }));
  return { items, unread: items.filter((i) => !i.isRead).length };
}
export function read(db: Database, user: string, id: string) {
  if (
    !db.run(
      "UPDATE cloud_notifications SET is_read=1 WHERE user_id=? AND id=?",
      [user, z.guid().parse(id).toLowerCase()],
    ).changes
  )
    reject("notFound");
}
export function readAll(db: Database, user: string) {
  return {
    updated: db.run(
      "UPDATE cloud_notifications SET is_read=1 WHERE user_id=? AND is_read=0",
      [user],
    ).changes,
  };
}
