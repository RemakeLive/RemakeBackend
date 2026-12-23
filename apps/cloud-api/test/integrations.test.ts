import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

describe("managed integrations (webhook provider)", () => {
  test("misconfigured without key; connect, signed delivery, dedupe, events, revoke", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const r = await app.request("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "int@example.test", password: "correct horse battery", name: "Int" }),
    });
    const token = ((await r.json()) as any).token as string;
    const auth = { authorization: `Bearer ${token}` };

    const providersOff = ((await (await app.request("/api/v3/integrations/providers")).json()) as any);
    expect(providersOff.providers).toEqual([]);
    const connectOff = await app.request("/api/v3/integrations/webhook/connect", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ label: "hooks" }),
    });
    expect(connectOff.status).toBe(503);

    process.env.AUTH_SECRET = "test-auth-secret-with-more-than-32-chars";
    try {
      const providers = ((await (await app.request("/api/v3/integrations/providers")).json()) as any);
      expect(providers.providers).toHaveLength(1);
      expect(providers.providers[0].id).toBe("webhook");

      const created = await app.request("/api/v3/integrations/webhook/connect", {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ label: "hooks" }),
      });
      expect(created.status).toBe(201);
      const conn = (await created.json()) as any;
      expect(conn.secret).toHaveLength(64);

      const unknown = await app.request("/api/v3/integrations/nope/connect", {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ label: "x" }),
      });
      expect(unknown.status).toBe(501);

      const body = JSON.stringify({ event: "goal", score: 1 });
      const ts = String(Math.floor(Date.now() / 1000));
      const sign = (secret: string, t: string, b: string) =>
        "sha256=" + createHmac("sha256", Buffer.from(secret, "utf8")).update(`${t}.`).update(b).digest("hex");
      const deliver = (headers: Record<string, string>) =>
        app.request(`/api/v3/integrations/webhook/${conn.connectionId}/deliveries`, {
          method: "POST", headers: { "content-type": "application/json", ...headers }, body,
        });

      const bad = await deliver({
        "x-tiktools-timestamp": ts, "x-tiktools-delivery": "d-1",
        "x-tiktools-signature": sign("wrong-secret", ts, body),
      });
      expect(bad.status).toBe(401);

      const ok = await deliver({
        "x-tiktools-timestamp": ts, "x-tiktools-delivery": "d-1",
        "x-tiktools-signature": sign(conn.secret, ts, body),
      });
      expect(ok.status).toBe(202);
      expect(((await ok.json()) as any).duplicate).toBe(false);

      const dup = await deliver({
        "x-tiktools-timestamp": ts, "x-tiktools-delivery": "d-1",
        "x-tiktools-signature": sign(conn.secret, ts, body),
      });
      expect(dup.status).toBe(200);
      expect(((await dup.json()) as any).duplicate).toBe(true);

      const events = ((await (await app.request(
        `/api/v3/integrations/connections/${conn.connectionId}/events`, { headers: auth })).json()) as any);
      expect(events.items).toHaveLength(1);
      expect(events.items[0].payload).toEqual({ event: "goal", score: 1 });

      const op = await app.request(
        `/api/v3/integrations/connections/${conn.connectionId}/operations/op-1`,
        { method: "POST", headers: auth });
      expect(op.status).toBe(501);

      const revoked = await app.request(
        `/api/v3/integrations/connections/${conn.connectionId}`, { method: "DELETE", headers: auth });
      expect(revoked.status).toBe(200);
      const afterRevoke = await deliver({
        "x-tiktools-timestamp": ts, "x-tiktools-delivery": "d-2",
        "x-tiktools-signature": sign(conn.secret, ts, body),
      });
      expect(afterRevoke.status).toBe(401);
    } finally {
      delete process.env.AUTH_SECRET;
    }
  });
});
