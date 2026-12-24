import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import type { Database } from "bun:sqlite";
import { Pool } from "pg";
import { transaction } from "./postgres";
import { query, reject, integer } from "./wire";
import { z } from "zod";

export const publisherStatus = z.enum(["pending", "approved", "suspended"]);
export const pageLimit = z.int().min(1).max(100).default(50);
type Counts = Record<string, number>;
export function overview(
  p: Counts,
  r: Counts,
  pendingKeys: number,
  auditEvents: number,
) {
  return {
    contractVersion: 1,
    publishers: {
      pending: p.pending ?? 0,
      approved: p.approved ?? 0,
      suspended: p.suspended ?? 0,
    },
    releases: {
      awaitingVerification: r.awaiting_verification ?? 0,
      integrityPassed: r.integrity_passed ?? 0,
      antivirusPassed: r.antivirus_passed ?? 0,
      reviewApproved: r.review_approved ?? 0,
      reviewRejected: r.review_rejected ?? 0,
      rejected: r.rejected ?? 0,
    },
    pendingKeys,
    auditEvents,
  };
}
export function event(row: Record<string, unknown>) {
  return {
    id: row.id,
    action: row.action,
    actorUserId: row.actor_user_id,
    targetUserId: row.target_user_id ?? null,
    publisherId: row.publisher_id ?? null,
    subjectId: row.subject_id ?? null,
    oldRole: row.old_role ?? null,
    newRole: row.new_role ?? null,
    createdAt: row.created_at,
  };
}
type Path = "overview" | "publishers" | "audit";
type Args = (string | number)[];
function plan(path: Path, raw: string) {
  const audit = path === "audit";
  const params = query(
    raw,
    path === "overview"
      ? []
      : audit
        ? ["cursor", "limit"]
        : ["cursor", "limit", "status"],
  );
  const limit = pageLimit.parse(
    params.limit === undefined ? undefined : Number(integer(params.limit)),
  );
  const cursor = z.guid().optional().parse(params.cursor)?.toLowerCase();
  const status = publisherStatus.optional().parse(params.status);
  const table = audit ? "cloud_audit_events" : "cloud_publishers";
  const fields = audit
    ? "id,action,actor_user_id,target_user_id,publisher_id,subject_id,old_role,new_role,created_at"
    : "id,namespace,status,created_at";
  const args: Args = [],
    clauses = [];
  if (cursor) {
    args.push(cursor);
    clauses.push(
      `(created_at,id) ${audit ? "<" : ">"} (SELECT created_at,id FROM ${table} WHERE id=$1)`,
    );
  }
  if (status) clauses.push("status=$" + args.push(status));
  const order = audit ? "created_at DESC,id DESC" : "created_at,id";
  const sql =
    "SELECT " +
    fields +
    " FROM " +
    table +
    (clauses.length ? " WHERE " + clauses.join(" AND ") : "") +
    " ORDER BY " +
    order +
    " LIMIT $" +
    args.push(limit + 1);
  return {
    sql,
    args,
    cursor,
    limit,
    audit,
    lookup: "SELECT id FROM " + table + " WHERE id=$1",
  };
}
const guard =
  "SELECT 1 FROM cloud_account_roles WHERE user_id=$1 AND role='admin'";
const counts = [
  "SELECT status,count(*) n FROM cloud_publishers GROUP BY status",
  "SELECT status,count(*) n FROM cloud_plugin_releases GROUP BY status",
  "SELECT (SELECT count(*) FROM cloud_publisher_keys WHERE status='pending') keys,(SELECT count(*) FROM cloud_audit_events) events",
];
function summarize([p, r, [n]]: any[][]) {
  const map = (rows: any[]) =>
    Object.fromEntries(rows.map((v) => [v.status, Number(v.n)]));
  return overview(map(p), map(r), Number(n.keys), Number(n.events));
}
function projection(p: ReturnType<typeof plan>, rows: any[]) {
  const items = rows.slice(0, p.limit);
  return {
    contractVersion: 1,
    ...(p.audit
      ? { events: items.map(event) }
      : {
          items: items.map((r) => ({
            id: r.id,
            namespace: r.namespace,
            status: r.status,
            createdAt: r.created_at,
          })),
        }),
    nextCursor: rows.length > p.limit ? items.at(-1).id : null,
  };
}
export function adminRead(
  app: Hono<Env>,
  db: Database | Pool,
  session: MiddlewareHandler<Env>,
) {
  for (const path of ["overview", "publishers", "audit"] as const)
    app.get("/api/v1/admin/" + path, session, async (c) => {
      const actor = c.var.user.id;
      const p = plan(path, new URL(c.req.url).search);
      if (db instanceof Pool) {
        return c.json(
          await transaction(db, async (tx) => {
            await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
            if (!(await tx.query(guard + " FOR SHARE", [actor])).rowCount)
              reject("forbidden");
            if (path === "overview") {
              const rows = [];
              for (const sql of counts) rows.push((await tx.query(sql)).rows);
              return summarize(rows);
            }
            if (p.cursor && !(await tx.query(p.lookup, [p.cursor])).rowCount)
              reject();
            return projection(p, (await tx.query(p.sql, p.args)).rows);
          }),
        );
      }
      return c.json(
        db.transaction(() => {
          const run = (sql: string, args: Args = []) =>
            db.query(sql.replace(/\$(\d+)/g, "?$1")).all(...args);
          if (!run(guard, [actor]).length) reject("forbidden");
          if (path === "overview")
            return summarize(counts.map((sql) => run(sql)));
          if (p.cursor && !run(p.lookup, [p.cursor]).length) reject();
          return projection(p, run(p.sql, p.args));
        })(),
      );
    });
}
