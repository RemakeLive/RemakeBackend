import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

async function signUp(app: any, email: string) {
  const r = await app.request("/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery", name: email }),
  });
  const body = (await r.json()) as any;
  return { id: body.user.id as string, token: body.token as string };
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const post = (app: any, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function approvedKey(app: any, owner: any, admin: any, publisherId: string) {
  const grant = ((await (await post(app, "/api/v1/step-up/password", {
    action: "publisher.key.enroll", publisherId, password: "correct horse battery",
  }, auth(owner.token))).json()) as any).grantId;
  const ch = ((await (await post(app, `/api/v1/publishers/${publisherId}/keys/challenges`, {
    stepUpGrant: grant,
  }, auth(owner.token))).json()) as any);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const publicKeyB64 = der.subarray(der.length - 32).toString("base64");
  const message = `tiktools-cloud-publisher-key-v1\n${publisherId}\n${ch.challengeId}\n${ch.nonce}\nacme-main-1\n${publicKeyB64}`;
  const signature = sign(null, Buffer.from(message), privateKey).toString("base64");
  const key = ((await (await post(app, `/api/v1/publishers/${publisherId}/keys`, {
    challengeId: ch.challengeId, keyId: "acme-main-1", publicKey: publicKeyB64, signature, stepUpGrant: grant,
  }, auth(owner.token))).json()) as any);
  const approveGrant = ((await (await post(app, "/api/v1/step-up/password", {
    action: "publisher.key.approve", publisherId, keyId: key.id, password: "correct horse battery",
  }, auth(admin.token))).json()) as any).grantId;
  await post(app, `/api/v1/admin/publishers/${publisherId}/keys/${key.id}/approve`, { stepUpGrant: approveGrant }, auth(admin.token));
  return key;
}

async function quarantinedUpload(app: any, owner: any, publisherId: string, label: string) {
  const content = Buffer.from(`plugin-${label}`);
  const sha = createHash("sha256").update(content).digest("hex");
  const up = ((await (await post(app, "/api/v1/plugins/uploads", {
    publisherId, size: content.length, sha256: sha,
  }, { ...auth(owner.token), "idempotency-key": `test-upload-${label}-x` })).json()) as any);
  await app.request(up.url, { method: "PUT", body: content });
  await post(app, `/api/v1/plugins/uploads/${up.id}/complete`, {}, auth(owner.token));
  return up;
}

describe("release moderation", () => {
  test("queue/decide/advisory/yank/inspection guards", async () => {
    process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), "remake-uploads-"));
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const owner = await signUp(app, "owner@example.test");
    const admin = await signUp(app, "admin@example.test");
    await client.execute({ sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'admin')", args: [admin.id] });

    const publisher = ((await (await post(app, "/api/v1/publishers", { namespace: "acme" }, auth(owner.token))).json()) as any);
    await app.request(`/api/v1/admin/publishers/${publisher.id}/approve`, { method: "POST", headers: auth(admin.token) });
    const key = await approvedKey(app, owner, admin, publisher.id);

    const up1 = await quarantinedUpload(app, owner, publisher.id, "one");
    const release = ((await (await post(app, "/api/v1/plugins/releases", {
      uploadId: up1.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.0", target: "any",
    }, auth(owner.token))).json()) as any);
    expect(release.status).toBe("antivirus_passed");

    const queue = ((await (await app.request("/api/v1/moderation/releases", { headers: auth(admin.token) })).json()) as any);
    expect(queue.items.map((i: any) => i.id)).toContain(release.id);
    expect(queue.items[0].namespace).toBe("acme");
    expect((await app.request("/api/v1/moderation/releases", { headers: auth(owner.token) })).status).toBe(403);

    expect((await post(app, `/api/v1/moderation/releases/${release.id}/advisory`, {
      severity: "high", message: "Upgrade from 1.x", url: "https://example.test/advisory",
    }, auth(admin.token))).status).toBe(204);
    const afterAdvisory = ((await (await app.request(`/api/v1/plugins/releases/${release.id}`, { headers: auth(owner.token) })).json()) as any);
    expect(afterAdvisory.advisory.severity).toBe("high");

    const inspection = await post(app, `/api/v1/moderation/releases/${release.id}/inspection`, {}, auth(admin.token));
    expect(inspection.status).toBe(200);
    const url = ((await inspection.json()) as any).url;
    const fetched = await app.request(url, { headers: auth(admin.token) });
    expect(fetched.status).toBe(200);
    expect(await fetched.text()).toBe("plugin-one");
    expect((await app.request(url, { headers: auth(owner.token) })).status).toBe(403);

    expect((await post(app, `/api/v1/moderation/releases/${release.id}/decision`, {
      decision: "approve", reasonCode: "policy_reviewed",
    }, auth(admin.token))).status).toBe(204);
    const decided = ((await (await app.request(`/api/v1/plugins/releases/${release.id}`, { headers: auth(owner.token) })).json()) as any);
    expect(decided.status).toBe("review_approved");

    const up2 = await quarantinedUpload(app, owner, publisher.id, "two");
    const release2 = ((await (await post(app, "/api/v1/plugins/releases", {
      uploadId: up2.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.1", target: "any",
    }, auth(owner.token))).json()) as any);
    expect((await post(app, `/api/v1/moderation/releases/${release2.id}/yank`, { reason: "bad build" }, auth(owner.token))).status).toBe(403);
    expect((await post(app, `/api/v1/moderation/releases/${release2.id}/yank`, { reason: "bad build" }, auth(admin.token))).status).toBe(204);
    expect((await post(app, `/api/v1/moderation/releases/${release2.id}/decision`, {
      decision: "approve", reasonCode: "policy_reviewed",
    }, auth(admin.token))).status).toBe(409);
  });
});

describe("media assets", () => {
  test("png upload/list/read/rename/delete and svg refusal", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const user = await signUp(app, "media@example.test");

    const png = new Uint8Array(29);
    png.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    png.set([0, 0, 0, 13], 8);
    png.set(Buffer.from("IHDR"), 12);
    png.set([0, 0, 0, 3], 16);
    png.set([0, 0, 0, 2], 20);

    const up = await app.request("/api/v3/assets?label=Logo", {
      method: "POST", headers: auth(user.token), body: png,
    });
    expect(up.status).toBe(201);
    const asset = (await up.json()) as any;
    expect(asset.mime).toBe("image/png");
    expect(asset.width).toBe(3);
    expect(asset.height).toBe(2);
    expect(asset.label).toBe("Logo");

    const dup = await app.request("/api/v3/assets", { method: "POST", headers: auth(user.token), body: png });
    expect(dup.status).toBe(200);
    expect(((await dup.json()) as any).id).toBe(asset.id);

    const read = await app.request(`/api/v3/assets/${asset.id}`, { headers: auth(user.token) });
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await read.arrayBuffer()).byteLength).toBe(29);

    const renamed = await app.request(`/api/v3/assets/${asset.id}`, {
      method: "PATCH", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ label: null }),
    });
    expect(((await renamed.json()) as any).label).toBeUndefined();

    const svg = await app.request("/api/v3/assets", {
      method: "POST", headers: auth(user.token), body: Buffer.from("<svg></svg>"),
    });
    expect(svg.status).toBe(400);

    const removed = await app.request(`/api/v3/assets/${asset.id}`, { method: "DELETE", headers: auth(user.token) });
    expect(((await removed.json()) as any).deleted).toBe(true);
    expect((await app.request(`/api/v3/assets/${asset.id}`, { headers: auth(user.token) })).status).toBe(404);
  });
});
