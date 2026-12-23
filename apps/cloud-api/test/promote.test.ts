import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp as mkdtempP } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const SIDECAR = join(process.cwd(), "..", "..", "target", "debug", "signer-sidecar");
const HAS_SIDECAR = existsSync(SIDECAR);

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

describe("generation promotion + signer keys", () => {
  test("promote unsigned, then signed via Rust sidecar; signer key CRUD; signer routes degraded", async () => {
    process.env.UPLOAD_DIR = await mkdtempP(join(tmpdir(), "remake-uploads-"));
    delete process.env.SIGNER_SIDECAR_BIN;
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const owner = await signUp(app, "owner@example.test");
    const admin = await signUp(app, "admin@example.test");
    await client.execute({ sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'admin')", args: [admin.id] });

    const publisher = ((await (await post(app, "/api/v1/publishers", { namespace: "acme" }, auth(owner.token))).json()) as any);
    await app.request(`/api/v1/admin/publishers/${publisher.id}/approve`, { method: "POST", headers: auth(admin.token) });

    const grant = ((await (await post(app, "/api/v1/step-up/password", {
      action: "publisher.key.enroll", publisherId: publisher.id, password: "correct horse battery",
    }, auth(owner.token))).json()) as any).grantId;
    const ch = ((await (await post(app, `/api/v1/publishers/${publisher.id}/keys/challenges`, { stepUpGrant: grant }, auth(owner.token))).json()) as any);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const publicKeyB64 = der.subarray(der.length - 32).toString("base64");
    const message = `tiktools-cloud-publisher-key-v1\n${publisher.id}\n${ch.challengeId}\n${ch.nonce}\nacme-main-1\n${publicKeyB64}`;
    const signature = sign(null, Buffer.from(message), privateKey).toString("base64");
    const key = ((await (await post(app, `/api/v1/publishers/${publisher.id}/keys`, {
      challengeId: ch.challengeId, keyId: "acme-main-1", publicKey: publicKeyB64, signature, stepUpGrant: grant,
    }, auth(owner.token))).json()) as any);
    const approveGrant = ((await (await post(app, "/api/v1/step-up/password", {
      action: "publisher.key.approve", publisherId: publisher.id, keyId: key.id, password: "correct horse battery",
    }, auth(admin.token))).json()) as any).grantId;
    await post(app, `/api/v1/admin/publishers/${publisher.id}/keys/${key.id}/approve`, { stepUpGrant: approveGrant }, auth(admin.token));

    const content = Buffer.from("plugin-bytes");
    const sha = createHash("sha256").update(content).digest("hex");
    const up = ((await (await post(app, "/api/v1/plugins/uploads", {
      publisherId: publisher.id, size: content.length, sha256: sha,
    }, { ...auth(owner.token), "idempotency-key": "test-upload-0001" })).json()) as any);
    await app.request(up.url, { method: "PUT", body: content });
    await post(app, `/api/v1/plugins/uploads/${up.id}/complete`, {}, auth(owner.token));
    const release = ((await (await post(app, "/api/v1/plugins/releases", {
      uploadId: up.id, publisherKeyId: key.id, pluginId: "acme.gift", version: "1.0.0", target: "any",
    }, auth(owner.token))).json()) as any);
    await post(app, `/api/v1/moderation/releases/${release.id}/decision`, {
      decision: "approve", reasonCode: "policy_reviewed",
    }, auth(admin.token));

    const promoted = await post(app, "/api/v1/admin/registry/promote", {}, auth(admin.token));
    expect(promoted.status).toBe(200);
    const promotedBody = (await promoted.json()) as any;
    expect(promotedBody.generation).toBe(1);
    expect(promotedBody.signed).toBe(false);
    expect(promotedBody.releaseCount).toBe(1);

    const catalog = ((await (await app.request("/api/v2/catalog/plugins")).json()) as any);
    expect(catalog.generation).toBe(1);
    expect(catalog.items[0].id).toBe("acme.gift");

    if (HAS_SIDECAR) {
      const dir = mkdtempSync(join(tmpdir(), "remake-signer-"));
      const gen = spawnSync(SIDECAR, [], {
        env: { ...process.env, SIGNER_ALLOW_GENERATE: "1" },
        input: '{"op":"generate","keyId":"root-test"}\n',
        encoding: "utf8",
      });
      const generated = JSON.parse(String(gen.stdout).split("\n").find((l) => l.trim())!) as any;
      const keyFile = join(dir, "root-key.json");
      writeFileSync(keyFile, JSON.stringify(generated.keyFile));
      process.env.SIGNER_SIDECAR_BIN = SIDECAR;
      process.env.SIGNER_KEY_FILE = keyFile;
      try {
        const signedPromote = await post(app, "/api/v1/admin/registry/promote", {}, auth(admin.token));
        expect(signedPromote.status).toBe(200);
        const signedBody = (await signedPromote.json()) as any;
        expect(signedBody.generation).toBe(2);
        expect(signedBody.signed).toBe(true);
        expect(signedBody.indexKeyId).toBe("root-test");
        const sig = await app.request("/api/v1/registry/generations/2/files/manifest.sig");
        expect(sig.status).toBe(200);
        expect((await sig.text()).length).toBeGreaterThan(40);
      } finally {
        delete process.env.SIGNER_SIDECAR_BIN;
        delete process.env.SIGNER_KEY_FILE;
      }
    }

    const createdKey = await post(app, "/api/v3/signer/api-keys", { label: "obs" }, auth(owner.token));
    expect(createdKey.status).toBe(201);
    const keyBody = (await createdKey.json()) as any;
    expect(keyBody.key.startsWith("ttk_")).toBe(true);
    const list = ((await (await app.request("/api/v3/signer/api-keys", { headers: auth(owner.token) })).json()) as any);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].key).toBeUndefined();
    expect((await app.request(`/api/v3/signer/api-keys/${keyBody.id}`, { method: "DELETE", headers: auth(owner.token) })).status).toBe(204);
    expect((await app.request("/api/v3/signer/connect", { method: "POST", headers: auth(owner.token) })).status).toBe(503);
  });
});
