import { fixtureUrl } from "./pg-drill";
import { migratePg, pgReady } from "./postgres";
import { getMigrations } from "better-auth/db/migration";
import { betterAuth } from "better-auth";
import { username } from "better-auth/plugins";
import { canonical } from "./portable";
import { isDeepStrictEqual } from "node:util";
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./postgres";
import { create } from "./app";
import { pgCommand, drill } from "./pg-drill";
import { Volume, digest, filename } from "./volume";
import { verify } from "./offline";
test("postgres_tools_receive_decoded_credentials_without_command_line_secrets", () => {
  const cmd = pgCommand(
    "postgres://user:p%40ss@[::1]:5544/example?sslmode=require",
  );
  expect(cmd.database).toBe("example");
  expect(cmd.env).toEqual({
    PGHOST: "::1",
    PGPORT: "5544",
    PGUSER: "user",
    PGPASSWORD: "p@ss",
    PGSSLMODE: "require",
  });
  expect(cmd.args.join(" ")).not.toContain("p@ss");
  for (const s of ["unknown=x", "sslmode=require&sslmode=disable"]) {
    expect(() => pgCommand("postgres://user@localhost/db?" + s)).toThrow();
    expect(() =>
      pgCommand("postgres://user:fixture@localhost/db?" + s),
    ).toThrow();
  }
});
if (process.env.BUN_PG_FIXTURE && process.env.BUN_PG_DRILL === "1") {
  test("populated_pre_v2_upgrade_and_real_archive_restore_preserve_all_domains", async () => {
    const id = () => crypto.randomUUID(),
      url = new URL(process.env.BUN_PG_FIXTURE!),
      admin = connect(url.href);
    const name = "bun_test_" + id().replaceAll("-", "");
    url.pathname = "/" + name;
    const dir = mkdtempSync(join(tmpdir(), "pg-drill-")),
      objects = mkdtempSync(join(dir, "volume-"));
    const db = connect(url.href),
      origin = "http://127.0.0.1:3999",
      secret = id();
    let recovered = "",
      created = false;
    try {
      await admin.query("CREATE DATABASE " + name);
      created = true;

      const login = {
        email: "local@example.test",
        password: id(),
        name: "Local",
      };
      const send = (
        service: typeof app,
        path: string,
        body: unknown,
        cookie = "",
        method = "POST",
      ) =>
        service.request(origin + path, {
          method,
          headers: {
            origin,
            cookie,
            "content-type": "application/json",
            ...(method === "PUT" ? { "if-none-match": "*" } : {}),
          },
          body: JSON.stringify(body),
        });
      const options = {
        database: db,
        secret,
        baseURL: origin,
        emailAndPassword: { enabled: true },
        plugins: [username()],
        telemetry: { enabled: false },
      };
      const migrate = (through?: number) =>
        migratePg(
          db,
          async () => {
            await (await getMigrations(options)).runMigrations();
          },
          through,
        );
      await migrate(20261102000024);
      const auth = betterAuth(options);
      const owner = (await auth.api.signUpEmail({ body: login })).user.id;
      const reviewer = (
        await auth.api.signUpEmail({
          body: { ...login, email: "review@example.test" },
        })
      ).user.id;
      await db.query(
        "INSERT INTO cloud_account_roles(user_id,role) VALUES($1,'moderator')",
        [reviewer],
      );
      await db.query(
        "INSERT INTO cloud_sync_cursors(user_id,cursor) VALUES($1,2)",
        [owner],
      );
      for (const [revision, key] of [
        [1, "fixture.one"],
        [2, "fixture.two"],
      ] as const) {
        const input = [
          owner,
          key,
          revision,
          JSON.stringify({
            schemaVersion: 1,
            pluginId: key,
            version: "1.0.0",
            enabled: true,
          }),
        ];
        await db.query(
          "INSERT INTO cloud_sync_records VALUES($1,'plugin-selections',$2,$3,$4,false)",
          input,
        );
        await db.query(
          "INSERT INTO cloud_sync_changes VALUES($1,$3,'plugin-selections',$2,$4,false)",
          input,
        );
      }
      async function snapshot(pool: typeof db) {
        const rows: Record<string, string[]> = {};
        const tables = (
          await pool.query(
            "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
          )
        ).rows;
        for (const { tablename: t } of tables) {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(t))
            throw Error("Unexpected identifier");
          rows[t] = (
            await pool.query(
              'SELECT to_jsonb(r)::text AS body FROM "' +
                t +
                '" r ORDER BY body',
            )
          ).rows.map((r) => r.body);
        }
        return rows;
      }
      function unchanged(
        before: Record<string, string[]>,
        after: Record<string, string[]>,
      ) {
        for (const [table, rows] of Object.entries(before)) {
          if (table === "_sqlx_migrations")
            expect(rows.every((r) => after[table].includes(r))).toBe(true);
          else expect(isDeepStrictEqual(rows, after[table])).toBe(true);
        }
      }
      const old = await snapshot(db);
      expect(old.cloud_sync_records).toHaveLength(2);
      expect(await pgReady(db)).toBe(false);
      await migrate(20261108000001);
      const v2 = await snapshot(db);
      unchanged(old, v2);
      for (const key of [
        "cloud_workspace_cursors",
        "cloud_workspace_records",
        "cloud_workspace_changes",
        "cloud_library_documents",
        "cloud_library_versions",
      ])
        expect(v2[key]).toEqual([]);
      const seed = id(),
        source = canonical({
          templateVersion: 1,
          id: "seed-rule",
          title: "Seed",
          actions: [{ name: "Log", typeId: "log", config: {} }],
          event: { name: "Chat", trigger: "chat" },
        });
      await db.query(
        "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug) VALUES($1,$2,'template','seed-rule')",
        [seed, owner],
      );
      await db.query(
        "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256) VALUES($1,1,'Seed',$2,$3)",
        [seed, source, digest(source)],
      );
      const before = await snapshot(db);
      await migrate(20261108000002);
      const repaired = await snapshot(db);
      unchanged(before, repaired);
      expect(repaired.cloud_library_digest_repairs).toEqual([]);
      await migrate();
      expect(await pgReady(db)).toBe(true);
      await expect(migrate(20261102000024)).rejects.toThrow("Downgrade");
      const app = await create(db, origin, secret);
      const signed = await send(app, "/api/auth/sign-in/email", {
        email: login.email,
        password: login.password,
      });
      expect(signed.status).toBe(200);
      const cookie = signed.headers.getSetCookie()[0].split(";")[0];

      const ws = "/api/v2/sync/collections/preferences/desktop",
        value = { schemaVersion: 1, theme: "dark" };
      expect((await send(app, ws, value, cookie, "PUT")).status).toBe(201);
      const path = "/api/v2/library/documents";
      const document = {
        templateVersion: 1,
        id: "fixture-rule",
        title: "Fixture",
        actions: [{ name: "Log", typeId: "log", config: {} }],
        event: { name: "Chat", trigger: "chat" },
      };
      const draft = await send(
        app,
        path,
        { kind: "template", document },
        cookie,
      );
      expect(draft.status).toBe(201);
      const doc = ((await draft.json()) as any).id;
      const publisher = id(),
        key = "quarantine/" + publisher + "/" + id(),
        bytes = Buffer.from("object"),
        sha = digest(bytes);
      const volume = new Volume(objects);
      try {
        await volume.put(key, bytes.length, sha, bytes);
      } finally {
        volume.close();
      }
      await db.query(
        "INSERT INTO cloud_publishers(id,namespace,status) VALUES($1,'fixture','approved')",
        [publisher],
      );
      await db.query(
        "INSERT INTO cloud_upload_sessions(id,publisher_id,requested_by,idempotency_key,expected_size,expected_sha256,object_key,status,expires_at,version_id) VALUES($1,$2,'owner',$3,6,$4,$5,'quarantined',now()+interval '1 hour',$4)",
        [id(), publisher, id(), sha, key],
      );
      const archived = await snapshot(db);
      const result = await drill(url.href, objects, dir);
      recovered = result.name;
      expect(verify(result.root).databaseKind).toBe("postgresql");
      expect(result.objects).toBe(1);
      expect(readFileSync(join(result.volume, filename(key)))).toEqual(bytes);
      url.pathname = "/" + recovered;
      const copy = connect(url.href);
      try {
        expect(isDeepStrictEqual(archived, await snapshot(copy))).toBe(true);
        const restarted = await create(copy, origin, secret);
        expect((await restarted.request(origin + "/health/ready")).status).toBe(
          200,
        );
        const auth = await send(restarted, "/api/auth/sign-in/email", {
          email: login.email,
          password: login.password,
        });
        expect(auth.status).toBe(200);
        const headers = {
          cookie: auth.headers.getSetCookie()[0].split(";")[0],
        };
        expect(
          (
            (await (
              await restarted.request(origin + "/api/v1/sync/export", {
                headers,
              })
            ).json()) as any
          ).records,
        ).toHaveLength(2);
        expect(
          (await restarted.request(origin + path + "/" + seed, { headers }))
            .status,
        ).toBe(200);
        expect(
          await (await restarted.request(origin + ws, { headers })).json(),
        ).toMatchObject({ value });
        expect(
          await (
            await restarted.request(origin + path + "/" + doc, { headers })
          ).json(),
        ).toMatchObject({ document });
      } finally {
        await copy.end();
      }
    } finally {
      await db.end();
      if (recovered) await admin.query("DROP DATABASE " + recovered);
      if (created) await admin.query("DROP DATABASE " + name);
      await admin.end();
      rmSync(dir, { recursive: true });
    }
  }, 30000);
}

test("fixture_urls_reject_overrides_and_nonlocal_or_ambiguous_targets", () => {
  for (const url of [
    "postgres://127.0.0.1/cloud_test_v2?host=external.example.test",
    "postgres://127.0.0.1/cloud_test_v2?hostaddr=192.0.2.10",
    "postgres://127.0.0.1/cloud_test_v2?dbname=production",
    "postgres://127.0.0.1/cloud_test_v2?port=5433",
    "postgres://127.0.0.1/cloud_test_v2?options=-csearch_path%3Dpublic",
    "postgres://127.0.0.1/cloud_test_v2?options%5Bsearch_path%5D=public",
    "postgres://127.0.0.1/cloud_test_v2?sslmode=disable&sslmode=require",
    "postgres://127.0.0.1/cloud_test_v2?unknown=setting",
    "postgres://127.0.0.1/cloud_test%2Fproduction",
    "postgres://127.0.0.1/cloud_test%00v2",
    "postgres://127.0.0.1/production",
    "postgres://192.0.2.10/cloud_test_v2",
    "postgres://[2001:db8::1]/cloud_test_v2",
    "postgres://localhost/cloud_test_v2",
    "postgres://127.1/cloud_test_v2",
    "https://127.0.0.1/cloud_test_v2",
  ])
    expect(() => fixtureUrl(url)).toThrow();
  for (const pad of ["a".repeat(59), "é".repeat(30)])
    expect(() => fixtureUrl("postgres://127.0.0.1/test_" + pad)).toThrow();
});

test("fixture_urls_accept_literal_loopback_test_databases_without_connecting", () => {
  for (const url of [
    "postgres://127.0.0.1:50401/cloud_test_v2",
    "postgresql://fixture:synthetic%40password@127.0.0.1/test_v2?sslmode=disable",
    "postgres://[::1]:50401/cloud_test_v2?application_name=recovery-drill",
    "postgres://127.0.0.1/test_%31",
  ])
    expect(() => fixtureUrl(url)).not.toThrow();
  expect(() =>
    fixtureUrl("postgres://127.0.0.1/test_" + "a".repeat(58)),
  ).not.toThrow();
});
