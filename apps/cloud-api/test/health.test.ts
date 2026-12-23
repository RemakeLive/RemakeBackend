import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { parseConfig } from "../src/config";

describe("health", () => {
  test("live returns 200 with no body", async () => {
    const res = await createApp({ ready: async () => false }).request("/health/live");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  test("ready mirrors the dep result", async () => {
    const up = await createApp({ ready: async () => true }).request("/health/ready");
    expect(up.status).toBe(200);
    const down = await createApp({ ready: async () => false }).request("/health/ready");
    expect(down.status).toBe(503);
  });

  test("unknown route returns the v3 error envelope", async () => {
    const res = await createApp({ ready: async () => true }).request("/api/v1/not-migrated-yet");
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("notFound");
    expect(body.messageKey).toBe("api.notFound");
    expect(body.retryable).toBe(false);
    expect(typeof body.requestId).toBe("string");
    expect((body.requestId as string).length).toBeGreaterThan(0);
    expect(res.headers.get("x-request-id")).toBe(body.requestId as string);
  });
});

describe("config", () => {
  test("defaults to loopback:3000 and a local sqlite file without env", () => {
    expect(parseConfig({})).toEqual({
      host: "127.0.0.1",
      port: 3000,
      databaseUrl: "file:cloud.db",
      tursoAuthToken: undefined,
    });
  });

  test("libsql url requires TURSO_AUTH_TOKEN and accepts it when set", () => {
    expect(() => parseConfig({ DATABASE_URL: "libsql://db-org.turso.io" })).toThrow("TURSO_AUTH_TOKEN");
    const cfg = parseConfig({ DATABASE_URL: "libsql://db-org.turso.io", TURSO_AUTH_TOKEN: "t" });
    expect(cfg.tursoAuthToken).toBe("t");
  });

  test("PORT alone binds all interfaces, like the Rust config", () => {
    const cfg = parseConfig({ PORT: "8080" });
    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.port).toBe(8080);
  });

  test("rejects invalid PORT and non-sqlite DATABASE_URL", () => {
    expect(() => parseConfig({ PORT: "abc" })).toThrow("invalid PORT");
    expect(() => parseConfig({ PORT: "0" })).toThrow("invalid PORT");
    expect(() => parseConfig({ DATABASE_URL: "mysql://localhost/db" })).toThrow("DATABASE_URL");
    expect(() => parseConfig({ DATABASE_URL: "postgres://localhost/db" })).toThrow("only Turso/SQLite");
  });
});
