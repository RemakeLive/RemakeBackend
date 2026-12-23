import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

function keypair(): { pubB64: string; priv: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { pubB64: jwk.x, priv: privateKey };
}
const sign = (priv: KeyObject, msg: string) =>
  cryptoSign(null, Buffer.from(msg, "utf8"), priv).toString("base64url");
const proofMsg = (purpose: string, nonce: string, digest: string) =>
  `tiktools.remote.v1\n${purpose}\n${nonce}\n${digest}`;

describe("remote access: invitations -> requests -> grants -> confirm", () => {
  test("full admission flow with role change, revoke, snapshots", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      return ((await r.json()) as any).token as string;
    };
    const ownerToken = await signup("owner@example.test");
    const ctrlToken = await signup("ctrl@example.test");
    const own = { authorization: `Bearer ${ownerToken}` };
    const ctrl = { authorization: `Bearer ${ctrlToken}` };
    const post = async (path: string, body: unknown, headers: any, status = 201): Promise<any> => {
      const res = await app.request(path, {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(status);
      return res.json();
    };
    const challenge = async (purpose: string, binding: unknown, headers: any) =>
      post("/api/v3/remote/challenges", { purpose, binding }, headers);
    const enroll = async (kp: ReturnType<typeof keypair>, bind: Record<string, unknown>, headers: any) => {
      const ch = await challenge("enroll", bind, headers);
      const res = await app.request("/api/v3/remote/devices", {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: ch.id, binding: bind,
          signature: sign(kp.priv, proofMsg("enroll", ch.nonce, ch.bindingSha256)),
        }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as any).id as string;
    };

    const host = await post("/api/v3/remote/hosts", { name: "PC", protocolVersion: 1 }, own);
    const hostKp = keypair();
    const hostDeviceId = await enroll(hostKp,
      { label: "PC", kind: "host", hostId: host.id, publicKey: hostKp.pubB64 }, own);
    const ctrlKp = keypair();
    const ctrlDeviceId = await enroll(ctrlKp,
      { label: "Phone", kind: "controller", publicKey: ctrlKp.pubB64 }, ctrl);

    // Invitation targeted at the controller user; wrong-role and ttl gates.
    const badRole = await app.request(`/api/v3/remote/hosts/${host.id}/invitations`, {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ requestedRole: "custom" }),
    });
    expect(badRole.status).toBe(400);
    const inv = await post(`/api/v3/remote/hosts/${host.id}/invitations`,
      { requestedRole: "moderator", ttlSeconds: 600 }, own);
    expect(inv.token.length).toBeGreaterThan(20);

    // Host-kind device cannot redeem.
    const wrongKind = await app.request("/api/v3/remote/invitations/redeem", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ token: inv.token, deviceId: hostDeviceId }),
    });
    expect(wrongKind.status).toBe(403);

    const redeemed = await post("/api/v3/remote/invitations/redeem",
      { token: inv.token, deviceId: ctrlDeviceId }, ctrl);
    expect(redeemed.status).toBe("pending");
    expect(redeemed.hostId).toBe(host.id);

    // Token is single-use.
    const again = await app.request("/api/v3/remote/invitations/redeem", {
      method: "POST", headers: { ...ctrl, "content-type": "application/json" },
      body: JSON.stringify({ token: inv.token, deviceId: ctrlDeviceId }),
    });
    expect(again.status).toBe(409);

    const requests = ((await (await app.request(`/api/v3/remote/hosts/${host.id}/requests`, { headers: own })).json()) as any);
    expect(requests.items).toHaveLength(1);
    expect(requests.items[0].deviceLabel).toBe("Phone");

    // Approve as observer (override) -> pendingHost grant rev 1.
    const decided = await post(`/api/v3/remote/hosts/${host.id}/requests/${redeemed.requestId}/decision`,
      { decision: "approve", role: "observer" }, own, 200);
    expect(decided.grant.status).toBe("pendingHost");
    const grantId = decided.grant.id as string;

    // Not operational until host confirms: memberships empty.
    const memberships0 = ((await (await app.request(
      `/api/v3/remote/devices/${ctrlDeviceId}/peer-hosts?includeNickname=true`, { headers: ctrl })).json()) as any);
    expect(memberships0.items).toHaveLength(0);

    // Host confirms rev 1 with its device key over a peer-grant challenge.
    const binding = { hostId: host.id, deviceId: hostDeviceId, grantId, revision: 1 };
    const ch = await challenge("peer-grant", binding, own);
    const confirmed = await post("/api/v3/remote/peer-grants/confirm", {
      challengeId: ch.id, binding,
      signature: sign(hostKp.priv, proofMsg("peer-grant", ch.nonce, ch.bindingSha256)),
    }, own, 200);
    expect(confirmed.status).toBe("active");

    const memberships = ((await (await app.request(
      `/api/v3/remote/devices/${ctrlDeviceId}/peer-hosts?includeNickname=true`, { headers: ctrl })).json()) as any);
    expect(memberships.items).toHaveLength(1);
    expect(memberships.items[0].role).toBe("observer");
    expect(memberships.items[0].ownerNickname).toBe("owner");

    const snapshot = ((await (await app.request(
      `/api/v3/remote/hosts/${host.id}/peer-authorizations`, { headers: own })).json()) as any);
    expect(snapshot.hostStatus).toBe("active");
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0].confirmedRevision).toBe(1);

    // Role change bumps revision and un-confirms.
    const upd = await app.request(`/api/v3/remote/hosts/${host.id}/grants/${grantId}`, {
      method: "PATCH", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ role: "moderator", expectedRevision: 1 }),
    });
    expect(upd.status).toBe(200);
    expect(((await upd.json()) as any).revision).toBe(2);
    const memberships2 = ((await (await app.request(
      `/api/v3/remote/devices/${ctrlDeviceId}/peer-hosts`, { headers: ctrl })).json()) as any);
    expect(memberships2.items).toHaveLength(0);

    // Revoke with CAS; second revoke is an idempotent ok.
    const revoke = await post(`/api/v3/remote/hosts/${host.id}/grants/${grantId}/revoke`,
      { expectedRevision: 2 }, own, 200);
    expect(revoke.status).toBe("revoked");
    const revoke2 = await post(`/api/v3/remote/hosts/${host.id}/grants/${grantId}/revoke`,
      { expectedRevision: 99 }, own, 200);
    expect(revoke2.status).toBe("revoked");

    // Deny path on a fresh invitation.
    const inv2 = await post(`/api/v3/remote/hosts/${host.id}/invitations`,
      { requestedRole: "observer" }, own);
    const redeemed2 = await post("/api/v3/remote/invitations/redeem",
      { token: inv2.token, deviceId: ctrlDeviceId }, ctrl);
    const denied = await post(`/api/v3/remote/hosts/${host.id}/requests/${redeemed2.requestId}/decision`,
      { decision: "deny" }, own, 200);
    expect(denied.status).toBe("denied");

    // Sessions list is empty until the relay opens one (next slice).
    const sessions = ((await (await app.request(`/api/v3/remote/hosts/${host.id}/sessions`, { headers: own })).json()) as any);
    expect(sessions.items).toEqual([]);
  });
});
