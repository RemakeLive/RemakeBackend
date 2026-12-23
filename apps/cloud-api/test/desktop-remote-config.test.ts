import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

describe("desktop pages + remote config", () => {
  test("login page/script/style with security headers; peer/rtc config; people search", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      return ((await r.json()) as any).token as string;
    };
    const token = await signup("alice@example.test");
    await signup("alina@example.test");
    await signup("bob@example.test");
    const auth = { authorization: `Bearer ${token}` };

    const page = await app.request("/desktop/login");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("content-type")).toContain("text/html");
    const js = await app.request("/desktop/login.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    const css = await app.request("/desktop/login.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    process.env.PEER_RELAY_URLS = "https://relay.example.test:8443/, https://relay.example.test:8443";
    process.env.RTC_STUN_URLS = "stun:stun.example.test:3478";
    try {
      const peer = ((await (await app.request("/api/v3/remote/peer-config", { headers: auth })).json()) as any);
      expect(peer.alpn).toBe("tiktools/collaboration/1");
      expect(peer.relayUrls).toEqual(["https://relay.example.test:8443"]);
      expect(peer.maxOfflineSeconds).toBe(28800);

      const rtc = ((await (await app.request("/api/v3/remote/rtc-config", { headers: auth })).json()) as any);
      expect(rtc.stunUrls).toEqual(["stun:stun.example.test:3478"]);

      const unauth = await app.request("/api/v3/remote/peer-config");
      expect(unauth.status).toBe(401);
    } finally {
      delete process.env.PEER_RELAY_URLS;
      delete process.env.RTC_STUN_URLS;
    }
    process.env.RTC_STUN_URLS = "turn:stun.example.test:3478";
    try {
      const bad = await app.request("/api/v3/remote/rtc-config", { headers: auth });
      expect(bad.status).toBe(503);
    } finally {
      delete process.env.RTC_STUN_URLS;
    }

    const people = ((await (await app.request("/api/v3/remote/people?q=ali", { headers: auth })).json()) as any);
    expect(people.items).toHaveLength(1);
    expect(people.items[0].nickname).toBe("alina");
    expect(people.items[0].ambiguous).toBe(false);
    expect((await app.request("/api/v3/remote/people?q=al", { headers: auth })).status).toBe(400);
  });
});
