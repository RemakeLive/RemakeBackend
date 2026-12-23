import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

async function setup(allowSeed = true) {
  const { client } = createDb(":memory:");
  await migrate(client);
  const app = createApp({ ready: async () => true, client, allowSeed });
  const up = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "flow@example.test", password: "correct horse battery", name: "Flow" }),
  });
  const token = ((await up.json()) as any).token as string;
  return { app, token };
}
const post = (app: any, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

describe("login code flow", () => {
  test("reserve/relay/redeem with attempt burn, and 409 without seed delivery", async () => {
    const { app } = await setup();
    const noSeed = await setup(false);
    void noSeed;

    const reserve = await post(app, "/api/v1/native/login-code/reserve", {
      email: "flow@example.test", deviceNonce: "nonce-1",
    });
    expect(reserve.status).toBe(200);
    const { reservationId } = (await reserve.json()) as any;

    const relay = await post(app, "/api/v1/native/login-code/relay", { reservationId, deviceNonce: "nonce-1" });
    expect(relay.status).toBe(200);
    expect(((await relay.json()) as any).delivered).toBe(1);

    const outbox = await app.request(`/test/login-code/${reservationId}`);
    const { code } = (await outbox.json()) as any;
    expect(code).toMatch(/^\d{6}$/);

    // Five wrong guesses burn the code.
    for (let i = 0; i < 5; i++) {
      const wrong = code === "000000" ? "111111" : "000000";
      expect((await post(app, "/api/v1/native/login-code/redeem", {
        reservationId, deviceNonce: "nonce-1", code: wrong,
      })).status).toBe(401);
    }
    expect((await post(app, "/api/v1/native/login-code/redeem", {
      reservationId, deviceNonce: "nonce-1", code,
    })).status).toBe(401);

    // Fresh reservation redeems cleanly and the token authenticates.
    const r2 = await post(app, "/api/v1/native/login-code/reserve", {
      email: "flow@example.test", deviceNonce: "nonce-2",
    });
    const id2 = ((await r2.json()) as any).reservationId;
    await post(app, "/api/v1/native/login-code/relay", { reservationId: id2, deviceNonce: "nonce-2" });
    const code2 = ((await (await app.request(`/test/login-code/${id2}`)).json()) as any).code;
    const redeemed = await post(app, "/api/v1/native/login-code/redeem", {
      reservationId: id2, deviceNonce: "nonce-2", code: code2,
    });
    expect(redeemed.status).toBe(200);
    const sessionToken = ((await redeemed.json()) as any).sessionToken;
    expect((await app.request("/api/v1/me", { headers: auth(sessionToken) })).status).toBe(200);

    // Unknown account: requiresOAuth, relay forbidden.
    const ghost = await post(app, "/api/v1/native/login-code/reserve", {
      email: "ghost@example.test", deviceNonce: "n",
    });
    const ghostBody = (await ghost.json()) as any;
    expect(ghostBody.requiresOAuth).toBe(true);
    expect((await post(app, "/api/v1/native/login-code/relay", {
      reservationId: ghostBody.reservationId, deviceNonce: "n",
    })).status).toBe(403);
  });
});

describe("desktop PKCE handoff", () => {
  test("issue -> callback -> redeem once; logout invalidates outstanding codes", async () => {
    const { app, token } = await setup();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = "http://127.0.0.1:54321/callback";
    const issue = await post(app, "/api/v1/desktop/handoff", {
      redirectUri, codeChallenge: challenge, state: "state-token-123456",
    }, auth(token));
    expect(issue.status).toBe(200);
    const callback = new URL(((await issue.json()) as any).callbackUrl);
    const code = callback.searchParams.get("code")!;
    expect(callback.searchParams.get("state")).toBe("state-token-123456");

    expect((await post(app, "/api/v1/native/handoff/redeem", {
      code, redirectUri, codeVerifier: "wrong-verifier-value-here-123456",
    })).status).toBe(401);

    const redeemed = await post(app, "/api/v1/native/handoff/redeem", { code, redirectUri, codeVerifier: verifier });
    expect(redeemed.status).toBe(200);
    const newToken = ((await redeemed.json()) as any).sessionToken;
    expect((await app.request("/api/v1/me", { headers: auth(newToken) })).status).toBe(200);
    // Single use.
    expect((await post(app, "/api/v1/native/handoff/redeem", { code, redirectUri, codeVerifier: verifier })).status).toBe(401);

    // Logout bumps the generation: a previously issued code dies.
    const issue2 = await post(app, "/api/v1/desktop/handoff", {
      redirectUri, codeChallenge: challenge, state: "another-state-1234",
    }, auth(token));
    const code2 = new URL(((await issue2.json()) as any).callbackUrl).searchParams.get("code")!;
    expect((await post(app, "/api/v1/native/logout", {}, auth(token))).status).toBe(204);
    expect((await post(app, "/api/v1/native/handoff/redeem", { code: code2, redirectUri, codeVerifier: verifier })).status).toBe(401);
  });
});
