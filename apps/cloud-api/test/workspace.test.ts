import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

async function setup() {
  const { client } = createDb(":memory:");
  await migrate(client);
  const app = createApp({ ready: async () => true, client, allowSeed: true });
  const seed = await app.request("/test/seed-users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 2 }),
  });
  const { users } = (await seed.json()) as { users: { id: string; token: string }[] };
  return { app, users, client };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe("capabilities + native/me", () => {
  test("advertise the exact v2 sync contract and resolve Bearer sessions", async () => {
    const { app, users } = await setup();
    const caps = await app.request("/api/v2/capabilities");
    expect(caps.status).toBe(200);
    const doc = (await caps.json()) as any;
    expect(doc.apiVersion).toBe(2);
    expect(doc.instanceMode).toBe("single");
    expect(doc.sync.collections).toEqual(["plugin-selections", "rule-templates", "profiles", "plugin-settings", "preferences"]);
    expect(doc.sync.writeEpochBarrier).toMatchObject({
      epochPath: "/api/v2/sync/write-epoch",
      barrierPath: "/api/v2/sync/write-barrier",
      header: "X-Workspace-Write-Epoch",
      staleStatus: 412,
      requireEpochPath: "/api/v2/sync/require-write-epoch",
      missingEpochStatus: 428,
    });

    const me = await app.request("/api/v1/native/me", { headers: auth(users[0]!.token) });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).id).toBe(users[0]!.id);
    expect((await app.request("/api/v1/native/me")).status).toBe(401);
    expect((await app.request("/api/v1/native/me", { headers: auth("nope") })).status).toBe(401);
  });
});

describe("write epoch fencing (mirrors real_backend_epoch_contract)", () => {
  test("legacy write, require, stale 428/412, barrier, fenced put/delete, account isolation", async () => {
    const { app, users } = await setup();
    const [first, other] = users as unknown as [{ token: string }, { token: string }];
    const put = (token: string, key: string, value: unknown, headers: Record<string, string> = {}) =>
      app.request(`/api/v2/sync/collections/preferences/${key}`, {
        method: "PUT",
        headers: { ...auth(token), "content-type": "application/json", ...headers },
        body: JSON.stringify(value),
      });
    const del = (token: string, key: string, headers: Record<string, string>) =>
      app.request(`/api/v2/sync/collections/preferences/${key}`, {
        method: "DELETE",
        headers: { ...auth(token), ...headers },
      });

    const epoch0 = await (await app.request("/api/v2/sync/write-epoch", { headers: auth(first.token) })).json() as any;
    expect(epoch0.writeEpoch).toBe("0");
    expect(epoch0.epochRequired).toBe(false);

    const preference = { schemaVersion: 1, theme: "dark" };
    const created = await put(first.token, "desktop", preference, { "if-none-match": "*" });
    expect(created.status).toBe(201);
    const before = (await created.json()) as any;
    expect(before.revision).toBe(1);

    const required = await (await app.request("/api/v2/sync/require-write-epoch", {
      method: "POST", headers: auth(first.token),
    })).json() as any;
    expect(Number(required.writeEpoch)).toBeGreaterThan(0);
    expect(required.epochRequired).toBe(true);

    // Stale legacy write without epoch header -> 428.
    expect((await put(first.token, "desktop", preference, { "if-match": `"${before.revision}"` })).status).toBe(428);
    // Fenced write with the pre-require epoch -> 412.
    expect((await put(first.token, "desktop", preference, {
      "if-none-match": "*", "x-workspace-write-epoch": epoch0.writeEpoch,
    })).status).toBe(412);

    const barrier = await (await app.request("/api/v2/sync/write-barrier", {
      method: "POST", headers: auth(first.token),
    })).json() as any;
    expect(Number(barrier.writeEpoch)).toBeGreaterThan(Number(required.writeEpoch));

    const written = await put(first.token, "desktop", { schemaVersion: 1, theme: "light" }, {
      "if-match": `"${before.revision}"`, "x-workspace-write-epoch": barrier.writeEpoch,
    });
    expect(written.status).toBe(200);
    const writtenBody = (await written.json()) as any;
    expect(writtenBody.revision).toBeGreaterThan(before.revision);

    // Stale-epoch delete -> 412; current-epoch delete works.
    expect((await del(first.token, "desktop", {
      "if-match": `"${writtenBody.revision}"`, "x-workspace-write-epoch": required.writeEpoch,
    })).status).toBe(412);
    const deleted = await del(first.token, "desktop", {
      "if-match": `"${writtenBody.revision}"`, "x-workspace-write-epoch": barrier.writeEpoch,
    });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as any).deleted).toBe(true);

    const otherEpoch = await (await app.request("/api/v2/sync/write-epoch", { headers: auth(other.token) })).json() as any;
    expect(otherEpoch.writeEpoch).toBe("0");
    expect(otherEpoch.epochRequired).toBe(false);
  });
});
