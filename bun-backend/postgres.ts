import { Pool, type PoolClient } from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { reject, integer, query, rules } from "./wire";
import { limits, planSchema } from "./store";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
const root = join(import.meta.dir, "../migrations");
const migrations = readdirSync(root)
  .filter((s) => /^\d+_.*\.sql$/.test(s))
  .sort()
  .map((file) => {
    const sql = readFileSync(join(root, file), "utf8");
    return {
      sql,
      version: file.split("_")[0],
      description: file.slice(15, -4).replaceAll("_", " "),
      checksum: createHash("sha384").update(sql).digest(),
    };
  });
export function connect(raw: string) {
  const url = new URL(raw);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !url.password ||
    !url.username ||
    !/^\/bun_test_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw Error("Expected a dedicated loopback bun_test_ database");
  const pool = new Pool({
    host: "127.0.0.1",
    port: Number(url.port),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    max: 8,
    connectionTimeoutMillis: 2500,
    statement_timeout: 5000,
    options: "-c search_path=public",
  });
  pool.on("error", () => console.error("PostgreSQL connection closed"));
  return pool;
}
export async function transaction<T>(
  pool: Pool,
  fn: (c: PoolClient) => Promise<T>,
) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
async function applied(c: Pool | PoolClient) {
  const { rows } = await c.query(
    "SELECT version,checksum,success FROM _sqlx_migrations ORDER BY version",
  );
  if (
    rows.some(
      (r, i) =>
        !r.success ||
        r.version !== migrations[i]?.version ||
        !migrations[i].checksum.equals(r.checksum),
    )
  )
    throw Error("Unexpected migration history");
  return rows.length;
}
export async function migratePg(
  db: Pool,
  auth: () => Promise<void>,
  through = Number.MAX_SAFE_INTEGER,
) {
  const lock = await db.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(404113)");
    const { rows } = await lock.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public'",
    );
    if (rows.length && !rows.some((r) => r.tablename === "bun_dev_database"))
      throw Error("Foreign database refused");
    if (!rows.length)
      await lock.query(
        "CREATE TABLE bun_dev_database(id boolean PRIMARY KEY CHECK(id)); INSERT INTO bun_dev_database VALUES(true)",
      );
    if (!(await lock.query("SELECT 1 FROM bun_dev_database WHERE id")).rowCount)
      throw Error("Unknown database");
    await auth();
    await lock.query(`CREATE TABLE IF NOT EXISTS _sqlx_migrations(version bigint PRIMARY KEY,description text NOT NULL,installed_on timestamptz NOT NULL DEFAULT now(),success boolean NOT NULL,checksum bytea NOT NULL,execution_time bigint NOT NULL);
 CREATE TABLE IF NOT EXISTS bun_throttle(scope text PRIMARY KEY,started timestamptz NOT NULL,hits int NOT NULL)`);
    const count = await applied(lock);
    if (count && Number(migrations[count - 1].version) > through)
      throw Error("Downgrade refused");
    for (const m of migrations
      .slice(count)
      .filter((m) => Number(m.version) <= through))
      await transaction(db, async (c) => {
        const start = process.hrtime.bigint();
        await c.query(m.sql);
        await c.query(
          "INSERT INTO _sqlx_migrations(version,description,success,checksum,execution_time) VALUES($1,$2,true,$3,$4)",
          [
            m.version,
            m.description,
            m.checksum,
            process.hrtime.bigint() - start,
          ],
        );
      });
  } finally {
    lock.release(true);
  }
}
export async function pgReady(db: Pool) {
  try {
    if ((await applied(db)) !== migrations.length) return false;
    await db.query(
      'SELECT u.id,u.email,s.token,n.is_read,p.plan,w.write_epoch,w.write_epoch_required,r.user_id FROM "user" u,session s,cloud_notifications n,cloud_account_plan p,cloud_workspace_cursors w,cloud_sync_records r LIMIT 0',
    );
    return true;
  } catch {
    return false;
  }
}
export async function pgBudget(db: Pool, scope: string, max: number) {
  const { rows } = await db.query(
    `INSERT INTO bun_throttle VALUES($1,now(),1) ON CONFLICT(scope) DO UPDATE SET
 hits=CASE WHEN bun_throttle.started<=now()-interval '60 seconds' THEN 1 ELSE least(bun_throttle.hits+1,1000000) END,
 started=CASE WHEN bun_throttle.started<=now()-interval '60 seconds' THEN now() ELSE bun_throttle.started END RETURNING hits`,
    [scope],
  );
  if (rows[0].hits > max) reject("rateLimited");
}
export async function pgPlan(db: Pool | PoolClient, user: string) {
  const { rows } = await db.query(
    `SELECT (SELECT plan FROM cloud_account_plan WHERE user_id=$1) plan,
 (SELECT count(*) FROM cloud_workspace_records WHERE user_id=$1) records,
 (SELECT sum(octet_length(value::text)) FROM cloud_workspace_records WHERE user_id=$1) "recordBytes",
 (SELECT count(*) FROM cloud_assets WHERE owner_user_id=$1) assets,
 (SELECT sum(size) FROM cloud_assets WHERE owner_user_id=$1) "assetBytes",
 (SELECT count(*) FROM cloud_library_documents WHERE owner_user_id=$1 AND kind='overlay') overlays,
 (SELECT sum(octet_length(v.document::text)) FROM cloud_library_documents d JOIN cloud_library_versions v ON d.id=v.document_id WHERE owner_user_id=$1 AND kind='overlay') "overlayBytes",
 (SELECT count(*) FROM cloud_backups WHERE owner_user_id=$1) backups,
 (SELECT sum(size_bytes) FROM cloud_backups WHERE owner_user_id=$1) "backupBytes"`,
    [user],
  );
  const { plan: raw, ...values } = rows[0];
  const plan = planSchema.parse(raw ?? "free");
  return {
    plan,
    limits: limits(plan),
    usage: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, Number(v)]),
    ),
  };
}
export function pgRoutes(
  app: Hono<Env>,
  db: Pool,
  session: MiddlewareHandler<Env>,
) {
  const base = "/api/v1/me";
  app.get(base, session, async (c) => {
    const { id, name, email } = c.var.user;
    const roles = (
      await db.query(
        "SELECT role FROM cloud_account_roles WHERE user_id=$1 ORDER BY role",
        [id],
      )
    ).rows.map((r) => r.role);
    return c.json({ id, name, email, roles });
  });
  app.get(base + "/plan", session, async (c) =>
    c.json(await pgPlan(db, c.var.user.id)),
  );
  app.post("/api/v1/admin/account-plan", session, async (c) => {
    const { plan, userId } = z
      .strictObject({ plan: planSchema, userId: z.string() })
      .parse(await c.req.json());
    await transaction(db, async (tx) => {
      if (
        !(
          await tx.query(
            "SELECT role FROM cloud_account_roles WHERE user_id=$1 AND role='admin' FOR SHARE",
            [c.var.user.id],
          )
        ).rowCount
      )
        reject("forbidden");
      await tx.query(
        "INSERT INTO cloud_account_plan(user_id,plan,updated_at) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan,updated_at=excluded.updated_at",
        [userId, plan, Date.now()],
      );
    });
    return c.body(null, 204);
  });
  const n = base + "/notifications";
  app.get(n, session, async (c) => {
    const { limit } = query(new URL(c.req.url).search, ["limit"]);
    const count = integer(limit ?? "0");
    const size = Number(
      rules.notification_limit(limit !== undefined, count < 0n ? 0n : count),
    );
    const { rows } = await db.query(
      `SELECT id,kind,title,body,subject_id "subjectId",is_read "isRead",to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"') "createdAt" FROM cloud_notifications WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2`,
      [c.var.user.id, size],
    );
    return c.json({
      items: rows,
      unread: rows.filter((r) => !r.isRead).length,
    });
  });
  app.post(n + "/read-all", session, async (c) =>
    c.json({
      updated: (
        await db.query(
          "UPDATE cloud_notifications SET is_read=true WHERE user_id=$1 AND NOT is_read",
          [c.var.user.id],
        )
      ).rowCount,
    }),
  );
  app.post(n + "/:id/read", session, async (c) => {
    if (
      !(
        await db.query(
          "UPDATE cloud_notifications SET is_read=true WHERE user_id=$1 AND id=$2",
          [c.var.user.id, z.guid().parse(c.req.param("id"))],
        )
      ).rowCount
    )
      reject("notFound");
    return c.body(null, 204);
  });
}
// Only a blocked decision can be recorded without an independently verified manifest.
export async function recordBlocked(
  db: Pool,
  candidate: string,
  operator: string,
  reason: string,
) {
  if (
    !/^[a-zA-Z0-9_.@-]{1,80}$/.test(operator) ||
    !reason ||
    Buffer.byteLength(reason) > 1024
  )
    reject();
  return transaction(db, async (tx) => {
    const { rows } = await tx.query(
      "SELECT inventory_sha256 FROM cloud_snapshot_candidates WHERE id=$1 FOR UPDATE",
      [candidate],
    );
    if (!rows.length) reject("notFound");
    const id = crypto.randomUUID();
    await tx.query(
      "INSERT INTO cloud_snapshot_promotion_checks(id,candidate_id,inventory_sha256,decision,operator,reason) VALUES($1,$2,$3,'blocked',$4,$5)",
      [id, candidate, rows[0].inventory_sha256, operator, reason],
    );
    await tx.query(
      "INSERT INTO cloud_audit_events(id,actor_user_id,subject_id,action) VALUES($1,$2,$3,'snapshot.candidate_verification_blocked')",
      [crypto.randomUUID(), "operator:" + operator, candidate],
    );
    return id;
  });
}
// Return affected receipts for a caller that owns dispatch. No relay listener is enabled.
export async function expireAccepted(db: Pool) {
  return transaction(db, async (tx) => {
    await tx.query(
      "DELETE FROM cloud_remote_relay_tunnels WHERE expires_at<=now() OR closed",
    );
    await tx.query(
      "DELETE FROM cloud_remote_rtc_negotiations WHERE expires_at<=now()",
    );
    return (
      await tx.query<{ command_id: string; session_id: string }>(
        "UPDATE cloud_remote_commands SET status='expired',updated_at=now() WHERE status='accepted' AND expires_at<now() RETURNING command_id,session_id",
      )
    ).rows;
  });
}
