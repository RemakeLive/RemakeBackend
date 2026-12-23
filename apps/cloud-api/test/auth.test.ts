import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

async function setup() {
  const { client } = createDb(":memory:");
  await migrate(client);
  return { app: createApp({ ready: async () => true, client }) };
}
const post = (app: any, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("email/password auth replica", () => {
  test("sign-up issues cookie+token, sign-in verifies, wrong password 401, plan and logout", async () => {
    const { app } = await setup();
    const up = await post(app, "/api/auth/sign-up/email", {
      email: "a@example.test", password: "correct horse battery", name: "A",
    });
    expect(up.status).toBe(200);
    const upBody = (await up.json()) as any;
    expect(upBody.token).toBeTruthy();
    expect(up.headers.get("set-cookie")).toContain("better-auth.session_token=");

    const dup = await post(app, "/api/auth/sign-up/email", {
      email: "a@example.test", password: "correct horse battery",
    });
    expect(dup.status).toBe(422);

    const bad = await post(app, "/api/auth/sign-in/email", { email: "a@example.test", password: "wrong wrong" });
    expect(bad.status).toBe(401);

    const signIn = await post(app, "/api/auth/sign-in/email", {
      email: "a@example.test", password: "correct horse battery",
    });
    expect(signIn.status).toBe(200);
    const token = ((await signIn.json()) as any).token as string;

    const me = await app.request("/api/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).email).toBe("a@example.test");

    const plan = await app.request("/api/v1/native/plan", { headers: { authorization: `Bearer ${token}` } });
    expect(plan.status).toBe(200);
    const planBody = (await plan.json()) as any;
    expect(planBody.plan).toBe("free");
    expect(planBody.limits.maxBackups).toBe(3);

    const out = await post(app, "/api/v1/native/logout", {}, { authorization: `Bearer ${token}` });
    expect(out.status).toBe(204);
    expect((await app.request("/api/v1/me", { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  test("username set + sign-in by username", async () => {
    const { app } = await setup();
    const up = await post(app, "/api/auth/sign-up/email", {
      email: "b@example.test", password: "correct horse battery", name: "B",
    });
    const token = ((await up.json()) as any).token as string;
    const set = await post(app, "/api/auth/username/set", { username: "bee" }, { authorization: `Bearer ${token}` });
    expect(set.status).toBe(200);
    const byName = await post(app, "/api/auth/sign-in/username", { username: "bee", password: "correct horse battery" });
    expect(byName.status).toBe(200);
    expect(((await byName.json()) as any).user.username).toBe("bee");
  });
});
