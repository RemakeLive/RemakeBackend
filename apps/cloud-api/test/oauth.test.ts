import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk: any = publicKey.export({ format: "jwk" });
jwk.kid = "test-key";
jwk.alg = "RS256";
jwk.use = "sig";

let stubNonce = "";
let stubSub = "g123";
let stubAuthTimeOffset = 0;

function idToken(): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = enc({ alg: "RS256", kid: "test-key", typ: "JWT" });
  const claims = enc({
    iss: "https://accounts.google.com", aud: "test-client",
    sub: stubSub, email: "social@example.test",
    nonce: stubNonce, exp: now + 600, iat: now,
    auth_time: now + stubAuthTimeOffset,
  });
  const sig = cryptoSign("RSA-SHA256", Buffer.from(`${header}.${claims}`), privateKey);
  return `${header}.${claims}.${sig.toString("base64url")}`;
}

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/jwks.json") {
      return Response.json({ keys: [jwk] });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = await req.formData();
      const code = String(form.get("code") ?? "");
      if (code === "social-code") {
        return Response.json({ access_token: "at-social", token_type: "Bearer", expires_in: 3600 });
      }
      if (code === "stepup-code" || code === "stale-code" || code === "other-code") {
        return Response.json({ access_token: "at-step", id_token: idToken(), token_type: "Bearer" });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (url.pathname === "/userinfo") {
      return Response.json({ sub: "g123", email: "social@example.test", name: "Social User" });
    }
    return new Response("nope", { status: 404 });
  },
});

const ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_TOKEN_URL",
  "GOOGLE_USERINFO_URL", "GOOGLE_JWKS_URL", "GOOGLE_AUTH_URL"] as const;
function setProviderEnv() {
  const base = `http://127.0.0.1:${provider.port}`;
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_TOKEN_URL = `${base}/token`;
  process.env.GOOGLE_USERINFO_URL = `${base}/userinfo`;
  process.env.GOOGLE_JWKS_URL = `${base}/jwks.json`;
  process.env.GOOGLE_AUTH_URL = `${base}/auth`;
}
function clearProviderEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}
afterAll(() => { provider.stop(true); clearProviderEnv(); });

describe("Google OAuth (social + step-up) against a stub provider", () => {
  test("unconfigured 503, social sign-in creates session+link, step-up mints oauth grant", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });

    const unconfigured = await app.request("/api/auth/sign-in/social", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/" }),
    });
    expect(unconfigured.status).toBe(503);

    setProviderEnv();
    try {
      const start = await app.request("/api/auth/sign-in/social", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "google", callbackURL: "/app" }),
      });
      expect(start.status).toBe(200);
      const startBody = (await start.json()) as any;
      expect(startBody.redirect).toBe(true);
      const authUrl = new URL(startBody.url);
      expect(authUrl.searchParams.get("client_id")).toBe("test-client");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const state = authUrl.searchParams.get("state")!;

      const callback = await app.request(
        `/api/auth/callback/google?code=social-code&state=${state}`, { redirect: "manual" });
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe("/app");
      const cookie = callback.headers.get("set-cookie") ?? "";
      const token = /better-auth\.session_token=([^;]+)/.exec(cookie)?.[1]!;
      expect(token).toBeTruthy();

      const providers = ((await (await app.request("/api/v1/me/providers", {
        headers: { authorization: `Bearer ${token}` },
      })).json()) as any);
      expect(providers).toContainEqual({ providerId: "google", accountId: "g123" });

      // Replay of the consumed social state fails.
      const replay = await app.request(
        `/api/auth/callback/google?code=social-code&state=${state}`, { redirect: "manual" });
      expect(replay.status).toBe(302);
      expect(replay.headers.get("location")).toContain("error=invalid_callback");

      // Step-up: publisher + oauth start + callback mints an oauth grant.
      const pubRes = await app.request("/api/v1/publishers", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ namespace: "acme" }),
      });
      expect(pubRes.status).toBe(201);
      const publisherId = ((await pubRes.json()) as any).id as string;

      const stepStart = await app.request("/api/v1/step-up/oauth/start", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          action: "publisher.key.enroll", publisherId, returnTo: "/app/keys",
        }),
      });
      expect(stepStart.status).toBe(200);
      const stepBody = (await stepStart.json()) as any;
      const stepUrl = new URL(stepBody.authorizationUrl);
      expect(stepUrl.searchParams.get("max_age")).toBe("300");
      expect(stepBody.expiresIn).toBe(600);
      stubNonce = stepUrl.searchParams.get("nonce")!;
      const stepState = stepUrl.searchParams.get("state")!;

      const stepCallback = await app.request(
        `/api/v1/step-up/oauth/callback?code=stepup-code&state=${stepState}`,
        { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
      expect(stepCallback.status).toBe(303);
      const location = stepCallback.headers.get("location") ?? "";
      expect(location.startsWith("/app/keys?stepUpGrant=")).toBe(true);
      const grantId = location.split("stepUpGrant=")[1]!;
      const grant = await client.execute({
        sql: "SELECT method,action FROM cloud_step_up_grants WHERE id=?", args: [grantId],
      });
      expect(String((grant.rows[0] as any).method)).toBe("oauth");
      expect(String((grant.rows[0] as any).action)).toBe("publisher.key.enroll");

      // Stale auth_time is refused with a redirect, not a grant.
      const step2 = await app.request("/api/v1/step-up/oauth/start", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          action: "publisher.key.enroll", publisherId, returnTo: "/app/keys",
        }),
      });
      const step2Url = new URL(((await step2.json()) as any).authorizationUrl);
      stubNonce = step2Url.searchParams.get("nonce")!;
      stubAuthTimeOffset = -3600;
      const staleCallback = await app.request(
        `/api/v1/step-up/oauth/callback?code=stale-code&state=${step2Url.searchParams.get("state")}`,
        { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
      expect(staleCallback.headers.get("location")).toContain("stepUpError=stale_authentication");
      stubAuthTimeOffset = 0;

      // A token for a different subject is an account mismatch.
      const step3 = await app.request("/api/v1/step-up/oauth/start", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          action: "publisher.key.enroll", publisherId, returnTo: "/app/keys",
        }),
      });
      const step3Url = new URL(((await step3.json()) as any).authorizationUrl);
      stubNonce = step3Url.searchParams.get("nonce")!;
      stubSub = "someone-else";
      const mismatch = await app.request(
        `/api/v1/step-up/oauth/callback?code=other-code&state=${step3Url.searchParams.get("state")}`,
        { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
      expect(mismatch.headers.get("location")).toContain("stepUpError=account_mismatch");
      stubSub = "g123";
    } finally {
      clearProviderEnv();
    }
  });
});
