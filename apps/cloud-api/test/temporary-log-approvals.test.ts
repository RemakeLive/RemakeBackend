import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

describe("temporary log approvals", () => {
  test("disabled by default 404; enabled flow approves publisher once, wrong code burns attempt", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      const j = (await r.json()) as any;
      return { token: j.token as string, id: j.user.id as string };
    };
    const admin = await signup("tla-admin@example.test");
    const plain = await signup("tla-plain@example.test");
    await client.execute({
      sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?, 'admin')", args: [admin.id],
    });
    const pubId = crypto.randomUUID();
    await client.execute({
      sql: "INSERT INTO cloud_publishers(id,namespace,status,created_at) VALUES(?,?, 'pending', ?)",
      args: [pubId, "acme", new Date().toISOString()],
    });
    const adm = { authorization: `Bearer ${admin.token}` };

    const availOff = ((await (await app.request("/api/v1/admin/temporary-log-approvals", { headers: adm })).json()) as any);
    expect(availOff.enabled).toBe(false);
    const startOff = await app.request("/api/v1/admin/temporary-log-approvals", {
      method: "POST", headers: { ...adm, "content-type": "application/json" },
      body: JSON.stringify({ publisherId: pubId }),
    });
    expect(startOff.status).toBe(404);

    process.env.TEMPORARY_LOG_APPROVALS = "true";
    try {
      const avail = ((await (await app.request("/api/v1/admin/temporary-log-approvals", { headers: adm })).json()) as any);
      expect(avail.enabled).toBe(true);
      const plainAvail = await app.request("/api/v1/admin/temporary-log-approvals", {
        headers: { authorization: `Bearer ${plain.token}` },
      });
      expect(plainAvail.status).toBe(403);

      const started = ((await (await app.request("/api/v1/admin/temporary-log-approvals", {
        method: "POST", headers: { ...adm, "content-type": "application/json" },
        body: JSON.stringify({ publisherId: pubId }),
      })).json()) as any);
      expect(started.expiresIn).toBe(300);
      expect(typeof started.code).toBe("string");

      const wrong = await app.request(`/api/v1/admin/temporary-log-approvals/${started.challengeId}/confirm`, {
        method: "POST", headers: { ...adm, "content-type": "application/json" },
        body: JSON.stringify({ code: started.code === "00000000" ? "11111111" : "00000000" }),
      });
      expect(wrong.status).toBe(403);
      expect(((await wrong.json()) as any).error).toBe("invalid_code");

      const ok = await app.request(`/api/v1/admin/temporary-log-approvals/${started.challengeId}/confirm`, {
        method: "POST", headers: { ...adm, "content-type": "application/json" },
        body: JSON.stringify({ code: started.code }),
      });
      expect(ok.status).toBe(204);

      const again = await app.request(`/api/v1/admin/temporary-log-approvals/${started.challengeId}/confirm`, {
        method: "POST", headers: { ...adm, "content-type": "application/json" },
        body: JSON.stringify({ code: started.code }),
      });
      expect(again.status).toBe(403);
      expect(((await again.json()) as any).error).toBe("expired_or_used");

      const pub = await client.execute({
        sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [pubId],
      });
      expect(String((pub.rows[0] as any).status)).toBe("approved");
      const audit = await client.execute({
        sql: "SELECT count(*) AS n FROM cloud_audit_events WHERE action='publisher.temporary_operator_approved'",
      });
      expect(Number((audit.rows[0] as any).n)).toBe(1);
    } finally {
      delete process.env.TEMPORARY_LOG_APPROVALS;
    }
  });
});
