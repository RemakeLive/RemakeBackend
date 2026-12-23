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

class FakeWs {
  frames: any[] = [];
  closed = false;
  __relayConn: any;
  send(t: string) { this.frames.push(JSON.parse(t)); }
  close() { this.closed = true; }
  last(type?: string) {
    const f = [...this.frames].reverse().find((x) => !type || x.type === type);
    return f;
  }
}

describe("remote relay over the hub", () => {
  test("auth, ready, command roundtrip, replay, receipts, disconnect cleanup", async () => {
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
    const own = { authorization: `Bearer ${await signup("rown@example.test")}` };
    const ctrl = { authorization: `Bearer ${await signup("rctrl@example.test")}` };
    const stranger = { authorization: `Bearer ${await signup("rstranger@example.test")}` };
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

    const host = await post("/api/v3/remote/hosts", { name: "PC", protocolVersion: 1 }, own);
    const hostKp = keypair();
    const hostDeviceId = await enroll(hostKp,
      { label: "PC", kind: "host", hostId: host.id, publicKey: hostKp.pubB64 }, own);
    const ctrlKp = keypair();
    const ctrlDeviceId = await enroll(ctrlKp,
      { label: "Phone", kind: "controller", publicKey: ctrlKp.pubB64 }, ctrl);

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

    const hostTicket = await issueTicket(hostKp,
      { hostId: host.id, deviceId: hostDeviceId, role: "host" }, own);
    const ctrlTicket = await issueTicket(ctrlKp,
      { hostId: host.id, deviceId: ctrlDeviceId, role: "controller" }, ctrl);

    // Bad ticket is refused and closed.
    const badWs = new FakeWs();
    hub.wsOpen(badWs);
    await hub.wsMessage(badWs, JSON.stringify({ type: "auth", ticket: "bogus" }));
    expect(badWs.last("error")?.code).toBe("ticketInvalid");
    expect(badWs.closed).toBe(true);

    const hostWs = new FakeWs();
    hub.wsOpen(hostWs);
    await hub.wsMessage(hostWs, JSON.stringify({ type: "auth", ticket: hostTicket }));
    expect(hostWs.frames[0]).toEqual({ type: "ready", role: "host", hostId: host.id });
    expect(hostWs.frames[1]).toEqual({ type: "grants.changed" });

    const ctrlWs = new FakeWs();
    hub.wsOpen(ctrlWs);
    await hub.wsMessage(ctrlWs, JSON.stringify({ type: "auth", ticket: ctrlTicket }));
    const ready = ctrlWs.frames[0];
    expect(ready.role).toBe("controller");
    expect(ready.grantRevision).toBe(1);
    expect(typeof ready.sessionId).toBe("string");

    const sessions = ((await (await app.request(`/api/v3/remote/hosts/${host.id}/sessions`, { headers: own })).json()) as any);
    expect(sessions.items).toHaveLength(1);
    expect(sessions.items[0].id).toBe(ready.sessionId);

    const send = async (ws: FakeWs, obj: unknown) => {
      const before = ws.frames.length;
      await hub.wsMessage(ws, JSON.stringify(obj));
      return ws.frames.slice(before);
    };

    // ping/pong
    expect(await send(ctrlWs, { type: "ping" })).toEqual([{ type: "pong" }]);

    // Command roundtrip: accepted -> host envelope -> result -> ack.
    const cmd1 = {
      type: "command", commandId: "cmd-0001", operation: "live.status",
      args: {}, expiresAt: Date.now() + 30_000, policyRevision: 1,
    };
    const replies = await send(ctrlWs, cmd1);
    expect(replies).toEqual([{ type: "command.accepted", commandId: "cmd-0001" }]);
    const envelope = hostWs.last("command");
    expect(envelope.operation).toBe("live.status");
    expect(envelope.policyRevision).toBe(1);
    expect(envelope.sessionId).toBe(ready.sessionId);

    const hostReplies = await send(hostWs, {
      type: "result", commandId: "cmd-0001", status: "completed", result: { fps: 60 },
    });
    expect(hostReplies).toEqual([{ type: "ack", commandId: "cmd-0001", status: "completed" }]);
    expect(ctrlWs.last("result")).toMatchObject({
      type: "result", commandId: "cmd-0001", status: "completed", result: { fps: 60 },
    });

    // Replay: same body -> stored status; different body -> conflict reject.
    expect(await send(ctrlWs, cmd1)).toEqual([
      { type: "command.status", commandId: "cmd-0001", status: "completed" },
    ]);
    const conflict = await send(ctrlWs, { ...cmd1, args: { other: 1 } });
    expect(conflict).toEqual([
      { type: "command.rejected", commandId: "cmd-0001", code: "conflict" },
    ]);

    // Unknown operation is rejected and the receipt is readable over HTTP.
    const unknown = await send(ctrlWs, {
      type: "command", commandId: "cmd-0002", operation: "nope.op",
      args: {}, expiresAt: Date.now() + 30_000, policyRevision: 1,
    });
    expect(unknown).toEqual([
      { type: "command.rejected", commandId: "cmd-0002", code: "unknownOperation" },
    ]);
    const statusRes = ((await (await app.request(
      `/api/v3/remote/hosts/${host.id}/commands/cmd-0002`, { headers: ctrl })).json()) as any);
    expect(statusRes.status).toBe("rejected");
    expect(statusRes.code).toBe("unknownOperation");
    expect((await app.request(
      `/api/v3/remote/hosts/${host.id}/commands/cmd-0002`, { headers: stranger })).status).toBe(404);

    // Draft operation is not admitted for the moderator role.
    const forbidden = await send(ctrlWs, {
      type: "command", commandId: "cmd-0003", operation: "automation.draft.submit",
      args: {}, expiresAt: Date.now() + 30_000, policyRevision: 1,
    });
    expect(forbidden).toEqual([
      { type: "command.rejected", commandId: "cmd-0003", code: "forbidden" },
    ]);

    // In-flight command becomes unknown when the host drops.
    await send(ctrlWs, {
      type: "command", commandId: "cmd-0004", operation: "live.status",
      args: {}, expiresAt: Date.now() + 30_000, policyRevision: 1,
    });
    await hub.wsClose(hostWs);
    expect(ctrlWs.last("result")).toMatchObject({
      commandId: "cmd-0004", status: "unknown", code: "hostDisconnected",
    });

    // Controller disconnect closes its session row.
    await hub.wsClose(ctrlWs);
    const sessionsAfter = ((await (await app.request(`/api/v3/remote/hosts/${host.id}/sessions`, { headers: own })).json()) as any);
    expect(sessionsAfter.items).toEqual([]);
  });
});
