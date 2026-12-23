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

describe("admin reads + account + notifications", () => {
  test("overview/publishers/audit counts, providers, blockers, delete account, notifications", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const admin = await signUp(app, "admin@example.test");
    const user = await signUp(app, "user@example.test");
    await client.execute({ sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'admin')", args: [admin.id] });

    const pub = ((await (await app.request("/api/v1/publishers", {
      method: "POST", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ namespace: "acme" }),
    })).json()) as any);

    expect((await app.request("/api/v1/admin/overview", { headers: auth(user.token) })).status).toBe(403);
    const overview = ((await (await app.request("/api/v1/admin/overview", { headers: auth(admin.token) })).json()) as any);
    expect(overview.contractVersion).toBe(1);
    expect(overview.publishers.pending).toBe(1);

    const pubs = ((await (await app.request("/api/v1/admin/publishers?status=pending", { headers: auth(admin.token) })).json()) as any);
    expect(pubs.items.map((i: any) => i.id)).toEqual([pub.id]);
    expect((await app.request("/api/v1/admin/publishers?status=bogus", { headers: auth(admin.token) })).status).toBe(400);

    const audit = ((await (await app.request("/api/v1/admin/audit", { headers: auth(admin.token) })).json()) as any);
    expect(audit.events.some((e: any) => e.action === "publisher.requested")).toBe(true);

    const providers = ((await (await app.request("/api/v1/me/providers", { headers: auth(user.token) })).json()) as any);
    expect(providers).toEqual([{ providerId: "credential", accountId: user.id }]);
    const unlink = await app.request("/api/v1/me/providers/unlink", {
      method: "POST", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ providerId: "credential" }),
    });
    expect(unlink.status).toBe(409);

    const blockers = ((await (await app.request("/api/v1/me/deletion-blockers", { headers: auth(user.token) })).json()) as any);
    expect(blockers.memberships).toHaveLength(1);
    const delBlocked = await app.request("/api/v1/me", {
      method: "DELETE", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ password: "correct horse battery" }),
    });
    expect(delBlocked.status).toBe(409);

    await client.execute({
      sql: "INSERT INTO cloud_notifications(id,user_id,kind,title,body,created_at) VALUES('11111111-1111-4111-8111-111111111111',?,'test','Hi','Body',?)",
      args: [user.id, new Date().toISOString()],
    });
    const notifs = ((await (await app.request("/api/v1/me/notifications", { headers: auth(user.token) })).json()) as any);
    expect(notifs.unread).toBe(1);
    expect((await app.request("/api/v1/me/notifications/11111111-1111-4111-8111-111111111111/read", {
      method: "POST", headers: auth(user.token),
    })).status).toBe(204);
    const all = ((await (await app.request("/api/v1/me/notifications/read-all", {
      method: "POST", headers: auth(user.token),
    })).json()) as any);
    expect(all.updated).toBe(0);

    // Free the blockers, then deletion succeeds with the right password.
    await app.request(`/api/v1/publishers/${pub.id}`, { method: "DELETE", headers: auth(user.token) });
    expect((await app.request("/api/v1/me", {
      method: "DELETE", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ password: "wrong wrong wrong" }),
    })).status).toBe(401);
    expect((await app.request("/api/v1/me", {
      method: "DELETE", headers: { ...auth(user.token), "content-type": "application/json" },
      body: JSON.stringify({ password: "correct horse battery" }),
    })).status).toBe(204);
    expect((await app.request("/api/v1/me", { headers: auth(user.token) })).status).toBe(401);
  });
});
