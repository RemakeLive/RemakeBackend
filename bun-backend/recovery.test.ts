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
  test("PostgreSQL custom archive reopens isolated app with workspace, draft and immutable object", async () => {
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
      const app = await create(db, origin, secret);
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
      const signup = await send(app, "/api/auth/sign-up/email", login);
      expect(signup.status).toBe(200);
      const cookie = signup.headers.getSetCookie()[0].split(";")[0];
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
      const result = await drill(url.href, objects, dir);
      recovered = result.name;
      expect(verify(result.root).databaseKind).toBe("postgresql");
      expect(result.objects).toBe(1);
      expect(readFileSync(join(result.volume, filename(key)))).toEqual(bytes);
      url.pathname = "/" + recovered;
      const copy = connect(url.href);
      try {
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
