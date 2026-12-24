import { test, expect, beforeAll, afterAll } from "bun:test";
import { create } from "./app";
import { connect } from "./postgres";
import { advisory } from "./page-wire";
import { CatalogClient, PublicCatalog } from "./client";
import { keyOk, plugins } from "./legacy";
test("advisory_validation_mirrors_registry_writer_rules", () => {
  for (const severity of ["low", "moderate", "high", "critical"]) {
    const message = severity === "critical" ? "upgrade now" : "use 2.x",
      url = severity === "high" ? "https://example.test/a" : null;
    expect(
      advisory(
        severity,
        severity === "moderate" ? "  use 2.x  " : message,
        url,
      ),
    ).toEqual({ severity, message, url });
  }
  for (const s of ["medium", "HIGH", ""])
    expect(() => advisory(s, "use 2.x")).toThrow();
  for (const m of ["", "   ", "x".repeat(1025), "use\x072.x"])
    expect(() => advisory("high", m)).toThrow();
  for (const u of [
    "http://example.test/a",
    "https://example.test/a#frag",
    "https://user@example.test/a",
    "not a url",
  ])
    expect(() => advisory("high", "use 2.x", u)).toThrow();
});
if (process.env.BUN_PG_FIXTURE) {
  const uuid = () => crypto.randomUUID(),
    url = new URL(process.env.BUN_PG_FIXTURE),
    admin = connect(url.href);
  const name = "bun_test_" + uuid().replaceAll("-", "");
  url.pathname = "/" + name;
  const db = connect(url.href),
    secret = uuid();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const origin = server.url.origin;
  async function signup(label: string) {
    const r = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: label,
        email: label + "@example.test",
        password: secret,
      }),
    });
    if (r.status !== 200) throw Error("signup failed");
    return {
      id: ((await r.json()) as any).user.id as string,
      cookie: r.headers.getSetCookie()[0].split(";")[0],
    };
  }
  beforeAll(async () => {
    await admin.query("CREATE DATABASE " + name);
    const app = await create(db, origin, secret);
    server.reload({ fetch: (req) => app.fetch(req) });
  });
  afterAll(async () => {
    await server.stop(true);
    await db.end();
    await admin.query("DROP DATABASE " + name);
    await admin.end();
  });
  test("ascii_punctuation_key_and_plugin_pages_use_locale_independent_exclusive_cursors", async () => {
    const user = await signup("ordering"),
      namespace = "ordering" + uuid().replaceAll("-", "");
    const ids = [
      "a-b",
      "a.b",
      "a_b",
      "aa",
      ...Array.from({ length: 52 }, (_, i) => "p" + String(i).padStart(2, "0")),
    ]
      .map((x) => namespace + "." + x)
      .sort();
    expect(ids).toHaveLength(56);
    expect(ids.every((s, i) => !i || s > ids[i - 1])).toBe(true);
    for (const locale of ["en_US.utf8", "es_PE.utf8"]) {
      if (
        (
          await db.query(
            "SELECT 1 FROM pg_collation WHERE collnamespace='pg_catalog'::regnamespace AND collname=$1 AND collprovider='c' AND collencoding IN (-1,pg_char_to_encoding('UTF8'))",
            [locale],
          )
        ).rowCount
      ) {
        expect(
          (
            await db.query(
              `SELECT id FROM unnest($1::text[]) AS id ORDER BY id COLLATE pg_catalog."${locale}"`,
              [ids],
            )
          ).rows.map((r) => r.id),
        ).not.toEqual(ids);
        break;
      }
    }
    await db.query(
      "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES($1,$2)",
      [user.id, ids.length],
    );
    await db.query(
      "INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) SELECT $1,'plugin-settings',key,revision,jsonb_build_object('schemaVersion',1,'pluginId',key,'settings','{}'::jsonb),false FROM unnest($2::text[]) WITH ORDINALITY AS fixture(key,revision)",
      [user.id, ids],
    );
    const workspace = async (after = "") =>
      (await (
        await fetch(
          origin +
            "/api/v2/sync/collections/plugin-settings" +
            (after ? "?after=" + after : ""),
          { headers: { cookie: user.cookie } },
        )
      ).json()) as any;
    const w1 = await workspace(),
      w2 = await workspace(w1.nextAfter);
    expect(w1.records).toHaveLength(50);
    expect(w2.records).toHaveLength(6);
    expect(w1.nextAfter).toBe(ids[49]);
    expect(w2.nextAfter).toBeNull();
    expect([...w1.records, ...w2.records].map((x) => x.key)).toEqual(ids);
    expect((await workspace(ids[1])).records[0].key).toBe(ids[2]);
    const publisher = uuid(),
      key = uuid(),
      candidate = uuid(),
      generation = 123456789,
      hash = "a".repeat(64),
      parent = "ab.." + namespace,
      extra = [namespace + "foo", "b.." + namespace, parent],
      all = [...ids, ...extra];
    await db.query(
      "INSERT INTO cloud_publishers(id,namespace,status) VALUES($1,$2,'approved')",
      [publisher, namespace],
    );
    await db.query(
      "INSERT INTO cloud_publisher_keys(id,publisher_id,key_id,public_key,fingerprint,status,requested_by) VALUES($1,$2,$3,$4,$5,'approved',$6)",
      [
        key,
        publisher,
        namespace + "-key",
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        hash,
        user.id,
      ],
    );
    await db.query(
      "INSERT INTO cloud_snapshot_candidates(id,status,root_fingerprint,inventory_sha256,release_count,file_count) VALUES($1,'candidate',$2,$2,$3,1)",
      [candidate, hash, all.length],
    );
    await db.query(
      "INSERT INTO cloud_registry_generations(id,generation,candidate_id,inventory_sha256,manifest_sha256,root_fingerprint,index_key_id,release_count,file_count,status) VALUES($1,$2,$3,$4,$4,$4,'ordering-test-index',$5,1,'superseded')",
      [uuid(), generation, candidate, hash, all.length],
    );
    async function seed(names: string[], versions: string[], target: string) {
      const uploads = names.map(uuid),
        releases = names.map(uuid);
      await db.query(
        "INSERT INTO cloud_upload_sessions(id,publisher_id,requested_by,idempotency_key,expected_size,expected_sha256,object_key,status,expires_at) SELECT id,$2,$3,id::text,100,$4,'ordering/uploads/'||id::text,'pending',now()+interval '1 hour' FROM unnest($1::uuid[]) AS fixture(id)",
        [uploads, publisher, user.id, hash],
      );
      await db.query(
        "INSERT INTO cloud_plugin_releases(id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by) SELECT id,$4,upload_id,$5,plugin_id,version,$8,'awaiting_verification',$6 FROM unnest($1::uuid[],$2::uuid[],$3::text[],$7::text[]) AS fixture(id,upload_id,plugin_id,version)",
        [releases, uploads, names, publisher, key, user.id, versions, target],
      );
      await db.query(
        "INSERT INTO cloud_registry_generation_releases(generation,plugin_id,version,target,release_id,sha256,size,object_key,version_id) SELECT $1,plugin_id,version,$6,release_id,$4,100,'ordering/releases/'||release_id::text,'v1' FROM unnest($2::text[],$3::uuid[],$5::text[]) AS fixture(plugin_id,release_id,version)",
        [generation, names, releases, hash, versions, target],
      );
      return releases;
    }
    const releases = await seed(
      all,
      all.map(() => "1.0.0"),
      "any",
    );
    const classic = new PublicCatalog(origin),
      bounded = new CatalogClient(origin),
      q = namespace + ".",
      target = "x86_64-unknown-linux-gnu";
    const a = await classic.plugins({ q, target, generation }),
      b = await classic.plugins({
        q,
        target,
        generation,
        after: a.nextCursor!,
      });
    expect(a.generation).toBe(generation);
    expect(b.generation).toBe(generation);
    expect(a.items).toHaveLength(50);
    expect(b.items).toHaveLength(6);
    expect(a.nextCursor).toBe(ids[49]);
    expect(b.nextCursor).toBeNull();
    expect([...a.items, ...b.items].map((x) => x.id)).toEqual(ids);
    expect(
      (await classic.plugins({ generation, q, after: ids[1] })).items[0].id,
    ).toBe(ids[2]);
    for (const id of extra) {
      expect((await classic.plugin(id, { generation })).plugin.id).toBe(id);
      await classic.plugins({ generation, after: id, q: "" });
      expect(keyOk(plugins, id)).toBe(false);
    }
    const g = String(generation),
      path =
        "/api/v1/registry/generations/" +
        g +
        "/files/index/" +
        parent +
        ".json";
    const summary = await bounded.summaries({ q: parent, generation: g }),
      versions = await bounded.versions(parent, { generation: g });
    expect(summary.items).toHaveLength(1);
    expect(summary.items[0]).toMatchObject({ id: parent, metadataPath: path });
    expect(versions.metadataPath).toBe(path);
    expect(versions.items).toHaveLength(1);
    const status = async (p: string) =>
      (await fetch(origin + "/api/v2/catalog/" + p)).status;
    for (const id of ["hotkeys", "textintel"])
      expect(await status("plugins/" + id + "?generation=" + g)).toBe(404);
    for (const p of ["plugins/1bad", "plugins?after=1bad"])
      expect(await status(p)).toBe(400);
    const opts = { generation: g, q, target },
      first = await bounded.summaries(opts);
    expect(first.items).toHaveLength(50);
    expect(
      await status(
        "plugin-summaries?generation=" +
          g +
          "&target=" +
          target +
          "&q=other&cursor=" +
          first.nextCursor,
      ),
    ).toBe(400);
    const second = await bounded.summaries({
      ...opts,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(6);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((x) => x.id)).toEqual(ids);
    const long = "x".repeat(128),
      additional = Array.from({ length: 70 }, (_, i) =>
        ("1.0." + (i + 1) + "+").padEnd(128, "a"),
      );
    const more = await seed(
      additional.map(() => ids[0]),
      additional,
      long,
    );
    const message = '"'.repeat(1024),
      url = "https://example.test/" + "𐀀".repeat(2027);
    expect(advisory("low", message, url).url).toBe(url);
    await db.query(
      "INSERT INTO cloud_release_advisories(release_id,severity,message,url,created_by) SELECT id,'low',$2,$3,'fixture' FROM unnest($1::uuid[]) AS fixture(id)",
      [[...more, releases[0]], message, url],
    );
    const v1 = await bounded.versions(ids[0], { generation: g, target: long });
    expect(v1.items.length).toBeGreaterThan(0);
    expect(v1.items.length).toBeLessThan(50);
    expect(Buffer.byteLength(JSON.stringify(v1))).toBeLessThanOrEqual(524288);
    expect(
      await status(
        "plugins/" +
          ids[0] +
          "/version-pages?generation=" +
          g +
          "&target=other&cursor=" +
          v1.nextCursor,
      ),
    ).toBe(400);
    await db.query(
      "INSERT INTO cloud_release_yanks(release_id,yanked_by,reason) VALUES($1,'fixture','test')",
      [more[8]],
    );
    const v2 = await bounded.versions(ids[0], {
      generation: g,
      target: long,
      cursor: v1.nextCursor!,
    });
    expect(v2.items).toHaveLength(71 - v1.items.length);
    expect(v2.nextCursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(v2))).toBeLessThanOrEqual(524288);
    const rows = [...v1.items, ...v2.items];
    expect(rows).toHaveLength(71);
    expect(rows.every((r, i) => !i || rows[i - 1].version < r.version)).toBe(
      true,
    );
    expect(rows.find((r) => r.version.startsWith("1.0.9+"))?.yanked).toBe(true);
  });
  const own = "/api/v2/library/documents",
    pub = "/api/v2/catalog/documents",
    mod = "/api/v2/moderation/documents";
  const template = {
    templateVersion: 1,
    id: "gift-rule",
    title: "Gift rule",
    actions: [
      {
        name: "Notify",
        typeId: "core.notify",
        enabled: true,
        config: { message: "Thanks {{ event.user.nickname }}" },
      },
    ],
    event: { name: "Gift", trigger: "tiktok.gift" },
  };
  type User = Awaited<ReturnType<typeof signup>>;
  async function call(
    user: User | null,
    path: string,
    method = "GET",
    body?: unknown,
    version?: number,
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin,
        "content-type": "application/json",
        ...(user ? { cookie: user.cookie } : {}),
        ...(version ? { "if-match": '"' + version + '"' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      data: text ? JSON.parse(text) : null,
    };
  }
  async function approved(a: User, r: User, id: string, revision = 1) {
    const suffix = "/" + id + "/versions/" + revision;
    expect((await call(a, own + suffix + "/submit", "POST")).status).toBe(204);
    expect(
      (
        await call(r, mod + suffix + "/decision", "POST", {
          decision: "approve",
          reason: "Reviewed portable actions",
        })
      ).status,
    ).toBe(204);
  }
  test("fork_respects_library_quotas_and_the_write_rate_limit", async () => {
    const a = await signup("author"),
      b = await signup("forker"),
      c = await signup("limited");
    const id = uuid();
    await db.query(
      "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug) VALUES($1,$2,'template','gift-rule')",
      [id, a.id],
    );
    await db.query(
      "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status) VALUES($1,1,'Gift rule',$2,$3,'published')",
      [id, template, digest(canonical(template))],
    );
    await db.query(
      "UPDATE cloud_library_documents SET published_revision=1 WHERE id=$1",
      [id],
    );
    const path = pub + "/" + id + "/fork";
    await db.query(
      "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug) SELECT gen_random_uuid(),$1,'template','fill-'||n FROM generate_series(1,100) n",
      [b.id],
    );
    expect((await call(b, path, "POST", null)).status).toBe(507);
    await db.query(
      "DELETE FROM cloud_library_documents WHERE owner_user_id=$1 AND slug='fill-1'",
      [b.id],
    );
    expect((await call(b, path, "POST", null)).status).toBe(201);
    await db.query(
      "DELETE FROM cloud_library_documents WHERE owner_user_id=$1 AND slug LIKE 'fill-%'",
      [b.id],
    );
    const heavy = uuid();
    await db.query(
      "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug) VALUES($1,$2,'template','heavy')",
      [heavy, a.id],
    );
    await db.query(
      "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status) VALUES($1,1,'Heavy',jsonb_build_object('pad',repeat('x',8388500)),$2,'draft')",
      [heavy, "0".repeat(64)],
    );
    expect((await call(a, path, "POST", null)).status).toBe(507);
    const missing = pub + "/" + uuid() + "/fork";
    for (let i = 0; i < 61; i++)
      expect((await call(c, missing, "POST", null)).status).toBe(
        i === 60 ? 429 : 404,
      );
  });
  test("forking_a_public_document_copies_it_privately_with_metadata_provenance", async () => {
    const a = await signup("creator"),
      b = await signup("copy"),
      r = await signup("reviewer");
    await db.query(
      "INSERT INTO cloud_account_roles(user_id,role) VALUES($1,'moderator'),($2,'moderator')",
      [r.id, a.id],
    );
    const result = await call(a, own, "POST", {
      kind: "template",
      document: template,
    });
    expect(result.status).toBe(201);
    const id = result.data.id,
      path = pub + "/" + id + "/fork";
    expect((await call(b, path, "POST")).status).toBe(404);
    expect(
      (await call(a, own + "/" + id + "/versions/1/submit", "POST")).status,
    ).toBe(204);
    expect((await call(b, path, "POST")).status).toBe(404);
    expect(
      (
        await call(a, mod + "/" + id + "/versions/1/decision", "POST", {
          decision: "approve",
          reason: "self",
        })
      ).status,
    ).toBe(403);
    expect((await call(r, mod)).data.items.map((v: any) => v.id)).toContain(id);
    await approved(a, r, id);
    const items = "/api/v3/catalog/items";
    const identity = { kind: "template", id };
    expect(
      (await call(null, items + "/template/" + id)).data.item.identity,
    ).toEqual(identity);
    expect(
      (await call(null, items + "?q=gift")).data.items.map(
        (i: any) => i.identity.id,
      ),
    ).toContain(id);
    expect(
      (await call(null, items + "/resolve", "POST", { items: [identity] })).data
        .items[0].identity,
    ).toEqual(identity);
    expect((await call(b, "/api/v3/library/items/" + id)).status).toBe(404);
    expect(
      (await call(a, "/api/v3/library/items")).data.items[0].identity,
    ).toEqual(identity);
    expect((await call(b, pub + "/" + uuid() + "/fork", "POST")).status).toBe(
      404,
    );
    expect((await call(null, path, "POST")).status).toBe(401);
    expect((await call(b, pub + "/not-a-uuid/fork", "POST")).status).toBe(400);
    for (const body of [
      { revision: 0 },
      { revision: -1 },
      { parent: "x" },
      { revision: "1" },
    ])
      expect((await call(b, path, "POST", body)).status).toBe(400);
    expect((await call(b, path, "POST", { revision: 2 })).status).toBe(404);
    const fork = await call(b, path, "POST", {});
    expect(fork.status).toBe(201);
    expect(fork.headers.get("etag")).toBe('"1"');
    expect(fork.headers.get("cache-control")).toBe("no-store");
    const copy = fork.data.id,
      provenance = { documentId: id, revision: 1 };
    expect(copy).not.toBe(id);
    expect(fork.data).toEqual({
      id: copy,
      revision: 1,
      status: "draft",
      forkOf: provenance,
    });
    const read = async (u: User, d: string) =>
      (await call(u, own + "/" + d)).data;
    const doc = await read(b, copy);
    expect(doc).toMatchObject({
      forkOf: provenance,
      document: template,
      status: "draft",
      slug: "gift-rule",
    });
    expect(valid("rule-templates", doc.slug, doc.document)).toBe(true);
    expect((await call(b, own)).data.items[0].forkOf).toEqual(provenance);
    expect(
      (await call(b, own + "/" + copy + "/versions")).data.items[0].forkOf,
    ).toEqual(provenance);
    expect(
      (await call(b, own + "/" + copy + "/versions/1")).data.forkOf,
    ).toEqual(provenance);
    expect((await read(a, id)).forkOf).toBeUndefined();
    expect(await new PublicCatalog(origin).document(id)).not.toHaveProperty(
      "forkOf",
    );
    expect((await call(b, own + "/" + id)).status).toBe(404);
    const edit = async (u: User, d: string, title: string) =>
      call(u, own + "/" + d, "PUT", { document: { ...template, title } }, 1);
    expect((await edit(b, copy, "My gift rule")).status).toBe(200);
    expect((await read(b, copy)).title).toBe("My gift rule");
    expect((await read(a, id)).document).toEqual(template);
    for (const u of [a, b])
      expect((await call(u, path, "POST")).status).toBe(409);
    expect((await edit(a, id, "Gift rule v2")).status).toBe(200);
    await approved(a, r, id, 2);
    expect(
      (await call(b, own + "/" + copy, "DELETE", undefined, 2)).status,
    ).toBe(204);
    const latest = (await call(b, path, "POST")).data;
    expect(latest.forkOf.revision).toBe(2);
    expect((await read(b, latest.id)).title).toBe("Gift rule v2");
    expect(
      (await call(b, own + "/" + latest.id, "DELETE", undefined, 1)).status,
    ).toBe(204);
    const pinned = (await call(b, path, "POST", { revision: 1 })).data;
    expect(pinned.forkOf.revision).toBe(1);
    expect((await read(b, pinned.id)).document).toEqual(template);
    expect(
      (
        await call(a, own + "/" + id + "/versions/2/withdraw", "POST", {
          reason: "withdrawn",
        })
      ).status,
    ).toBe(204);
    for (const body of [null, { revision: 2 }])
      expect((await call(b, path, "POST", body)).status).toBe(404);
    expect((await call(a, own + "/" + id, "DELETE", undefined, 2)).status).toBe(
      204,
    );
    const orphan = await read(b, pinned.id);
    expect(orphan.forkOf).toBeUndefined();
    expect(orphan.document).toEqual(template);
    const profile = {
      profileVersion: 1,
      id: "gift-pack",
      name: "Gift pack",
      templates: [{ template }],
    };
    const pid = (
      await call(a, own, "POST", { kind: "profile", document: profile })
    ).data.id;
    await approved(a, r, pid);
    const forked = (await call(b, pub + "/" + pid + "/fork", "POST")).data;
    expect(await read(b, forked.id)).toMatchObject({
      document: profile,
      kind: "profile",
      forkOf: { documentId: pid },
    });
    expect(valid("profiles", profile.id, { ...profile, parentId: pid })).toBe(
      false,
    );
  });
  test("PostgreSQL draft history restores by id and rolls back preview and foreign collisions", async () => {
    const a = await signup("backup"),
      b = await signup("other");
    const id = (
      await call(a, own, "POST", { kind: "template", document: template })
    ).data.id;
    const updates = await Promise.all(
      ["alpha", "beta"].map((title) =>
        call(a, own + "/" + id, "PUT", { document: { ...template, title } }, 1),
      ),
    );
    expect(updates.map((u) => u.status).sort()).toEqual([200, 409]);
    const saved = await call(a, "/api/v2/me/backups", "POST", {
      name: "Before update",
    });
    expect(saved.data.library).toBe(2);
    const path = "/api/v2/me/backups/" + saved.data.id;
    const manifest = (await call(a, path)).data;
    expect(manifest.library.items.map((x: any) => x.revision)).toEqual([1, 2]);
    expect(
      (await call(b, "/api/v2/me/restore", "POST", { manifest })).status,
    ).toBe(409);
    expect((await call(a, own + "/" + id, "DELETE", undefined, 2)).status).toBe(
      204,
    );
    expect(
      (await call(a, path + "/restore", "POST", { dryRun: true })).data.applied,
    ).toBe(false);
    expect((await call(a, own + "/" + id)).status).toBe(404);
    expect((await call(a, path + "/restore", "POST", {})).data.library).toBe(2);
    expect((await call(a, own + "/" + id)).data.revision).toBe(2);
    expect(
      (await call(a, own + "/" + id + "/versions/1")).data.document,
    ).toEqual(template);
  });
}
import { canonical, valid } from "./portable";
import { digest } from "./wire";
