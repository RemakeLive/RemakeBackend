import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

async function setup() {
  const { client } = createDb(":memory:");
  await migrate(client);
  const app = createApp({ ready: async () => true, client, allowSeed: true });
  const up = await app.request("/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "legacy@example.test", password: "correct horse battery", name: "L" }),
  });
  const token = ((await up.json()) as any).token as string;
  return { app, client, token };
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

const libraryV2 = {
  schemaVersion: 2, origin: "ui", revision: "rev-1",
  snapshot: {
    format: "automation-library-sync/v2",
    hostId: "host-1", hostInstanceId: "inst-1", revision: "snap-1",
    manifest: { activeProfile: "default", profiles: [], templates: [] },
    profiles: { default: { actions: [], events: [] } },
    templates: [],
  },
};

describe("legacy v1 native sync", () => {
  test("selection + automation library put/list/changes/head/export with preconditions", async () => {
    const { app, token } = await setup();
    const selection = { schemaVersion: 1, pluginId: "acme.gift", version: "1.0.0", enabled: true };
    const put = (path: string, body: unknown, headers: Record<string, string>) =>
      app.request(path, {
        method: "PUT",
        headers: { ...auth(token), "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    const created = await put("/api/v1/native/sync/collections/plugin-selections/acme.gift", selection, { "if-none-match": "*" });
    expect(created.status).toBe(201);
    expect(((await created.json()) as any).revision).toBe(1);

    expect((await put("/api/v1/native/sync/collections/plugin-selections/acme.gift", selection, {})).status).toBe(428);
    expect((await put("/api/v1/native/sync/collections/plugin-selections/acme.gift", selection, { "if-match": '"99"' })).status).toBe(409);
    // Invalid value for the collection rule -> 400 before precondition.
    expect((await put("/api/v1/native/sync/collections/plugin-selections/acme.gift", { schemaVersion: 9 }, {})).status).toBe(400);

    const lib = await put("/api/v1/native/sync/collections/automation-profiles/library", libraryV2, { "if-none-match": "*" });
    expect(lib.status).toBe(201);
    // Downgrade v2 -> v1 is refused.
    const v1 = { schemaVersion: 1, origin: "ui", revision: "old", snapshot: {} };
    expect((await put("/api/v1/native/sync/collections/automation-profiles/library", v1, { "if-match": '"2"' })).status).toBe(409);

    const head = ((await (await app.request("/api/v1/native/sync/head", { headers: auth(token) })).json()) as any);
    expect(head.cursor).toBe(2);

    const changes = ((await (await app.request("/api/v1/native/sync/changes?cursor=0", { headers: auth(token) })).json()) as any);
    expect(changes.changes.map((c: any) => c.revision)).toEqual([1, 2]);
    expect(changes.has_more).toBe(false);

    const list = ((await (await app.request("/api/v1/native/sync/collections/plugin-selections", { headers: auth(token) })).json()) as any);
    expect(list.records).toHaveLength(1);

    const exported = ((await (await app.request("/api/v1/native/sync/export", { headers: auth(token) })).json()) as any);
    expect(exported.schemaVersion).toBe(1);
    expect(exported.records).toHaveLength(2);

    const del = await app.request("/api/v1/native/sync/collections/plugin-selections/acme.gift", {
      method: "DELETE", headers: { ...auth(token), "if-match": '"1"' },
    });
    expect(del.status).toBe(200);
    expect(((await del.json()) as any).deleted).toBe(true);
  });

  test("scoped sync credentials: mint, scoped access, revoke, jwks", async () => {
    const { app, token } = await setup();
    const issued = await app.request("/api/v1/native/sync-credentials", {
      method: "POST", headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["sync.read"] }),
    });
    expect(issued.status).toBe(200);
    const { token: cred, expiresInSeconds } = (await issued.json()) as any;
    expect(expiresInSeconds).toBe(300);

    const head = await app.request("/api/v1/native/sync/head", { headers: auth(cred) });
    expect(head.status).toBe(200);

    const write = await app.request("/api/v1/native/sync/collections/plugin-selections/acme.gift", {
      method: "PUT",
      headers: { ...auth(cred), "content-type": "application/json", "if-none-match": "*" },
      body: JSON.stringify({ schemaVersion: 1, pluginId: "acme.gift", version: "1.0.0", enabled: true }),
    });
    expect(write.status).toBe(403);

    const badScope = await app.request("/api/v1/native/sync-credentials", {
      method: "POST", headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["bogus"] }),
    });
    expect(badScope.status).toBe(400);

    const jwks = ((await (await app.request("/api/v1/native/sync-credentials/jwks.json")).json()) as any);
    expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: "sync-v1" });

    expect((await app.request("/api/v1/native/sync-credentials/revoke", { method: "POST", headers: auth(token) })).status).toBe(204);
    expect((await app.request("/api/v1/native/sync/head", { headers: auth(cred) })).status).toBe(401);

    // The full session token still works after revocation of scoped creds.
    expect((await app.request("/api/v1/native/sync/head", { headers: auth(token) })).status).toBe(200);
  });
});
