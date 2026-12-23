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
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("publishers -> keys -> upload -> release -> registry", () => {
  test("full slice-1 publisher flow", async () => {
    process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), "remake-uploads-"));
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const owner = await signUp(app, "owner@example.test");
    const admin = await signUp(app, "admin@example.test");
    await client.execute({
      sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'admin')",
      args: [admin.id],
    });

    const created = await post(app, "/api/v1/publishers", { namespace: "acme" }, auth(owner.token));
    expect(created.status).toBe(201);
    const publisher = (await created.json()) as any;
    expect(publisher.status).toBe("pending");
    expect((await post(app, "/api/v1/publishers", { namespace: "acme" }, auth(owner.token))).status).toBe(409);
    expect((await post(app, "/api/v1/publishers", { namespace: "Bad_Name" }, auth(owner.token))).status).toBe(400);

    expect((await app.request(`/api/v1/admin/publishers/${publisher.id}/approve`, {
      method: "POST", headers: auth(admin.token),
    })).status).toBe(204);

    // Step-up grant bound to owner session + publisher.
    const grantRes = await post(app, "/api/v1/step-up/password", {
      action: "publisher.key.enroll", publisherId: publisher.id, password: "correct horse battery",
    }, auth(owner.token));
    expect(grantRes.status).toBe(200);
    const grantId = ((await grantRes.json()) as any).grantId;

    const challengeRes = await post(app, `/api/v1/publishers/${publisher.id}/keys/challenges`, {
      stepUpGrant: grantId,
    }, auth(owner.token));
    expect(challengeRes.status).toBe(200);
    const challenge = (await challengeRes.json()) as any;

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const raw = der.subarray(der.length - 32);
    const publicKeyB64 = raw.toString("base64");
    const keyId = "acme-main-1";
    const message = `tiktools-cloud-publisher-key-v1\n${publisher.id}\n${challenge.challengeId}\n${challenge.nonce}\n${keyId}\n${publicKeyB64}`;
    const signature = sign(null, Buffer.from(message), privateKey).toString("base64");

    const keyRes = await post(app, `/api/v1/publishers/${publisher.id}/keys`, {
      challengeId: challenge.challengeId, keyId, publicKey: publicKeyB64, signature, stepUpGrant: grantId,
    }, auth(owner.token));
    expect(keyRes.status).toBe(201);
    const key = (await keyRes.json()) as any;
    expect(key.fingerprint).toBe(createHash("sha256").update(raw).digest("hex"));
    expect(key.status).toBe("pending");

    // Upload content (local quarantine in the replica).
    const content = Buffer.from("hello plugin");
    const sha = createHash("sha256").update(content).digest("hex");
    const up = await post(app, "/api/v1/plugins/uploads", {
      publisherId: publisher.id, size: content.length, sha256: sha,
    }, { ...auth(owner.token), "idempotency-key": "test-upload-0001" });
    expect(up.status).toBe(200);
    const upload = (await up.json()) as any;
    const putRes = await app.request(upload.url, { method: "PUT", body: content });
    expect(putRes.status).toBe(200);
    const complete = await post(app, `/api/v1/plugins/uploads/${upload.id}/complete`, {}, auth(owner.token));
    expect(complete.status).toBe(200);

    // Release before key approval is forbidden.
    const early = await post(app, "/api/v1/plugins/releases", {
      uploadId: upload.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.0", target: "any",
    }, auth(owner.token));
    expect(early.status).toBe(403);

    const approveGrant = await post(app, "/api/v1/step-up/password", {
      action: "publisher.key.approve", publisherId: publisher.id, keyId: key.id, password: "correct horse battery",
    }, auth(admin.token));
    const approveGrantId = ((await approveGrant.json()) as any).grantId;
    expect((await post(app, `/api/v1/admin/publishers/${publisher.id}/keys/${key.id}/approve`, {
      stepUpGrant: approveGrantId,
    }, auth(admin.token))).status).toBe(204);

    const release = await post(app, "/api/v1/plugins/releases", {
      uploadId: upload.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.0", target: "any",
    }, auth(owner.token));
    expect(release.status).toBe(201);
    const releaseBody = (await release.json()) as any;
    expect(releaseBody.status).toBe("antivirus_passed");

    const again = await post(app, "/api/v1/plugins/releases", {
      uploadId: upload.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.0", target: "any",
    }, auth(owner.token));
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).id).toBe(releaseBody.id);

    // Seeded registry generation is served and catalogued.
    const seedGen = await post(app, "/test/seed-generation", {
      generation: 1,
      files: {
        "manifest.json": JSON.stringify({ plugins: [{ id: "acme.gift", version: "1.0.0", target: "any", sha256: sha, size: String(content.length) }] }),
      },
    });
    expect(seedGen.status).toBe(200);
    const current = await app.request("/api/v1/registry/current");
    expect(((await current.json()) as any).generation).toBe(1);
    const manifestRes = await app.request("/api/v1/registry/generations/1/files/manifest.json");
    expect(manifestRes.status).toBe(200);
    expect((await manifestRes.text())).toContain("acme.gift");
    const catalog = await app.request("/api/v2/catalog/plugins");
    const catalogBody = (await catalog.json()) as any;
    expect(catalogBody.generation).toBe(1);
    expect(catalogBody.items[0].id).toBe("acme.gift");
  });
});
