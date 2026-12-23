import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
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

describe("remote tickets", () => {
  test("controller ticket after grant confirm; host ticket; replay/bad proof/no-grant refused", async () => {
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
    const own = { authorization: `Bearer ${await signup("towner@example.test")}` };
    const ctrl = { authorization: `Bearer ${await signup("tctrl@example.test")}` };
    const stranger = { authorization: `Bearer ${await signup("tstranger@example.test")}` };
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
      return ((await post("/api/v3/remote/devices", {
        challengeId: ch.id, binding: bind,
        signature: sign(kp.priv, proofMsg("enroll", ch.nonce, ch.bindingSha256)),
      }, headers)) as any).id as string;
    };

    const host = await post("/api/v3/remote/hosts", { name: "PC", protocolVersion: 1 }, own);
    const hostKp = keypair();
    const hostDeviceId = await enroll(hostKp,
      { label: "PC", kind: "host", hostId: host.id, publicKey: hostKp.pubB64 }, own);
    const ctrlKp = keypair();
    const ctrlDeviceId = await enroll(ctrlKp,
      { label: "Phone", kind: "controller", publicKey: ctrlKp.pubB64 }, ctrl);
    const strangerKp = keypair();
    const strangerDeviceId = await enroll(strangerKp,
      { label: "Other", kind: "controller", publicKey: strangerKp.pubB64 }, stranger);

    // No grant yet: ticket challenge for the controller is forbidden.
    const ctrlBinding = { hostId: host.id, deviceId: ctrlDeviceId, role: "controller" };
    const noGrant = await app.request("/api/v3/remote/challenges", {
      method: "POST", headers: { ...ctrl, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "ticket", binding: ctrlBinding }),
    });
    expect(noGrant.status).toBe(403);

    // Admit the controller: invite -> redeem -> approve -> host confirm.
    const inv = await post(`/api/v3/remote/hosts/${host.id}/invitations`,
      { requestedRole: "moderator" }, own);
    const redeemed = await post("/api/v3/remote/invitations/redeem",
      { token: inv.token, deviceId: ctrlDeviceId }, ctrl);
    const decided = await post(`/api/v3/remote/hosts/${host.id}/requests/${redeemed.requestId}/decision`,
      { decision: "approve" }, own, 200);
    const grantId = decided.grant.id as string;
    const confirmBinding = { hostId: host.id, deviceId: hostDeviceId, grantId, revision: 1 };
    const chConfirm = await challenge("peer-grant", confirmBinding, own);
    await post("/api/v3/remote/peer-grants/confirm", {
      challengeId: chConfirm.id, binding: confirmBinding,
      signature: sign(hostKp.priv, proofMsg("peer-grant", chConfirm.nonce, chConfirm.bindingSha256)),
    }, own, 200);

    // Controller ticket: challenge + proof -> single-use ticket bound to grant.
    const chTicket = await challenge("ticket", ctrlBinding, ctrl);
    const ticketRes = await post("/api/v3/remote/tickets", {
      challengeId: chTicket.id, binding: ctrlBinding,
      signature: sign(ctrlKp.priv, proofMsg("ticket", chTicket.nonce, chTicket.bindingSha256)),
    }, ctrl);
    expect(ticketRes.role).toBe("controller");
    expect(ticketRes.hostId).toBe(host.id);
    const expectedHash = createHash("sha256").update(ticketRes.ticket, "utf8").digest("hex");
    const row = await client.execute({
      sql: "SELECT grant_id,grant_revision FROM cloud_remote_tickets WHERE token_sha256=?",
      args: [expectedHash],
    });
    expect(String((row.rows[0] as any).grant_id)).toBe(grantId);
    expect(Number((row.rows[0] as any).grant_revision)).toBe(1);

    // Replay of the consumed challenge is expired.
    const replay = await app.request("/api/v3/remote/tickets", {
      method: "POST", headers: { ...ctrl, "content-type": "application/json" },
      body: JSON.stringify({
        challengeId: chTicket.id, binding: ctrlBinding,
        signature: sign(ctrlKp.priv, proofMsg("ticket", chTicket.nonce, chTicket.bindingSha256)),
      }),
    });
    expect(replay.status).toBe(410);

    // Bad proof -> 401.
    const chBad = await challenge("ticket", ctrlBinding, ctrl);
    const badProof = await app.request("/api/v3/remote/tickets", {
      method: "POST", headers: { ...ctrl, "content-type": "application/json" },
      body: JSON.stringify({
        challengeId: chBad.id, binding: ctrlBinding,
        signature: sign(strangerKp.priv, proofMsg("ticket", chBad.nonce, chBad.bindingSha256)),
      }),
    });
    expect(badProof.status).toBe(401);

    // Host ticket binds no grant.
    const hostBinding = { hostId: host.id, deviceId: hostDeviceId, role: "host" };
    const chHost = await challenge("ticket", hostBinding, own);
    const hostTicket = await post("/api/v3/remote/tickets", {
      challengeId: chHost.id, binding: hostBinding,
      signature: sign(hostKp.priv, proofMsg("ticket", chHost.nonce, chHost.bindingSha256)),
    }, own);
    const hostHash = createHash("sha256").update(hostTicket.ticket, "utf8").digest("hex");
    const hostRow = await client.execute({
      sql: "SELECT grant_id FROM cloud_remote_tickets WHERE token_sha256=?", args: [hostHash],
    });
    expect((hostRow.rows[0] as any).grant_id).toBeNull();

    // Stranger device has no grant on this host: challenge forbidden.
    const strangerBinding = { hostId: host.id, deviceId: strangerDeviceId, role: "controller" };
    const strangerChallenge = await app.request("/api/v3/remote/challenges", {
      method: "POST", headers: { ...stranger, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "ticket", binding: strangerBinding }),
    });
    expect(strangerChallenge.status).toBe(403);
  });
});
