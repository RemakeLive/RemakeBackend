import { expect, test } from "bun:test";
import { randomBytes, createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { Pool } from "pg";
import { create } from "./app";
import { connect } from "./postgres";
import { seal, unseal, parseKey } from "./integrations";
test("sealed_secrets_open_only_for_their_connection", () => {
  const key = Buffer.alloc(32, 7),
    id = crypto.randomUUID(),
    plain = Buffer.from("s3cret"),
    sealed = seal(key, id, plain);
  expect(unseal(key, id, sealed)).toEqual(plain);
  expect(unseal(key, crypto.randomUUID(), sealed)).toBeNull();
  expect(unseal(Buffer.alloc(32, 8), id, sealed)).toBeNull();
  const broken = Buffer.from(sealed);
  broken[broken.length - 1] ^= 1;
  expect(unseal(key, id, broken)).toBeNull();
});
test("the_key_must_be_thirty_two_base64_bytes", () => {
  expect(() => parseKey(Buffer.alloc(31).toString("base64"))).toThrow();
  const key = Buffer.alloc(32, 1).toString("base64");
  expect(key).toHaveLength(44);
  expect(parseKey(key)).toEqual(Buffer.alloc(32, 1));
});
async function exerciseWebhook(db: Database | Pool) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const origin = server.url.origin,
    secret = randomBytes(32).toString("hex");
  async function boot(key?: string) {
    const app = await create(db, origin, secret, undefined, key);
    server.reload({ fetch: (req) => app.fetch(req) });
  }
  const base = "/api/v3/integrations",
    path = base + "/webhook/connect";
  async function call(
    route: string,
    cookie = "",
    method = "GET",
    data?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(origin + route, {
      method,
      headers: {
        origin,
        cookie,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(data),
    });
    return {
      status: res.status,
      data: (await res.json()) as any,
      cookie: res.headers.getSetCookie()[0]?.split(";")[0],
    };
  }
  async function signup(name: string) {
    const r = await call("/api/auth/sign-up/email", "", "POST", {
      name,
      email: name + "@example.test",
      password: secret,
    });
    expect(r.status).toBe(200);
    return r.cookie;
  }
  try {
    const integration = Buffer.alloc(32, 42).toString("base64");
    await boot(integration);
    const owner = await signup("owner"),
      other = await signup("other");
    const providers = await call(base + "/providers");
    expect(providers.status).toBe(200);
    expect(providers.data.providers[0].id).toBe("webhook");
    expect(
      (await call("/api/v2/capabilities")).data.integrations.providers,
    ).toBe(1);
    const created = await call(path, owner, "POST", { label: "Stream alerts" });
    expect(created.status).toBe(201);
    const { connectionId, secret: shared, deliveryPath } = created.data;
    expect(shared).toHaveLength(64);
    const connection = base + "/connections/" + connectionId;
    const listed = await call(base + "/connections", owner);
    expect(listed.data.items[0].id).toBe(connectionId);
    expect(listed.data.items[0]).not.toHaveProperty("secret");
    const now = Math.floor(Date.now() / 1000);
    function deliver(n: number, time = now, key = shared) {
      const body = { event: "gift", amount: 3 };
      const signature = createHmac("sha256", key)
        .update(time + "." + JSON.stringify(body))
        .digest("hex");
      return call(deliveryPath, "", "POST", body, {
        "x-tiktools-signature": "sha256=" + signature,
        "x-tiktools-timestamp": String(time),
        "x-tiktools-delivery": "delivery-000" + n,
      });
    }
    expect((await deliver(1)).status).toBe(202);
    const twice = await deliver(1);
    expect(twice.status).toBe(200);
    expect(twice.data.duplicate).toBe(true);
    expect((await deliver(2, now, "wrong-secret")).status).toBe(401);
    expect((await deliver(3, now - 3600)).status).toBe(401);
    const events = await call(connection + "/events", owner);
    expect(events.status).toBe(200);
    expect(events.data.items).toHaveLength(1);
    expect(events.data.items[0].payload.amount).toBe(3);
    expect((await call(connection + "/events", other)).status).toBe(404);
    expect((await call(connection, other, "DELETE")).status).toBe(404);
    expect((await call(connection, owner, "DELETE")).status).toBe(200);
    expect((await deliver(4)).status).toBe(401);
    await boot();
    const disabled = await call(base + "/providers");
    expect(disabled.status).toBe(200);
    expect(disabled.data.providers).toHaveLength(0);
    const unavailable = await call(path, owner, "POST", { label: "No key" });
    expect(unavailable.status).toBe(503);
    expect(unavailable.data.code).toBe("misconfigured");
  } finally {
    await server.stop(true);
  }
}
test("SQLite webhook reception and revocation survive application reload", async () => {
  const db = new Database();
  try {
    await exerciseWebhook(db);
  } finally {
    db.close();
  }
});
if (process.env.BUN_PG_FIXTURE) {
  test("webhook_integration_verifies_signatures_deduplicates_and_refuses_without_a_key", async () => {
    const url = new URL(process.env.BUN_PG_FIXTURE!),
      admin = connect(url.href),
      name = "bun_test_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.query("CREATE DATABASE " + name);
      url.pathname = "/" + name;
      const db = connect(url.href);
      try {
        await exerciseWebhook(db);
      } finally {
        await db.end();
        await admin.query("DROP DATABASE " + name);
      }
    } finally {
      await admin.end();
    }
  });
}
