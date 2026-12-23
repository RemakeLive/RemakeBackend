import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { canonical } from "../src/portable";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

function keypair(): { pubB64: string; pubRaw: Buffer; priv: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { pubB64: jwk.x, pubRaw: Buffer.from(jwk.x, "base64url"), priv: privateKey };
}
const sign = (priv: KeyObject, msg: Buffer | string) =>
  cryptoSign(null, typeof msg === "string" ? Buffer.from(msg, "utf8") : msg, priv).toString("base64url");
const proofMsg = (purpose: string, nonce: string, digest: string) =>
  `tiktools.remote.v1\n${purpose}\n${nonce}\n${digest}`;

class FakeWs {
  frames: any[] = [];
  closed = false;
  __relayConn: any;
  send(t: string) { this.frames.push(JSON.parse(t)); }
  close() { this.closed = true; }
  last(type?: string) { return [...this.frames].reverse().find((x) => !type || x.type === type); }
}

describe("remote relay tunnels", () => {
  test("signed open/data/close forwarded with strict sequences", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const hub = (app as any).relayHub;
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      return ((await r.json()) as any).token as string;
    };
    const own = { authorization: `Bearer ${await signup("sowner@example.test")}` };
    const ctrl = { authorization: `Bearer ${await signup("sctrl@example.test")}` };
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
    const issueTicket = async (kp: ReturnType<typeof keypair>, binding: any, headers: any) => {
      const ch = await challenge("ticket", binding, headers);
      return ((await post("/api/v3/remote/tickets", {
        challengeId: ch.id, binding,
        signature: sign(kp.priv, proofMsg("ticket", ch.nonce, ch.bindingSha256)),
      }, headers)) as any).ticket as string;
    };
    const publishPeer = async (kp: ReturnType<typeof keypair>, deviceId: string, headers: any) => {
      const ep = keypair();
      const binding = {
        deviceId, endpointId: ep.pubRaw.toString("hex"),
        addresses: ["203.0.113.7:4000"], relayUrls: [], expectedRevision: 0,
      };
      const digest = createHash("sha256").update(canonical(binding), "utf8").digest("hex");
      const ch = await challenge("peer", binding, headers);
      const msg = proofMsg("peer", ch.nonce, digest);
      await post("/api/v3/remote/peers", {
        challengeId: ch.id, binding,
        signature: sign(kp.priv, msg), endpointSignature: sign(ep.priv, msg),
      }, headers, 200);
      return ep;
    };

    const host = await post("/api/v3/remote/hosts", { name: "PC", protocolVersion: 1 }, own);
    const hostKp = keypair();
    const hostDeviceId = await enroll(hostKp,
      { label: "PC", kind: "host", hostId: host.id, publicKey: hostKp.pubB64 }, own);
    const ctrlKp = keypair();
    const ctrlDeviceId = await enroll(ctrlKp,
      { label: "Phone", kind: "controller", publicKey: ctrlKp.pubB64 }, ctrl);
    const hostEp = await publishPeer(hostKp, hostDeviceId, own);
    const ctrlEp = await publishPeer(ctrlKp, ctrlDeviceId, ctrl);

    const inv = await post(`/api/v3/remote/hosts/${host.id}/invitations`,
      { requestedRole: "moderator" }, own);
    const redeemed = await post("/api/v3/remote/invitations/redeem",
      { token: inv.token, deviceId: ctrlDeviceId }, ctrl);
    const decided = await post(`/api/v3/remote/hosts/${host.id}/requests/${redeemed.requestId}/decision`,
      { decision: "approve" }, own, 200);
    const confirmBinding = { hostId: host.id, deviceId: hostDeviceId, grantId: decided.grant.id, revision: 1 };
    const chConfirm = await challenge("peer-grant", confirmBinding, own);
    await post("/api/v3/remote/peer-grants/confirm", {
      challengeId: chConfirm.id, binding: confirmBinding,
      signature: sign(hostKp.priv, proofMsg("peer-grant", chConfirm.nonce, chConfirm.bindingSha256)),
    }, own, 200);

    const hostWs = new FakeWs();
    hub.wsOpen(hostWs);
    await hub.wsMessage(hostWs, JSON.stringify({
      type: "auth",
      ticket: await issueTicket(hostKp, { hostId: host.id, deviceId: hostDeviceId, role: "host" }, own),
    }));
    const ctrlWs = new FakeWs();
    hub.wsOpen(ctrlWs);
    await hub.wsMessage(ctrlWs, JSON.stringify({
      type: "auth",
      ticket: await issueTicket(ctrlKp, { hostId: host.id, deviceId: ctrlDeviceId, role: "controller" }, ctrl),
    }));
    const sessionId = ctrlWs.frames[0].sessionId as string;
    const tunnelId = crypto.randomUUID();
    const cert = Buffer.from("test-tls-certificate-bytes").toString("base64url");
    const openFrame = (from: "ctrl" | "host") => {
      const context = {
        hostId: host.id, sessionId, hostDeviceId: hostDeviceId,
        fromDeviceId: from === "ctrl" ? ctrlDeviceId : hostDeviceId,
        negotiationId: tunnelId, grantRevision: 1,
      };
      const signedObj = { ...context, certificate: cert };
      const msg = Buffer.concat([
        Buffer.from("tiktools.relay.tls.v1\0", "utf8"),
        Buffer.from(canonical(signedObj), "utf8"),
      ]);
      const ep = from === "ctrl" ? ctrlEp : hostEp;
      return {
        type: "relay.open",
        announcement: { context, certificate: cert, signature: sign(ep.priv, msg) },
      };
    };
    const send = async (ws: FakeWs, obj: unknown) => {
      const before = ws.frames.length;
      await hub.wsMessage(ws, JSON.stringify(obj));
      return ws.frames.slice(before);
    };

    // Data before the tunnel is answered by the host is stale.
    const early = await send(ctrlWs, {
      type: "relay.data", tunnelId, sessionId, sequence: 0, data: "aGVsbG8",
    });
    expect(early).toEqual([{ type: "error", code: "stale", tunnelId }]);

    // Controller opens; host receives the announcement.
    const openReply = await send(ctrlWs, openFrame("ctrl"));
    expect(openReply).toEqual([{ type: "relay.accepted", tunnelId, sequence: null }]);
    const forwardedOpen = hostWs.last("relay.open");
    expect(forwardedOpen.fromEndpointId).toBe(ctrlEp.pubRaw.toString("hex"));
    expect(typeof forwardedOpen.expiresAt).toBe("number");

    // Host answers the tunnel open; controller receives it.
    const hostOpenReply = await send(hostWs, openFrame("host"));
    expect(hostOpenReply).toEqual([{ type: "relay.accepted", tunnelId, sequence: null }]);
    expect(ctrlWs.last("relay.open")?.fromEndpointId).toBe(hostEp.pubRaw.toString("hex"));

    // Data flows both ways with strict per-side sequences.
    const dataReply = await send(ctrlWs, {
      type: "relay.data", tunnelId, sessionId, sequence: 0, data: "aGVsbG8td29ybGQ",
    });
    expect(dataReply).toEqual([{ type: "relay.accepted", tunnelId, sequence: 0 }]);
    expect(hostWs.last("relay.data")).toMatchObject({ sequence: 0, data: "aGVsbG8td29ybGQ" });
    expect(hostWs.last("relay.data")?.fromDeviceId).toBe(ctrlDeviceId);

    const hostDataReply = await send(hostWs, {
      type: "relay.data", tunnelId, sessionId, sequence: 0, data: "cGluZw",
    });
    expect(hostDataReply).toEqual([{ type: "relay.accepted", tunnelId, sequence: 0 }]);
    expect(ctrlWs.last("relay.data")).toMatchObject({ sequence: 0, data: "cGluZw" });

    // Replay of controller sequence 0 is stale.
    const replay = await send(ctrlWs, {
      type: "relay.data", tunnelId, sessionId, sequence: 0, data: "aGVsbG8td29ybGQ",
    });
    expect(replay).toEqual([{ type: "error", code: "stale", tunnelId }]);

    // Bad open signature is forbidden.
    const badOpen = openFrame("ctrl");
    badOpen.announcement.context.negotiationId = crypto.randomUUID();
    const badReply = await send(ctrlWs, badOpen);
    expect(badReply[0]?.code).toBe("forbidden");

    // Close from the controller at its next sequence; tunnel is then stale.
    const closeReply = await send(ctrlWs, {
      type: "relay.close", tunnelId, sessionId, sequence: 1,
    });
    expect(closeReply).toEqual([{ type: "relay.accepted", tunnelId, sequence: 1 }]);
    expect(hostWs.last("relay.close")).toMatchObject({ sequence: 1 });
    const afterClose = await send(ctrlWs, {
      type: "relay.data", tunnelId, sessionId, sequence: 2, data: "aGVsbG8",
    });
    expect(afterClose).toEqual([{ type: "error", code: "stale", tunnelId }]);
  });
});
