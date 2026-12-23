import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

describe("packages v3 + plan assignment + leave role", () => {
  test("pin overlay, preflight ready, drift blocks, delete; plan set; leave role", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      const j = (await r.json()) as any;
      return { token: j.token as string, id: j.user.id as string };
    };
    const owner = await signup("pkg@example.test");
    const admin = await signup("admin@example.test");
    await client.execute({
      sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?, 'admin')",
      args: [admin.id],
    });
    await client.execute({
      sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?, 'moderator')",
      args: [owner.id],
    });
    const own = { authorization: `Bearer ${owner.token}` };

    const DOC = {
      title: "Kit overlay",
      behavior: { type: "ranking", rankingId: "weekly" },
      template: "<template><div>R</div></template>",
    };
    const ov = ((await (await app.request("/api/v3/overlays", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ document: DOC }),
    })).json()) as any);
    expect(ov.id).toBeTruthy();

    // Plugin pin without any active generation cannot be created.
    const badPkg = await app.request("/api/v3/packages", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ title: "Kit", items: [{ kind: "plugin", id: "acme.gift", version: "1.0.0", required: true }] }),
    });
    expect(badPkg.status).toBe(404);

    const pkg = await app.request("/api/v3/packages", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ title: "Kit", items: [{ kind: "overlay", id: ov.id, revision: 1, required: true }] }),
    });
    expect(pkg.status).toBe(201);
    const pkgId = ((await pkg.json()) as any).id;

    const list = ((await (await app.request("/api/v3/packages", { headers: own })).json()) as any);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].itemCount).toBe(1);

    const pre = ((await (await app.request(`/api/v3/packages/${pkgId}/preflight`, { headers: own })).json()) as any);
    expect(pre.canApply).toBe(true);
    expect(pre.items[0].status).toBe("ready");
    expect(pre.items[0].activation).toBe("disabledUntilExplicit");

    // Revise the overlay: pin now drifts.
    await app.request(`/api/v3/overlays/${ov.id}/revisions`, {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ document: { ...DOC, title: "Kit overlay v2" }, expectedRevision: 1 }),
    });
    const pre2 = ((await (await app.request(`/api/v3/packages/${pkgId}/preflight`, { headers: own })).json()) as any);
    expect(pre2.canApply).toBe(false);
    expect(pre2.items[0].status).toBe("revisionChanged");
    expect(pre2.blocking).toHaveLength(1);

    expect((await app.request(`/api/v3/packages/${pkgId}`, { method: "DELETE", headers: own })).status).toBe(200);
    expect((await app.request(`/api/v3/packages/${pkgId}`, { headers: own })).status).toBe(404);

    // Admin sets owner plan; plan view reflects it.
    const setPlan = await app.request("/api/v1/admin/account-plan", {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ userId: owner.id, plan: "pro" }),
    });
    expect(setPlan.status).toBe(204);
    const plan = ((await (await app.request("/api/v1/me/plan", { headers: own })).json()) as any);
    expect(plan.plan).toBe("pro");

    // Leave moderator role; unknown role is 404.
    expect((await app.request("/api/v1/me/roles/moderator", { method: "DELETE", headers: own })).status).toBe(204);
    expect((await app.request("/api/v1/me/roles/superuser", { method: "DELETE", headers: own })).status).toBe(404);
    const roles = await client.execute({
      sql: "SELECT role FROM cloud_account_roles WHERE user_id=?", args: [owner.id],
    });
    expect(roles.rows).toHaveLength(0);
  });
});
