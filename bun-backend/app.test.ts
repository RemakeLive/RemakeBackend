import { test, expect, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { create } from "./app";
import {
  assign,
  planFor,
  limits,
  planSchema,
  view,
  read,
  readAll,
  notify,
  notifications,
  reviewers,
} from "./store";
const dir = mkdtempSync("./test-");
mkdirSync(dir + "/assets");
writeFileSync(dir + "/index.html", "admin");
writeFileSync(dir + "/assets/app.js", "script");
const secret = randomBytes(32).toString("hex");
const origin = "http://127.0.0.1:3097";
const db = new Database(dir + "/db", { create: true });
const app = await create(db, origin, secret, dir);
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true });
});
const request = async (
  path: string,
  method = "GET",
  cookie = "",
  body?: unknown,
) =>
  app.request(origin + path, {
    method,
    headers: { cookie, origin, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
test("baseline_headers_are_always_present", async () => {
  const r = await request("/");
  expect(r.status).toBe(200);
  const h = r.headers;
  expect(h.get("x-content-type-options")).toBe("nosniff");
  expect(h.get("x-frame-options")).toBe("DENY");
  expect(h.get("referrer-policy")).toBe("no-referrer");
  expect(h.has("permissions-policy")).toBeTrue();
  expect(h.has("strict-transport-security")).toBeFalse();
});
test("hsts_is_emitted_only_for_https_origins", async () => {
  const tls = await create(db, "https://cloud.example.test", secret);
  const r = await tls.request("/");
  expect(r.status).toBe(200);
  expect(r.headers.get("strict-transport-security")).toBe(
    "max-age=63072000; includeSubDomains",
  );
});
test("auth_providers_hides_google_when_unconfigured", async () => {
  const r = await request("/api/v1/auth/providers");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ google: false });
});
test("serves_ui_without_capturing_unknown_api_routes", async () => {
  for (const [path, code] of [
    ["/app/portal", 200],
    ["/assets/app.js", 200],
    ["/api/v1/missing", 404],
    ["/assets/missing.js", 404],
  ] as const)
    expect((await request(path)).status).toBe(code);
});
test("csp_hashes_match_admin_bootstrap", async () => {
  const html = readFileSync("../web/admin/index.html", "utf8");
  const csp = (await request("/app")).headers.get("content-security-policy")!;
  for (const tag of ["script", "style"]) {
    const body = html.split("<" + tag + ">")[1].split("</" + tag + ">")[0];
    expect(csp).toContain(
      "sha256-" + createHash("sha256").update(body).digest("base64"),
    );
  }
});
test("request_ids_are_generated_and_unique", async () => {
  const ids = await Promise.all(
    [1, 2].map(async () =>
      (await request("/api/v3/integrations/providers")).headers.get(
        "x-request-id",
      ),
    ),
  );
  expect(ids[0]).toBeTruthy();
  expect(ids[0]).not.toBe(ids[1]);
});
test("absent_plan_is_free_with_historical_limits", () => {
  expect(planFor(db, "missing")).toBe("free");
  const m = 1024 * 1024;
  expect(limits("free")).toEqual({
    maxRecords: 1000,
    maxBytes: 8 * m,
    maxChanges: 10000,
    maxChangeBytes: 16 * m,
    maxAssets: 200,
    maxAssetsBytes: 32 * m,
    maxOverlays: 50,
    maxRevisionsPerOverlay: 100,
    maxOverlayBytes: 16 * m,
    maxBackups: 3,
    maxBackupBytes: 16 * m,
  });
});
test("plans_parse_and_are_monotonically_more_permissive", () => {
  for (const p of ["free", "pro", "max"] as const)
    expect(planSchema.parse(p)).toBe(p);
  for (const p of ["team", "enterprise"])
    expect(planSchema.safeParse(p).success).toBeFalse();
  for (const k of ["maxRecords", "maxBytes"] as const) {
    expect(limits("free")[k]).toBeLessThan(limits("pro")[k]);
    expect(limits("pro")[k]).toBeLessThan(limits("max")[k]);
  }
});
test("sqlite_plans_usage_and_admin_assignment", () => {
  db.run("INSERT INTO cloud_account_roles VALUES('admin','admin')");
  db.run(
    `INSERT INTO cloud_workspace_records VALUES('user','preferences','desktop',1,'{"schemaVersion":1}',0)`,
  );
  db.run(
    "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,content,created_at) VALUES('00000000-0000-0000-0000-000000000001','user',?,'image/png',1,1,3,x'010203',?)",
    ["a".repeat(64), new Date().toISOString()],
  );
  expect(() => assign(db, "user", "user", "pro")).toThrow("forbidden");
  assign(db, "admin", "user", "pro");
  expect(planFor(db, "user")).toBe("pro");
  const u = view(db, "user").usage;
  expect(u.records).toBe(1);
  expect(u.recordBytes).toBeGreaterThan(0);
  expect([u.assets, u.assetBytes]).toEqual([1, 3]);
});
test("create_list_read_and_reviewer_fanout", () => {
  const d = new Database();
  d.exec(readFileSync("schema.sql", "utf8"));
  d.run(
    "INSERT INTO cloud_account_roles VALUES ('rev-a','moderator'),('rev-b','admin'),('author','moderator')",
  );
  const args: [string, string, string, string] = [
    "overlay.submitted",
    "Review requested",
    "body",
    crypto.randomUUID(),
  ];
  const id = notify(d, "author", ...args);
  expect(reviewers(d, "author", ...args)).toBe(2);
  for (const u of ["author", "rev-a"])
    expect(notifications(d, u, "limit=10").items).toHaveLength(1);
  read(d, "author", id);
  expect(notifications(d, "author", "limit=10").items[0].isRead).toBeTrue();
  expect(readAll(d, "rev-a").updated).toBe(1);
  expect(() => read(d, "author", crypto.randomUUID())).toThrow("notFound");
  d.close();
});
test("sqlite_auth_and_repositories_share_one_file_database", async () => {
  const r = await request("/api/auth/sign-up/email", "POST", "", {
    email: "sqlite-user@example.test",
    name: "sqlite-user",
    password: secret,
  });
  expect(r.status).toBe(200);
  const { user } = (await r.json()) as { user: { id: string; email: string } };
  const other = new Database(dir + "/db", { readonly: true });
  const row = other
    .query<{ email: string; id: string }, [string]>(
      "SELECT email,id FROM user WHERE id=?",
    )
    .get(user.id)!;
  expect(row.id).toBe(user.id);
  expect(row.email.endsWith("@example.test")).toBeTrue();
  other.close();
  const cookie = r.headers.get("set-cookie")!.split(";")[0];
  const me = "/api/v1/me";
  expect((await request(me, "GET", cookie)).status).toBe(200);
  const n = me + "/notifications";
  const id = notify(db, user.id, "message", "hello", "", null);
  notify(db, user.id, "message", "world", "", null);
  expect(
    (
      (await (await request(n + "?limit=-1", "GET", cookie)).json()) as {
        unread: number;
      }
    ).unread,
  ).toBe(1);
  expect((await request(n + "/" + id + "/read", "POST", cookie)).status).toBe(
    204,
  );
  expect(await (await request(n + "/read-all", "POST", cookie)).json()).toEqual(
    { updated: 1 },
  );
  expect((await request("/api/auth/sign-out", "POST", cookie)).status).toBe(
    200,
  );
  expect((await request(me, "GET", cookie)).status).toBe(401);
});
test("catalog_lists_published_documents_with_cursors_bound_to_their_query", async () => {
  const r = await request("/api/auth/sign-up/email", "POST", "", {
    email: "catalog@example.test",
    name: "catalog",
    password: secret,
  });
  const { user } = (await r.json()) as { user: { id: string } };
  const cookie = r.headers.get("set-cookie")!.split(";")[0];
  const token = "catalog-fixture";
  function insert(kind: string, title: string, published = true) {
    const id = crypto.randomUUID();
    db.run(
      "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,published_revision,created_at) VALUES(?,?,?,?,?,?)",
      [id, user.id, kind, id, published ? 1 : null, new Date().toISOString()],
    );
    db.run(
      "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,1,?,?,?,?,?)",
      [
        id,
        token + " " + title,
        JSON.stringify({ description: "About " + token + " " + title }),
        "b".repeat(64),
        published ? "published" : "draft",
        new Date().toISOString(),
      ],
    );
    return id;
  }
  const alpha = insert("template", "alpha rule"),
    beta = insert("template", "beta rule"),
    profile = insert("profile", "gamma profile");
  insert("template", "draft rule", false);
  const base = "/api/v3/catalog/items",
    search = base + "?kind=template&q=" + token + "&limit=1";
  type Page = {
    items: { identity: { id: string }; presentation: { summary: string } }[];
    nextCursor: string | null;
  };
  const get = async (path: string, c = "") => {
    const r = await request(path, "GET", c);
    expect(r.status).toBe(200);
    return (await r.json()) as Page;
  };
  const first = await get(search);
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await get(search + "&cursor=" + first.nextCursor);
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  expect(
    [first.items[0].identity.id, second.items[0].identity.id].sort(),
  ).toEqual([alpha, beta].sort());
  const bad = await request(
    base + "?kind=template&q=beta&limit=1&cursor=" + first.nextCursor,
  );
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { code: string }).code).toBe("invalidRequest");
  const profiles = await get(base + "?kind=profile&q=" + token);
  expect(profiles.items).toHaveLength(1);
  expect(profiles.items[0].identity.id).toBe(profile);
  expect(profiles.items[0].presentation.summary).toBe(
    "About " + token + " gamma profile",
  );
  expect((await request(base + "?bogus=1")).status).toBe(400);
  expect(
    (await get("/api/v3/library/items?limit=50", cookie)).items,
  ).toHaveLength(4);
  expect(
    (await request("/api/v3/library/items/" + profile, "GET", cookie)).status,
  ).toBe(200);
  expect((await request(base + "/template/" + alpha)).status).toBe(200);
  const batch = await request(base + "/resolve", "POST", "", {
    items: [
      { kind: "template", id: alpha },
      { kind: "plugin", id: "missing" },
    ],
  });
  expect(((await batch.json()) as { missing: unknown[] }).missing).toHaveLength(
    1,
  );
});
import { Backups } from "./backup";
test("sqlite_stored_backup_metadata_round_trips", () => {
  const repo = new Backups(db, "owner");
  const id = crypto.randomUUID();
  const m = { schemaVersion: 1 };
  expect(
    repo.insert(id, "backup", JSON.stringify(m), 20, [1, 2, 3, 4]).id,
  ).toBe(id);
  expect(repo.get(id)).toEqual(m);
  expect(view(db, "owner").usage.backups).toBe(1);
  expect(repo.list()).toHaveLength(1);
  repo.delete(id);
  expect(() => repo.get(id)).toThrow("notFound");
});
test("username_set_sign_in_and_availability", async () => {
  const password = "test password with enough characters";
  const auth = async (path: string, data: unknown, cookie = "") =>
    request("/api/auth/" + path, "POST", cookie, data);
  const cookie = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];
  const signup = async () =>
    cookie(
      await auth("sign-up/email", {
        email: crypto.randomUUID() + "@example.test",
        name: "Test",
        password,
      }),
    );
  const mixed = "Tester." + crypto.randomUUID().slice(0, 8),
    normalized = mixed.toLowerCase();
  const set = await auth("username/set", { username: mixed }, await signup());
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({ username: normalized });
  expect((await auth("username/set", { username: "other.name" })).status).toBe(
    401,
  );
  for (const [username, available] of [
    [normalized, false],
    ["free.name", true],
  ] as const) {
    const r = await auth("is-username-available", { username });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ available });
  }
  expect((await auth("is-username-available", { username: "x" })).status).toBe(
    400,
  );
  expect(
    (
      await auth(
        "username/set",
        { username: mixed.toUpperCase() },
        await signup(),
      )
    ).status,
  ).toBe(400);
  const login = await auth("sign-in/username", { username: mixed, password });
  expect(login.status).toBe(200);
  expect((await request("/api/v1/me", "GET", cookie(login))).status).toBe(200);
});
async function assetFixture() {
  const local = new Database();
  const service = await create(local, origin, secret);
  const send = (
    path: string,
    method: string,
    cookie: string,
    body?: BodyInit,
  ) =>
    service.request(origin + path, {
      method,
      headers: { origin, cookie, "content-type": "application/json" },
      body,
    });
  async function signup(count: number) {
    const response = await send(
      "/api/auth/sign-up/email",
      "POST",
      "",
      JSON.stringify({
        name: "Test",
        email: crypto.randomUUID() + "@example.test",
        password: secret,
      }),
    );
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const { user } = (await response.json()) as { user: { id: string } };
    for (let i = 0; i < count; i++)
      local.run(
        "INSERT INTO cloud_assets VALUES(?,?,?,'image/png',1,1,1,X'00',NULL,?)",
        [
          crypto.randomUUID(),
          user.id,
          createHash("sha256").update(String(i)).digest("hex"),
          new Date().toISOString(),
        ],
      );
    return { cookie, id: user.id };
  }
  const upload = (cookie: string, size: number) => {
    const b = Buffer.from(
      "89504e470d0a1a0a0000000d494844520000004000000020080600000000000000",
      "hex",
    );
    b.writeUInt32BE(size, 16);
    b.writeUInt32BE(size, 20);
    return send("/api/v3/assets", "POST", cookie, b);
  };
  return { local, send, signup, upload };
}
test("concurrent_uploads_cannot_pass_the_asset_quota_together", async () => {
  const f = await assetFixture();
  const { cookie, id } = await f.signup(198);
  const results = await Promise.all(
    [30, 31, 32, 33, 34, 35].map((n) => f.upload(cookie, n)),
  );
  expect(results.filter((r) => r.status === 201)).toHaveLength(2);
  expect(
    results.every((r) => r.ok || [503, 507].includes(r.status)),
  ).toBeTrue();
  expect(view(f.local, id).usage.assets).toBe(200);
  f.local.close();
});
test("asset_quota_is_freed_by_delete_and_writes_are_rate_limited", async () => {
  const f = await assetFixture();
  const { cookie } = await f.signup(200);
  const full = await f.upload(cookie, 20);
  expect(full.status).toBe(507);
  expect(await full.json()).toMatchObject({ code: "quotaExceeded" });
  const base = "/api/v3/assets";
  const list = async (q: string) =>
    (await (await f.send(base + q, "GET", cookie)).json()) as {
      items: { id: string }[];
      nextCursor: string | null;
    };
  const victim = (await list("?limit=1")).items[0].id;
  expect((await f.send(base + "/" + victim, "DELETE", cookie)).status).toBe(
    200,
  );
  expect((await f.upload(cookie, 20)).status).toBe(201);
  const seen = new Set<string>();
  let q = "";
  do {
    const page = await list(q);
    for (const row of page.items) {
      expect(seen.has(row.id)).toBeFalse();
      seen.add(row.id);
    }
    q = page.nextCursor ? "?cursor=" + page.nextCursor : "";
  } while (q);
  expect(seen.size).toBe(200);
  const limited = await f.signup(0);
  const path = base + "/" + crypto.randomUUID();
  for (let i = 0; i < 60; i++)
    expect((await f.send(path, "DELETE", limited.cookie)).status).toBe(404);
  const r = await f.send(
    path,
    "PATCH",
    limited.cookie,
    JSON.stringify({ label: null }),
  );
  expect(r.status).toBe(429);
  expect(await r.json()).toMatchObject({
    code: "rateLimited",
    retryable: true,
  });
  f.local.close();
});
test("named_backups_are_listed_and_counted_in_plan_usage", async () => {
  const f = await assetFixture();
  const { id, cookie } = await f.signup(0);
  const path = "/api/v2/me/backups";
  const empty = await f.send(path, "GET", cookie);
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ items: [] });
  const created = await f.send(
    path,
    "POST",
    cookie,
    JSON.stringify({ name: "Before update" }),
  );
  expect(created.status).toBe(200);
  const m = (await created.json()) as { name: string; id: string };
  expect(m.name).toBe("Before update");
  expect(typeof m.id).toBe("string");
  expect(
    ((await (await f.send(path, "GET", cookie)).json()) as { items: unknown[] })
      .items,
  ).toHaveLength(1);
  const u = view(f.local, id).usage;
  expect(u.backups).toBe(1);
  expect(u.backupBytes).toBeGreaterThan(0);
  f.local.close();
});
test("usage_counts_the_owners_assets_and_ignores_other_accounts", async () => {
  const f = await assetFixture();
  const a = await f.signup(0),
    b = await f.signup(0);
  const zero = {
    records: 0,
    recordBytes: 0,
    assets: 0,
    assetBytes: 0,
    overlays: 0,
    overlayBytes: 0,
    backups: 0,
    backupBytes: 0,
  };
  for (const id of [a.id, crypto.randomUUID()])
    expect(view(f.local, id).usage).toEqual(zero);
  for (const [owner, size] of [
    [a.id, 5],
    [b.id, 7],
  ] as const) {
    f.local.run(
      "INSERT INTO cloud_assets VALUES(?,?,?,'image/png',1,1,?,?,NULL,?)",
      [
        crypto.randomUUID(),
        owner,
        "f".repeat(64),
        size,
        Buffer.alloc(size),
        new Date().toISOString(),
      ],
    );
  }
  expect(view(f.local, a.id).usage).toEqual({
    ...zero,
    assets: 1,
    assetBytes: 5,
  });
  f.local.close();
});
test("admin_plan_assignment_checks_the_role_inside_the_unit_of_work", async () => {
  const f = await assetFixture();
  const member = await f.signup(0),
    admin = await f.signup(0),
    target = await f.signup(0);
  f.local.run("INSERT INTO cloud_account_roles VALUES(?,'admin')", [admin.id]);
  expect(() => assign(f.local, member.id, target.id, "pro")).toThrow(
    "forbidden",
  );
  expect(
    f.local
      .query("SELECT plan FROM cloud_account_plan WHERE user_id=?")
      .get(target.id),
  ).toBeNull();
  for (const plan of ["pro", "max"]) {
    expect(
      (
        await f.send(
          "/api/v1/admin/account-plan",
          "POST",
          admin.cookie,
          JSON.stringify({ userId: target.id, plan }),
        )
      ).status,
    ).toBe(204);
  }
  expect(planFor(f.local, target.id)).toBe("max");
  f.local.close();
});
test("local public surface and disabled integrations", async () => {
  for (const path of [
    "/app",
    "/login",
    "/logout",
    "/403",
    "/auth/callback",
    "/desktop/login",
    "/desktop/login.js",
    "/desktop/login.css",
    "/health/live",
    "/api/v2/capabilities",
  ])
    expect((await request(path)).status).toBe(200);
  expect(
    await (await request("/api/v3/integrations/providers")).json(),
  ).toEqual({ apiVersion: 3, providers: [] });
  expect(
    (
      await request(
        "/api/v3/integrations/connections/demo/operations/demo",
        "POST",
      )
    ).status,
  ).toBe(501);
  expect((await request("/api/auth/get-session")).status).toBe(200);
});
test("me_backup_and_restore_dry_run_report_a_versioned_summary", async () => {
  const f = await assetFixture(),
    { cookie } = await f.signup(0);
  expect((await f.send("/api/v2/me/backup", "GET", "")).status).toBe(401);
  const r = await f.send("/api/v2/me/backup", "GET", cookie);
  expect(r.status).toBe(200);
  const manifest = (await r.json()) as any;
  expect(manifest.schemaVersion).toBe(1);
  const res = await f.send(
    "/api/v2/me/restore",
    "POST",
    cookie,
    JSON.stringify({ manifest, mode: "replace", dryRun: true }),
  );
  expect(res.status).toBe(200);
  const s = (await res.json()) as any;
  expect(s.applied).toBe(false);
  expect(s.dryRun).toBe(true);
  expect(typeof s.workspaceSync).toBe("number");
  f.local.close();
});
test("uploaded_manifest_is_stored_validated_and_stripped", async () => {
  const f = await assetFixture(),
    { cookie, id } = await f.signup(0);
  const path = "/api/v2/me/backups";
  const manifest = (await (
    await f.send("/api/v2/me/backup", "GET", cookie)
  ).json()) as any;
  manifest.unexpected = "dropped";
  const store = (manifest: unknown) =>
    f.send(
      path,
      "POST",
      cookie,
      JSON.stringify({ name: "From my PC", manifest }),
    );
  const r = await store(manifest);
  expect(r.status).toBe(200);
  const saved = ((await r.json()) as any).id;
  expect(typeof saved).toBe("string");
  const fetched = (await (
    await f.send(path + "/" + saved, "GET", cookie)
  ).json()) as any;
  expect(fetched.schemaVersion).toBe(1);
  expect(fetched.unexpected).toBeUndefined();
  for (const bad of [
    { schemaVersion: 2 },
    { schemaVersion: 1, legacySync: { records: [] } },
  ])
    expect((await store(bad)).status).toBe(400);
  expect(view(f.local, id).usage.backups).toBe(1);
  f.local.close();
});
test("SQLite restore rolls back previews, corrupt assets and foreign collisions", async () => {
  const f = await assetFixture(),
    a = await f.signup(0),
    b = await f.signup(0);
  const w = new Workspace(f.local, a.id);
  w.mutate("preferences", "desktop", { schemaVersion: 1 }, null, null);
  expect((await f.upload(a.cookie, 16)).status).toBe(201);
  const repo = new Backups(f.local, a.id);
  const saved = repo.save("before");
  const manifest = repo.get(saved.id);
  const apply = (cookie: string) =>
    f.send("/api/v2/me/restore", "POST", cookie, JSON.stringify({ manifest }));
  expect((await apply(b.cookie)).status).toBe(409);
  expect(new Workspace(f.local, b.id).state().cursor).toBe(0);
  f.local.run("DELETE FROM cloud_assets WHERE owner_user_id=?", [a.id]);
  w.mutate("preferences", "desktop", null, 1n, null);
  manifest.assets.items[0].contentBase64 = "AAAA";
  expect((await apply(a.cookie)).status).toBe(400);
  const run = (dryRun: boolean) =>
    f.send(
      "/api/v2/me/backups/" + saved.id + "/restore",
      "POST",
      a.cookie,
      JSON.stringify({ dryRun }),
    );
  expect((await run(true)).status).toBe(200);
  expect(w.get("preferences", "desktop")?.deleted).toBe(true);
  expect(view(f.local, a.id).usage.assets).toBe(0);
  expect((await run(false)).status).toBe(200);
  expect(w.get("preferences", "desktop")?.deleted).toBe(false);
  expect(repo.build().assets.items).toEqual(repo.get(saved.id).assets.items);
  f.local.close();
});
import { Workspace } from "./workspace";
import { legacyFlow } from "./legacy-flow";
test("sync_conflicts_tombstones_and_user_isolation", async () => {
  const a = await request("/api/auth/sign-up/email", "POST", "", {
    email: crypto.randomUUID() + "@example.test",
    password: secret,
    name: "Legacy",
  });
  const b = await request("/api/auth/sign-up/email", "POST", "", {
    email: crypto.randomUUID() + "@example.test",
    password: secret,
    name: "Other",
  });
  await legacyFlow(
    origin,
    a.headers.getSetCookie()[0].split(";")[0],
    b.headers.getSetCookie()[0].split(";")[0],
    (req) => app.fetch(req),
  );
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
});
test("workspace_quotas_and_untrusted_inputs_are_enforced_by_the_api", async () => {
  const f = await assetFixture(),
    a = await f.signup(0);
  const raw = await create(f.local, origin, secret);
  const path = "/api/v2/sync/collections/";
  const put = (key: string, body: unknown) =>
    raw.request(origin + path + key, {
      method: "PUT",
      headers: {
        origin,
        cookie: a.cookie,
        "content-type": "application/json",
        "if-none-match": "*",
      },
      body: JSON.stringify(body),
    });
  for (const settings of [
    { password: "do-not-store" },
    { headers: { Authorization: "Bearer secret" } },
    { registryUrl: "https://other.test" },
  ]) {
    expect(
      (
        await put("plugin-settings/acme.plugin", {
          schemaVersion: 1,
          pluginId: "acme.plugin",
          settings,
        })
      ).status,
    ).toBe(400);
  }
  f.local.run(
    "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES(?,1)",
    [a.id],
  );
  f.local.run(
    "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1000) INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) SELECT ?,'plugin-settings','acme.plugin'||n,1,json_object('schemaVersion',1,'pluginId','acme.plugin'||n,'settings',json('{}')),0 FROM seq",
    [a.id],
  );
  expect((await put("preferences/desktop", { schemaVersion: 1 })).status).toBe(
    507,
  );
  expect(
    (
      await raw.request(origin + path + "plugin-settings/acme.plugin1", {
        method: "DELETE",
        headers: { origin, cookie: a.cookie, "if-match": '"1"' },
      })
    ).status,
  ).toBe(200);
  expect(
    (await f.send("/api/v2/capabilities", "GET", "")).headers.get(
      "cache-control",
    ),
  ).toBe("no-store");
  expect(
    (
      await f.send(
        "/api/v2/catalog/plugins?registry=https://other.test",
        "GET",
        "",
      )
    ).status,
  ).toBe(400);
  expect((await f.send("/api/v2/library/documents", "GET", "")).status).toBe(
    401,
  );
  f.local.close();
});
