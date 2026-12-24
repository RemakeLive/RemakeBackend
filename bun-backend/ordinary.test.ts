import { test, beforeAll, afterAll, expect } from "bun:test";
import { connect, expireAccepted } from "./postgres";
import { create } from "./app";
import { client, PublicCatalog } from "./client";
import { selectionClient } from "./selections";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collections } from "./portable";
if (process.env.BUN_PG_FIXTURE) {
  const url = new URL(process.env.BUN_PG_FIXTURE),
    admin = connect(url.href),
    name = "bun_test_" + crypto.randomUUID().replaceAll("-", "");
  url.pathname = "/" + name;
  const db = connect(url.href),
    root = mkdtempSync(join(tmpdir(), "ordinary-"));
  const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 503 }),
    }),
    origin = server.url.origin;
  let created = false;
  beforeAll(async () => {
    await admin.query("CREATE DATABASE " + name);
    created = true;
    const app = await create(db, origin, crypto.randomUUID());
    server.reload({ fetch: (req) => app.fetch(req) });
  });
  afterAll(async () => {
    await server.stop(true);
    rmSync(root, { recursive: true });
    await db.end();
    try {
      if (created) await admin.query("DROP DATABASE " + name);
    } finally {
      await admin.end();
    }
  });
  async function request(
    path: string,
    cookie = "",
    method = "GET",
    data?: unknown,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin,
        cookie,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(data),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  }
  async function signup(
    email = crypto.randomUUID() + "@example.test",
    password: string = crypto.randomUUID(),
  ) {
    const r = await request("/api/auth/sign-up/email", "", "POST", {
      email,
      name: "owner",
      password,
    });
    if (r.status !== 200) throw Error("signup");
    return {
      cookie: r.headers.getSetCookie()[0].split(";")[0],
      id: r.body.user.id as string,
    };
  }
  test("v1_snapshot_pagination_uses_byte_order_for_punctuation_and_rebuild", async () => {
    const a = await signup(),
      b = await signup(),
      ns = "ordering" + crypto.randomUUID().replaceAll("-", "") + ".";
    const ids = [
      ...Array.from({ length: 98 }, (_, i) => "a" + String(i).padStart(3, "0")),
      "m-0",
      "m.0",
      "m0",
      "m_0",
      "z0",
      "z1",
      "z2",
      "z3",
    ]
      .map((s) => ns + s)
      .sort();
    expect(ids).toHaveLength(106);
    expect(ids[99]).toBe(ns + "m.0");
    expect(ids[100]).toBe(ns + "m0");
    await db.query(
      "INSERT INTO cloud_sync_cursors(user_id,cursor) VALUES($1,106)",
      [a.id],
    );
    await db.query(
      "INSERT INTO cloud_sync_records(user_id,collection,key,revision,value,deleted) SELECT $1,'plugin-selections',key,revision,jsonb_build_object('schemaVersion',1,'pluginId',key,'version','1.0.0','enabled',true),false FROM unnest($2::text[]) WITH ORDINALITY AS fixture(key,revision)",
      [a.id, ids],
    );
    const path = "/api/v1/sync/collections/plugin-selections",
      first = await request(path, a.cookie);
    expect(first.status).toBe(200);
    expect(first.body.records).toHaveLength(100);
    expect(first.body.nextAfter).toBe(ids[99]);
    const second = await request(
      path + "?after=" + first.body.nextAfter,
      a.cookie,
    );
    expect(second.status).toBe(200);
    expect(second.body.nextAfter).toBeNull();
    expect(
      [...first.body.records, ...second.body.records].map((r) => r.key),
    ).toEqual(ids);
    expect((await request(path, b.cookie)).body.records).toEqual([]);
    const sdk = await selectionClient(origin, a.cookie);
    sdk.stage("local.pending", null);
    expect(await sdk.rebuild()).toBe(106);
    const entries = sdk.read().entries;
    expect(entries.get("local.pending")?.pending).toBeDefined();
    expect(ids.every((k) => entries.get(k)?.remote)).toBe(true);
  });
  test("variables_collection_validates_and_uses_the_regular_sync_write_path", async () => {
    const a = await signup(),
      b = await signup(),
      base = "/api/v2/sync/collections/variables";
    const put = (
      key: string,
      body: unknown,
      revision?: number,
      cookie = a.cookie,
    ) =>
      request(
        base + "/" + key,
        cookie,
        "PUT",
        body,
        revision
          ? { "if-match": '"' + revision + '"' }
          : { "if-none-match": "*" },
      );
    const v = (name: string, type: string, value: unknown) => ({
      schemaVersion: 1,
      name,
      type,
      value,
    });
    const caps = (await request("/api/v2/capabilities")).body;
    expect(caps.sync.collections).toEqual(collections);
    expect(caps.sync.optionalCollections).toEqual(["variables"]);
    expect(caps.variables.maxTextBytes).toBe(4096);
    expect(
      (await new PublicCatalog(origin).workspaceCapabilities()).variables,
    ).toBe(true);
    let revision = 0;
    for (const body of [
      v("greeting", "text", "hola"),
      v("commandPort", "number", 46665),
      v("enabled", "boolean", true),
      v("vips", "list", ["ana", "luis"]),
    ]) {
      const result = await put(body.name, body);
      expect(result.status).toBe(201);
      expect(result.headers.get("etag")).toBe('"' + ++revision + '"');
      expect(result.body.collection).toBe("variables");
      expect(result.body.value.value).toEqual(body.value);
    }
    expect((await put("greeting", v("greeting", "text", "x"))).status).toBe(
      409,
    );
    for (const body of [
      v("apiKey", "secret", "example"),
      v("pwd", "password", "example"),
      v("typed", "number", "1"),
      v("flag", "boolean", "true"),
      v("text", "text", 7),
      v("nulls", "text", null),
      v("listy", "list", "a,b"),
      v("mixed", "list", ["a", 1]),
      v("other", "text", "x"),
      v("big", "text", "a".repeat(4097)),
      v("many", "list", Array(101).fill("a")),
      v("long", "list", ["a".repeat(257)]),
      { ...v("extra", "text", "x"), secret: true },
      { ...v("version", "text", "x"), schemaVersion: 2 },
      v("missing", "text", undefined),
      v("bearer", "text", "Bearer abcdef"),
    ]) {
      expect(
        (await put(body.name === "other" ? "mismatch" : body.name, body))
          .status,
      ).toBe(400);
    }
    for (const key of [
      "9lives",
      "has%20space",
      "semi;colon",
      "dot..ok%2Fslash",
      "%C3%A9",
    ])
      expect((await put(key, v("x", "text", "x"))).status).toBe(400);
    for (const size of [65, 64]) {
      const name = "k".repeat(size);
      expect((await put(name, v(name, "text", "x"))).status).toBe(
        size === 64 ? 201 : 400,
      );
    }
    expect((await put("ok", v("ok", "text", "a".repeat(4096)))).status).toBe(
      201,
    );
    expect(
      (await put("anon", v("anon", "text", "x"), undefined, "")).status,
    ).toBe(401);
    const change = v("greeting", "text", "adios"),
      updated = await put("greeting", change, 1);
    expect(updated.status).toBe(200);
    expect(updated.body.revision).toBe(7);
    expect(
      (await put("greeting", v("greeting", "text", "again"), 1)).status,
    ).toBe(409);
    const same = await put("greeting", change, 7);
    expect([same.status, same.body.revision]).toEqual([200, 7]);
    const deleted = await request(
      base + "/enabled",
      a.cookie,
      "DELETE",
      undefined,
      { "if-match": '"3"' },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    const keys = (await request(base, a.cookie)).body.records.map(
      (r: any) => r.key,
    );
    expect(keys).toEqual(
      expect.arrayContaining(["commandPort", "vips", "enabled"]),
    );
    expect(keys).toEqual([...new Set(keys)].sort());
    expect((await request(base + "/commandPort", a.cookie)).status).toBe(200);
    const sdk = await client(root, origin, a.cookie);
    expect(
      (await sdk.feed(0)).changes.every((r) => r.collection === "variables"),
    ).toBe(true);
    expect(
      (await sdk.snapshot()).records.filter(
        (r) => r.collection === "variables",
      ),
    ).toHaveLength(6);
    expect((await request(base, b.cookie)).body.records).toEqual([]);
    expect((await request(base + "/commandPort", b.cookie)).status).toBe(404);
    expect(
      (await request("/api/v2/sync/collections/secrets", a.cookie)).status,
    ).toBe(400);
    const other = await client(root, origin, b.cookie),
      sent = v("sdk_value", "number", 1.5);
    const row = await other.write("variables", "sdk_value", sent, null);
    expect(row.collection).toBe("variables");
    expect<unknown>(row.value).toEqual(sent);
    expect(
      (await other.snapshot()).records.some(
        (r) => r.collection === "variables",
      ),
    ).toBe(true);
    const epoch = await sdk.epoch();
    await sdk.barrier();
    await expect(
      sdk.write("variables", "fenced", v("fenced", "text", "x"), null, epoch),
    ).rejects.toThrow("HTTP 412");
    expect((await request(base + "/fenced", a.cookie)).status).toBe(404);
  });
  test("capabilities_announce_assets_overlays_variables_and_fork_additively", async () => {
    const r = await request("/api/v2/capabilities"),
      caps = r.body;
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(caps.sync.collections).toEqual(collections);
    expect(caps.media.assetsPath).toBe("/api/v3/assets");
    expect(caps.sync.optionalCollections).toEqual(["variables"]);
    expect(caps.variables).toMatchObject({
      collection: "variables",
      types: ["text", "number", "boolean", "list"],
      secretsSync: false,
      available: true,
    });
    expect(caps.library.fork.path).toBe("/api/v2/catalog/documents/{id}/fork");
    expect(caps.media.operations).toEqual([
      "upload",
      "list",
      "read",
      "rename",
      "delete",
    ]);
    expect(caps.media.pageLimit).toBe(50);
    expect(caps.overlays).toBeUndefined();
    expect(caps.packages).toBeUndefined();
  });
  test("errors_use_the_envelope_and_capabilities_stay_additive", async () => {
    const r = await request("/api/v2/capabilities");
    expect(r.status).toBe(200);
    expect(r.body.apiVersion).toBe(2);
    expect(r.body.presentationCatalog.apiVersion).toBe(3);
    expect(r.body.integrations.providers).toBe(0);
    expect(r.headers.has("x-request-id")).toBe(false);
    const absent = await request("/api/v3/catalog/items/plugin/absent.plugin");
    expect(absent.status).toBe(404);
    expect(absent.body).toMatchObject({
      code: "notFound",
      retryable: false,
      requestId: absent.headers.get("x-request-id"),
    });
    const denied = await request("/api/v3/library/items");
    expect(denied.status).toBe(401);
    expect(denied.body.code).toBe("unauthorized");
    expect(denied.body.requestId.length).toBeGreaterThan(0);
  });
  test("socket_refuses_untrusted_origins_and_integrations_publish_no_provider", async () => {
    const owner = await signup();
    const denied = await fetch(origin + "/api/v3/remote/socket", {
      headers: { origin: "https://other.example" },
    });
    expect(denied.status).toBe(403);
    const p = await request("/api/v3/integrations/providers");
    expect(p.status).toBe(200);
    expect(p.body.providers).toEqual([]);
    const obs = await request(
      "/api/v3/integrations/obs/connect",
      owner.cookie,
      "POST",
      {},
    );
    expect(obs.status).toBe(501);
    expect(obs.body.code).toBe("unsupported");
  });
  test("workspace_two_sessions_conflicts_pagination_and_v1_isolation", async () => {
    const email = crypto.randomUUID() + "@example.test",
      password = crypto.randomUUID();
    const owner = await signup(email, password);
    const login = await request("/api/auth/sign-in/email", "", "POST", {
      email,
      password,
    });
    expect(login.status).toBe(200);
    const a = await client(root, origin, owner.cookie),
      b = await client(
        root,
        origin,
        login.headers.getSetCookie()[0].split(";")[0],
      ),
      other = await client(root, origin, (await signup()).cookie);
    const caps = (await request("/api/v2/capabilities")).body;
    expect(caps).toMatchObject({
      instanceMode: "single",
      userConfigurableRegistries: false,
    });
    const dark = { schemaVersion: 1, theme: "dark" },
      light = { ...dark, theme: "light" },
      c = "preferences",
      k = "desktop";
    expect((await a.write(c, k, dark, null)).revision).toBe(1);
    expect((await b.snapshot()).records).toHaveLength(1);
    expect((await b.write(c, k, light, 1)).revision).toBe(2);
    await expect(a.write(c, k, dark, 1)).rejects.toThrow("HTTP 409");
    expect((await b.write(c, k, light, 2)).revision).toBe(2);
    expect((await other.snapshot()).records).toHaveLength(0);
    expect(await other.read(c, k)).toBeNull();
    const template = {
      templateVersion: 1,
      id: "gift-rule",
      title: "Gift rule",
      actions: [
        {
          name: "Log",
          typeId: "core.log",
          enabled: false,
          config: { message: "Hello" },
        },
      ],
      event: {
        name: "Chat",
        enabled: false,
        trigger: "tiktok.chat",
        filters: [],
        cooldownMs: 0,
        cooldownScope: "global",
        runMode: "all",
      },
    };
    await a.write("rule-templates", "gift-rule", template, null);
    await a.write(
      "profiles",
      "gift-pack",
      {
        profileVersion: 1,
        id: "gift-pack",
        name: "Gift pack",
        templates: [{ template }],
      },
      null,
    );
    await a.write(
      "plugin-selections",
      "acme.plugin",
      {
        schemaVersion: 1,
        pluginId: "acme.plugin",
        version: "1.2.3",
        enabled: true,
      },
      null,
    );
    for (let i = 0; i < 51; i++) {
      const pluginId = "acme.plugin" + i;
      await a.write(
        "plugin-settings",
        pluginId,
        { schemaVersion: 1, pluginId, settings: { volume: 50 } },
        null,
      );
    }
    const first = await a.feed(0),
      second = await b.feed(first.cursor);
    expect(first.changes).toHaveLength(50);
    expect(first.has_more).toBe(true);
    expect(second.has_more).toBe(false);
    expect(second.changes).toHaveLength(6);
    expect((await a.snapshot()).records).toHaveLength(55);
    expect(
      (await (await selectionClient(origin, owner.cookie)).snapshot()).records,
    ).toHaveLength(0);
    const tomb = await a.write(c, k, null, 2);
    expect(tomb.deleted).toBe(true);
    expect((await b.read(c, k))?.deleted).toBe(true);
    const path = "/api/v2/sync/collections/preferences/desktop",
      tag = { "if-match": '"2"' };
    expect(
      (await request(path, owner.cookie, "PUT", { schemaVersion: 1 })).status,
    ).toBe(428);
    expect(
      (
        await request(
          path,
          owner.cookie,
          "PUT",
          { schemaVersion: 1, registryUrl: "https://other.test" },
          tag,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          path,
          owner.cookie,
          "PUT",
          { schemaVersion: 1 },
          { ...tag, origin: "https://other.test" },
        )
      ).status,
    ).toBe(403);
    await db.query(
      "DELETE FROM cloud_workspace_changes WHERE user_id=$1 AND cursor<=50",
      [owner.id],
    );
    await expect(b.feed(0)).rejects.toThrow("HTTP 410");
    expect((await b.snapshot()).records).toHaveLength(55);
    expect((await b.feed(tomb.revision)).changes).toHaveLength(0);
    const race = await Promise.allSettled([
      a.write(c, k, dark, tomb.revision),
      b.write(c, k, light, tomb.revision),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      race.some((r) => r.status === "rejected" && r.reason.status === 409),
    ).toBe(true);
    expect((await a.read(c, k))?.revision).toBe(tomb.revision + 1);
  });
  test("expiry_sweep_expires_accepted_receipts_and_keeps_running_ones_in_flight", async () => {
    const owner = (await signup()).id,
      uuid = () => crypto.randomUUID(),
      host = uuid(),
      controller = uuid(),
      grant = uuid(),
      session = uuid();
    await db.query(
      "INSERT INTO cloud_remote_hosts(id,owner_user_id,name,protocol_version) VALUES($1,$2,'Sweep PC',1)",
      [host, owner],
    );
    await db.query(
      "INSERT INTO cloud_remote_devices(id,owner_user_id,label,kind,host_id,public_key) VALUES($1,$2,'host','host',$3,$4)",
      [uuid(), owner, host, crypto.getRandomValues(new Uint8Array(32))],
    );
    await db.query(
      "INSERT INTO cloud_remote_devices(id,owner_user_id,label,kind,public_key) VALUES($1,$2,'phone','controller',$3)",
      [controller, owner, crypto.getRandomValues(new Uint8Array(32))],
    );
    await db.query(
      "INSERT INTO cloud_remote_grants(id,host_id,device_id,requester_user_id,role,policy,status,revision,confirmed_revision) VALUES($1,$2,$3,$4,'observer','{}','active',1,1)",
      [grant, host, controller, owner],
    );
    await db.query(
      "INSERT INTO cloud_remote_sessions(id,host_id,grant_id,device_id,grant_revision) VALUES($1,$2,$3,$4,1)",
      [session, host, grant, controller],
    );
    for (const status of ["accepted", "running"])
      await db.query(
        "INSERT INTO cloud_remote_commands(host_id,command_id,session_id,operation,args_sha256,status,expires_at) VALUES($1,$2,$3,'live.status',$4,$5,now()-interval '1 second')",
        [host, "sweep-" + status, session, "c".repeat(64), status],
      );
    expect(await expireAccepted(db)).toEqual([
      { session_id: session, command_id: "sweep-accepted" },
    ]);
    const state = async (s: string) =>
      (
        await db.query(
          "SELECT status FROM cloud_remote_commands WHERE host_id=$1 AND command_id=$2",
          [host, "sweep-" + s],
        )
      ).rows[0].status;
    expect(await state("accepted")).toBe("expired");
    expect(await state("running")).toBe("running");
  });
}
