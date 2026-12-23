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

describe("remote RTC signaling", () => {
  test("signed offer/answer/candidates forwarded; bad signature and stale rejected", async () => {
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
    const negotiationId = crypto.randomUUID();
    const sdp = "v=0\r\no=- 1 0 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB\r\n";

    const signalFrame = (from: "ctrl" | "host", rawSignal: any, sequence: number): any => {
      const signal = rawSignal.type === "candidate"
        ? { ...rawSignal, sdpMid: rawSignal.sdpMid ?? null,
            sdpMLineIndex: rawSignal.sdpMLineIndex ?? null,
            usernameFragment: rawSignal.usernameFragment ?? null }
        : rawSignal;
      const signed: Record<string, unknown> = {
        hostId: host.id, sessionId, hostDeviceId: hostDeviceId,
        fromDeviceId: from === "ctrl" ? ctrlDeviceId : hostDeviceId,
        negotiationId, grantRevision: 1, sequence, signal,
      };
      const msg = Buffer.concat([
        Buffer.from("tiktools.webrtc.signal.v1\0", "utf8"),
        Buffer.from(canonical(signed), "utf8"),
      ]);
      const ep = from === "ctrl" ? ctrlEp : hostEp;
      return {
        type: "rtc.signal", negotiationId, sessionId, hostDeviceId, sequence, signal,
        signature: sign(ep.priv, msg),
      };
    };
    const send = async (ws: FakeWs, obj: unknown) => {
      const before = ws.frames.length;
      await hub.wsMessage(ws, JSON.stringify(obj));
      return ws.frames.slice(before);
    };

    // Offer from controller (seq 0).
    const offerReply = await send(ctrlWs, signalFrame("ctrl", { type: "offer", sdp }, 0));
    expect(offerReply).toEqual([{ type: "rtc.accepted", negotiationId, sequence: 0 }]);
    const forwardedOffer = hostWs.last("rtc.signal");
    expect(forwardedOffer.fromEndpointId).toBe(ctrlEp.pubRaw.toString("hex"));
    expect(forwardedOffer.signal).toEqual({ type: "offer", sdp });
    expect(typeof forwardedOffer.expiresAt).toBe("number");

    // Answer from host (seq 0), then host candidate (seq 1).
    const answerReply = await send(hostWs, signalFrame("host", { type: "answer", sdp }, 0));
    expect(answerReply).toEqual([{ type: "rtc.accepted", negotiationId, sequence: 0 }]);
    expect(ctrlWs.last("rtc.signal")?.signal).toEqual({ type: "answer", sdp });
    const candReply = await send(hostWs, signalFrame("host", {
      type: "candidate", candidate: "candidate:1 1 udp 2113930373 203.0.113.7 4000 typ host",
    }, 1));
    expect(candReply).toEqual([{ type: "rtc.accepted", negotiationId, sequence: 1 }]);

    // Controller candidate seq 1 accepted; replaying seq 1 is stale.
    const ctrlCand = signalFrame("ctrl", { type: "candidate", candidate: "candidate:2 1 udp 2113930373 203.0.113.9 4000 typ host" }, 1);
    expect(await send(ctrlWs, ctrlCand)).toEqual([{ type: "rtc.accepted", negotiationId, sequence: 1 }]);
    expect(await send(ctrlWs, ctrlCand)).toEqual([
      { type: "error", code: "stale", negotiationId },
    ]);

    // Bad signature -> forbidden.
    const bad = signalFrame("ctrl", { type: "candidate", candidate: "candidate:3 1 udp 1 203.0.113.9 4000 typ host" }, 2);
    bad.signature = sign(hostEp.priv, Buffer.from("wrong"));
    expect(await send(ctrlWs, bad)).toEqual([{ type: "error", code: "forbidden", negotiationId }]);

    // Offer from the host role is invalid.
    const hostOffer = await send(hostWs, signalFrame("host", { type: "offer", sdp }, 0));
    expect(hostOffer).toEqual([{ type: "error", code: "invalidFrame", negotiationId }]);

    // relay-only mode refuses direct signaling.
    process.env.RTC_RELAY_ONLY = "true";
    try {
      const refused = await send(ctrlWs, signalFrame("ctrl", { type: "endOfCandidates" }, 2));
      expect(refused).toEqual([{ type: "error", code: "directUnavailable", negotiationId }]);
    } finally {
      delete process.env.RTC_RELAY_ONLY;
    }
  });
});
