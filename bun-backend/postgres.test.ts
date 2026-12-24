import { test, expect, beforeAll, afterAll } from "bun:test";
import { connect } from "./postgres";
import { randomBytes } from "node:crypto";
const secret = randomBytes(32).toString("hex");
function bind(port = 0) {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: () => new Response(),
  });
}
const listener = bind(),
  port = listener.port!;
await listener.stop(true);
const origin = "http://127.0.0.1:" + port;
function run(env: Record<string, string>, mode = "serve") {
  return Bun.spawn([process.execPath, "server.ts", mode], {
    env: { PORT: String(port), BUN_BACKEND_SECRET: secret, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}
test("railway_configuration_is_rejected_before_connecting", async () => {
  const proc = run({
    DATABASE_URL: "postgres://deploy-user@127.0.0.1:1/unused",
    AUTH_SECRET: secret,
    APP_ORIGIN: origin,
    PORT: "8080",
    BIND_ADDR: "127.0.0.1:8080",
    RAILWAY_ENVIRONMENT_NAME: "production",
  });
  expect(await proc.exited).not.toBe(0);
  const text =
    (await new Response(proc.stdout).text()) +
    (await new Response(proc.stderr).text());
  for (const word of ["PORT", "loopback"]) expect(text).toContain(word);
  for (const word of [secret, "deploy-user"]) expect(text).not.toContain(word);
});
if (process.env.BUN_PG_FIXTURE) {
  const url = new URL(process.env.BUN_PG_FIXTURE);
  const admin = connect(url.href);
  const name = "bun_test_" + randomBytes(8).toString("hex");
  url.pathname = "/" + name;
  const db = connect(url.href);
  const env = { BUN_TEST_DATABASE_URL: url.href };
  let server: ReturnType<typeof run> | undefined;
  beforeAll(async () => {
    await admin.query("CREATE DATABASE " + name);
  });
  afterAll(async () => {
    server?.kill("SIGTERM");
    await server?.exited;
    await db.end();
    await admin.query("DROP DATABASE " + name);
    await admin.end();
  });
  async function migrate() {
    const proc = run(env, "migrate");
    expect(await proc.exited).toBe(0);
    return (
      (await new Response(proc.stdout).text()) +
      (await new Response(proc.stderr).text())
    );
  }
  test("migrate_mode_applies_schema_and_exits_without_listening", async () => {
    const text = await migrate();
    for (const word of [
      "startup mode",
      'mode="migrate"',
      "migrations applied; exiting without starting the HTTP server",
    ])
      expect(text).toContain(word);
    expect(text).not.toContain("HTTP listener bound");
    expect(
      (await db.query("select version from _sqlx_migrations where success"))
        .rowCount,
    ).toBe(47);
    await bind(port).stop(true);
  });
  async function start() {
    if (server) return;
    await migrate();
    server = run(env);
    for (let i = 0; i < 100; i++) {
      if (
        (await fetch(origin + "/health/live").catch(() => null))?.status === 200
      )
        return;
      await Bun.sleep(50);
    }
    throw Error("startup failed");
  }
  test("server_mode_listens_and_reports_ready_after_migrations", async () => {
    await start();
    for (const path of ["live", "ready"])
      expect((await fetch(origin + "/health/" + path)).status).toBe(200);
  });
  async function fixture() {
    await start();
    const signup = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        email: crypto.randomUUID() + "@example.com",
        password: randomBytes(16).toString("hex"),
      }),
    });
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie()[0]!.split(";")[0]!;
    const id = ((await signup.json()) as any).user.id;
    const request = (path: string, value?: unknown) =>
      fetch(origin + "/api/v2/sync/collections/" + path, {
        method: value ? "PUT" : "GET",
        headers: {
          cookie,
          origin,
          "content-type": "application/json",
          ...(value ? { "if-none-match": "*" } : {}),
        },
        body: JSON.stringify(value),
      });
    return { id, request, cookie };
  }
  test("workspace_selection_accepts_legacy_ids_and_release_version_boundaries", async () => {
    const { request } = await fixture();
    const version = "1.0.0+" + "a".repeat(122);
    expect(version.length).toBe(128);
    const value = {
      schemaVersion: 1,
      pluginId: "hotkeys",
      version,
      enabled: false,
    };
    const path = "plugin-selections/";
    for (const method of ["PUT", "GET"]) {
      const r = await request(
        path + "hotkeys",
        method === "PUT" ? value : undefined,
      );
      expect(r.status).toBe(method === "PUT" ? 201 : 200);
      expect(((await r.json()) as any).value).toEqual(value);
    }
    for (const [pluginId, v, status] of [
      ["1.old", "1.0.0", 201],
      ["1bad", "1.0.0", 400],
      ["textintel", version + "a", 400],
    ] as const)
      expect(
        (await request(path + pluginId, { ...value, pluginId, version: v }))
          .status,
      ).toBe(status);
  });
  test("variables_share_the_record_quota_and_the_write_rate_limit", async () => {
    const { id, request } = await fixture();
    await db.query(
      "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES($1,1)",
      [id],
    );
    await db.query(
      "INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) SELECT $1,'variables','v'||n,1,jsonb_build_object('schemaVersion',1,'name','v'||n,'type','number','value',n),false FROM generate_series(1,1000) n",
      [id],
    );
    const variable = (name: string) => ({
      schemaVersion: 1,
      name,
      type: "text",
      value: "x",
    });
    expect((await request("variables/extra", variable("extra"))).status).toBe(
      507,
    );
    expect(
      (await request("preferences/desktop", { schemaVersion: 1 })).status,
    ).toBe(507);
    const other = await fixture();
    let last = 0;
    for (let i = 0; i < 121; i++) {
      const r = await other.request("variables/limited", variable("limited"));
      last = r.status;
      await r.text();
    }
    expect(last).toBe(429);
  }, 15000);
  test("PostgreSQL owner notifications and plan", async () => {
    const { legacyFlow } = await import("./legacy-flow");
    await legacyFlow(
      origin,
      (await fixture()).cookie,
      (await fixture()).cookie,
      (req) => fetch(req),
    );

    const a = await fixture(),
      b = await fixture(),
      id = crypto.randomUUID();
    await db.query(
      "insert into cloud_notifications(id,user_id,kind,title) values($1,$2,'event','test')",
      [id, a.id],
    );
    const call = (cookie: string, path: string, method = "GET") =>
      fetch(origin + "/api/v1/me/" + path, {
        method,
        headers: { cookie, origin },
      });
    expect(((await (await call(a.cookie, "plan")).json()) as any).plan).toBe(
      "free",
    );
    expect(
      ((await (await call(a.cookie, "notifications")).json()) as any).unread,
    ).toBe(1);
    expect(
      (await call(b.cookie, "notifications/" + id + "/read", "POST")).status,
    ).toBe(404);
    expect(
      (await call(a.cookie, "notifications/" + id + "/read", "POST")).status,
    ).toBe(204);
    expect(
      await (await call(a.cookie, "notifications/read-all", "POST")).json(),
    ).toEqual({ updated: 0 });
  });
  test("readiness_refuses_missing_or_incompatible_schema", async () => {
    await start();
    const { create } = await import("./app");
    const isolated = connect(url.href);
    const app = await create(isolated, origin, secret);
    const ready = async () =>
      (await app.request(origin + "/health/ready")).status;
    const live = async () =>
      (await app.request(origin + "/health/live")).status;
    try {
      await db.query(
        "CREATE TABLE orig AS TABLE _sqlx_migrations; DELETE FROM _sqlx_migrations",
      );
      expect(await live()).toBe(200);
      expect(await ready()).toBe(503);
      await db.query("INSERT INTO _sqlx_migrations SELECT * FROM orig");
      expect(await ready()).toBe(200);
      for (const change of ["checksum=decode('00','hex')", "success=false"]) {
        await db.query(
          "UPDATE _sqlx_migrations SET " +
            change +
            " WHERE version=(SELECT min(version) FROM orig)",
        );
        expect(await ready()).toBe(503);
        await db.query(
          "DELETE FROM _sqlx_migrations; INSERT INTO _sqlx_migrations SELECT * FROM orig",
        );
      }
      for (const [table, columns] of [
        ['"user"', "id text primary key"],
        ["cloud_workspace_cursors", "user_id text,cursor bigint"],
        ["cloud_sync_records", "dummy text"],
      ]) {
        await db.query(
          "ALTER TABLE " +
            table +
            " RENAME TO original_table; CREATE TABLE " +
            table +
            "(" +
            columns +
            ")",
        );
        try {
          expect(await ready()).toBe(503);
          if (table === "cloud_workspace_cursors") {
            await db.query(
              "ALTER TABLE cloud_workspace_cursors ADD COLUMN write_epoch bigint",
            );
            expect(await ready()).toBe(503);
          }
        } finally {
          await db.query(
            "DROP TABLE " +
              table +
              "; ALTER TABLE original_table RENAME TO " +
              table,
          );
        }
        expect(await ready()).toBe(200);
      }
      await db.query(
        "INSERT INTO _sqlx_migrations SELECT 99999999999999,'unknown',now(),true,decode('00','hex'),0",
      );
      expect(await ready()).toBe(503);
    } finally {
      await isolated.end();
      await db.query(
        "DELETE FROM _sqlx_migrations; INSERT INTO _sqlx_migrations SELECT * FROM orig; DROP TABLE orig",
      );
    }
    expect(await ready()).toBe(503);
    expect(await live()).toBe(200);
  });
  test("migration_upgrade_preserves_data_through_revocation_tables", async () => {
    const { migratePg, recordBlocked } = await import("./postgres");
    const { getMigrations } = await import("better-auth/db/migration");
    const { betterAuth } = await import("better-auth");
    const drill = name + "_drill";
    await admin.query("CREATE DATABASE " + drill);
    const pool = connect(url.href + "_drill");
    try {
      const options = {
        database: pool,
        secret,
        baseURL: origin,
        emailAndPassword: { enabled: true },
        telemetry: { enabled: false },
      };
      const upgrade = (through?: number) =>
        migratePg(
          pool,
          async () => {
            await (await getMigrations(options)).runMigrations();
          },
          through,
        );
      await upgrade(20261102000016);
      const auth = betterAuth(options);
      const signup = async () =>
        (
          await auth.api.signUpEmail({
            body: {
              name: "Drill",
              email: crypto.randomUUID() + "@example.test",
              password: randomBytes(16).toString("hex"),
            },
          })
        ).user.id;
      const user = await signup(),
        reviewer = await signup();
      const uuid = () => crypto.randomUUID();
      const publisher = uuid(),
        key = uuid(),
        upload = uuid(),
        release = uuid(),
        candidate = uuid(),
        legacy = uuid();
      const query = (sql: string, args: string[] = []) => pool.query(sql, args);
      await query(
        "INSERT INTO cloud_publishers(id,namespace,status) VALUES($1,'drill','approved')",
        [publisher],
      );
      await query(
        "INSERT INTO cloud_publisher_memberships(publisher_id,user_id,role) VALUES($1,$2,'owner')",
        [publisher, user],
      );
      await query(
        "INSERT INTO cloud_account_roles(user_id,role) VALUES($1,'admin')",
        [reviewer],
      );
      await query(
        "INSERT INTO cloud_publisher_keys(id,publisher_id,key_id,public_key,fingerprint,status,requested_by) VALUES($1,$2,$3,'cGtleQ',$4,'approved',$5)",
        [
          key,
          publisher,
          "k" + uuid().replaceAll("-", ""),
          "f".repeat(64),
          user,
        ],
      );
      await query(
        "INSERT INTO cloud_upload_sessions(id,publisher_id,requested_by,idempotency_key,expected_size,expected_sha256,object_key,status,expires_at,version_id) VALUES($1,$2,$3,$4,5,$5,'quarantine/drill','quarantined',now(),'version')",
        [
          upload,
          publisher,
          user,
          "drill" + upload.replaceAll("-", ""),
          "a".repeat(64),
        ],
      );
      await query(
        "INSERT INTO cloud_plugin_releases(id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by) VALUES($1,$2,$3,$4,'drill.plugin','1.0.0','any','review_approved',$5)",
        [release, publisher, upload, key, user],
      );
      await query(
        "INSERT INTO cloud_verification_jobs(upload_id,release_id,status,attempts,result_class) VALUES($1,$2,'antivirus_passed',1,'antivirus_passed')",
        [upload, release],
      );
      await query(
        "INSERT INTO cloud_moderation_events(id,release_id,actor_user_id,decision,reason_code) VALUES($1,$2,$3,'approve','policy_reviewed')",
        [uuid(), release, reviewer],
      );
      await query(
        "INSERT INTO cloud_publication_jobs(id,release_id,requested_by,status) VALUES($1,$2,$3,'queued')",
        [uuid(), release, reviewer],
      );
      await query(
        "INSERT INTO cloud_snapshot_candidates(id,status,root_fingerprint,inventory_sha256,release_count,file_count) VALUES($1,'candidate',$2,$3,1,1)",
        [candidate, "b".repeat(64), "c".repeat(64)],
      );
      await query(
        "INSERT INTO cloud_snapshot_candidate_files(candidate_id,path,sha256,size,object_key,version_id) VALUES($1,'root.json',$2,1,'drill-object','v1')",
        [candidate, "d".repeat(64)],
      );
      await upgrade(20261102000017);
      await query(
        "INSERT INTO cloud_snapshot_promotion_checks(id,candidate_id,decision,operator,reason) VALUES($1,$2,'verified','drill','pre-upgrade')",
        [legacy, candidate],
      );
      await upgrade(20261102000019);
      const check = async () =>
        (
          await query(
            "SELECT * FROM cloud_snapshot_promotion_checks WHERE id=$1",
            [legacy],
          )
        ).rows[0];
      expect((await check()).inventory_sha256).toBe("c".repeat(64));
      await upgrade(20261102000020);
      expect((await check()).manifest_sha256).toBeNull();
      for (const table of [
        "publishers",
        "publisher_memberships",
        "account_roles",
        "publisher_keys",
        "upload_sessions",
        "plugin_releases",
        "verification_jobs",
        "moderation_events",
        "publication_jobs",
        "snapshot_candidates",
        "snapshot_candidate_files",
        "snapshot_promotion_checks",
      ])
        expect((await query("SELECT * FROM cloud_" + table)).rowCount).toBe(1);
      await query(
        "INSERT INTO cloud_release_yanks(release_id,yanked_by,reason) VALUES($1,$2,'drill')",
        [release, reviewer],
      );
      await query(
        "INSERT INTO cloud_release_advisories(release_id,severity,message,url,created_by) VALUES($1,'high','drill',NULL,$2)",
        [release, reviewer],
      );
      await recordBlocked(pool, candidate, "drill", "upgrade drill");
      expect(
        (await query("SELECT * FROM cloud_snapshot_promotion_checks")).rowCount,
      ).toBe(2);
      for (const t of ["release_yanks", "release_advisories"])
        expect((await query("SELECT * FROM cloud_" + t)).rowCount).toBe(1);
      expect(
        (
          await query(
            "SELECT * FROM cloud_audit_events WHERE action='snapshot.candidate_verification_blocked'",
          )
        ).rowCount,
      ).toBe(1);
      await upgrade();
      expect((await query("SELECT * FROM _sqlx_migrations")).rowCount).toBe(47);
    } finally {
      await pool.end();
      await admin.query("DROP DATABASE " + drill);
    }
  }, 15000);
}
