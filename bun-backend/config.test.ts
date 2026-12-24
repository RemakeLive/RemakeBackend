import { test, expect } from "bun:test";
import { inspect } from "node:util";
import { analyze, defaults, relays, DatabaseOptions } from "./config";
type Vars = Record<string, string | undefined>;
const cfg = (v: Vars = {}) =>
  analyze({
    DATABASE_URL: "postgres://localhost/cloud",
    APP_ORIGIN: "http://localhost:3000",
    AUTH_SECRET: "s".repeat(32),
    ...v,
  });
test("jwks_policy_default_skips_startup_reload", () => {
  expect(cfg().jwks).toEqual(defaults);
});
test("jwks_policy_maps_env_values", () => {
  const p = cfg({
    GOOGLE_JWKS_REFRESH_SECONDS: "1800",
    GOOGLE_JWKS_MAX_STALE_SECONDS: "7200",
    GOOGLE_JWKS_MIN_RETRY_SECONDS: "30",
  }).jwks;
  expect(p).toEqual({ refresh: 1800, stale: 7200, retry: 30 });
  expect(p).not.toEqual(defaults);
});
test("libsql_urls_select_sqlite_backend_and_require_a_token", () => {
  const DATABASE_URL = "libsql://example-org.turso.io",
    TURSO_AUTH_TOKEN = "token";
  expect(() => cfg({ DATABASE_URL })).toThrow();
  const db = cfg({ DATABASE_URL, TURSO_AUTH_TOKEN }).database;
  expect(db.backend).toBe("sqlite");
  expect(db.token).toBe("token");
  expect(() =>
    cfg({ DATABASE_URL: "libsql://db-example-org.turso.io", TURSO_AUTH_TOKEN }),
  ).not.toThrow();
  for (const url of [
    "libsql://user:secret@example-org.turso.io",
    "libsql://db-example-org.turso.io?authToken=hidden",
  ])
    expect(() => cfg({ DATABASE_URL: url, TURSO_AUTH_TOKEN })).toThrow();
});
test("connect_options_redact_remote_auth_tokens_in_debug_output", () => {
  const db = new DatabaseOptions(
    "libsql://db-example-org.turso.io",
    "test-only-secret-token",
  );
  expect(inspect(db)).toContain("<redacted>");
  expect(inspect(db)).not.toContain("test-only-secret-token");
  expect(JSON.stringify(db)).not.toContain("test-only-secret-token");
});
test("local_development_keeps_loopback_defaults", () => {
  expect(cfg()).toMatchObject({ railway: false, bind: "127.0.0.1:3000" });
  const BIND_ADDR = "127.0.0.1:4000";
  expect(cfg({ BIND_ADDR }).bind).toBe(BIND_ADDR);
  expect(cfg({ BIND_ADDR, PORT: "abc" }).bind).toBe(BIND_ADDR);
  expect(cfg({ APP_ORIGIN: "http://localhost:3000" }).app).toBe(
    "http://localhost:3000",
  );
});
test("local_storage_is_explicit_and_exclusive_with_s3", () => {
  const STORAGE_LOCAL_DIR = "/tmp/cloud-objects";
  expect(cfg({ STORAGE_LOCAL_DIR }).storage).toBe("local");
  for (const v of ["relative", ""])
    expect(() => cfg({ STORAGE_LOCAL_DIR: v })).toThrow();
  expect(() => cfg({ STORAGE_LOCAL_DIR, STORAGE_BUCKET: "bucket" })).toThrow();
});
test("platform_port_and_explicit_bind", () => {
  expect(cfg().bind).toBe("127.0.0.1:3000");
  expect(cfg({ PORT: "8080" }).bind).toBe("0.0.0.0:8080");
  expect(cfg({ PORT: "8080", BIND_ADDR: "127.0.0.1:4000" }).bind).toBe(
    "127.0.0.1:4000",
  );
  for (const PORT of ["0", "abc"]) expect(() => cfg({ PORT })).toThrow();
});
test("railway_rules_bind_port_and_origin", () => {
  const railway = (v: Vars = {}) =>
    cfg({
      DATABASE_URL: "postgres://db.example.com/cloud",
      AUTH_SECRET: "0123456789abcdef".repeat(2),
      APP_ORIGIN: "https://api.example.com",
      RAILWAY_ENVIRONMENT_NAME: "production",
      PORT: "8080",
      ...v,
    });
  expect(railway()).toMatchObject({ railway: true, bind: "0.0.0.0:8080" });
  for (const BIND_ADDR of ["0.0.0.0:8080", "[::]:8080"])
    expect(railway({ BIND_ADDR }).bind).toBe(BIND_ADDR);
  expect(() =>
    railway({
      RAILWAY_ENVIRONMENT_NAME: undefined,
      RAILWAY_PROJECT_ID: "p",
      BIND_ADDR: "127.0.0.1:8080",
    }),
  ).toThrow();
  expect(
    railway({ RAILWAY_ENVIRONMENT_NAME: undefined, RAILWAY_SERVICE_ID: "s" })
      .railway,
  ).toBe(true);
  for (const BIND_ADDR of ["127.0.0.1:8080", "[::1]:8080"]) {
    const check = () => railway({ BIND_ADDR });
    expect(check).toThrow(/loopback.*PORT/);
    try {
      check();
    } catch (e) {
      expect(String(e)).not.toMatch(/postgres:\/\/|0123456789abcdef/);
    }
  }
  expect(() => railway({ PORT: undefined })).toThrow("PORT is required");
  expect(() => railway({ BIND_ADDR: "0.0.0.0:9000" })).toThrow(
    "must equal PORT",
  );
  expect(railway({ APP_ORIGIN: "https://api.example.com" }).app).toBe(
    "https://api.example.com",
  );
  for (const APP_ORIGIN of [
    "http://api.example.com",
    "https://localhost",
    "https://api.localhost",
    "https://127.0.0.1",
    "https://[::1]",
  ])
    expect(() => railway({ APP_ORIGIN })).toThrow();
});
test("sqlite_urls_select_the_embedded_backend", () => {
  expect(cfg().database.backend).toBe("postgres");
  for (const [DATABASE_URL, path] of [
    ["sqlite:cloud.db", "cloud.db"],
    ["sqlite:///tmp/cloud.db", "/tmp/cloud.db"],
  ])
    expect(cfg({ DATABASE_URL }).database).toMatchObject({
      backend: "sqlite",
      path,
    });
  for (const DATABASE_URL of ["sqlite::memory:", "sqlite:cloud.db?mode=rwc"])
    expect(() => cfg({ DATABASE_URL })).toThrow();
});
test("temporary_log_approval_is_explicit_and_disabled_by_default", () => {
  expect(cfg().approval).toBe(false);
  for (const TEMPORARY_LOG_APPROVALS of ["true", "false"])
    expect(cfg({ TEMPORARY_LOG_APPROVALS }).approval).toBe(
      TEMPORARY_LOG_APPROVALS === "true",
    );
  expect(() => cfg({ TEMPORARY_LOG_APPROVALS: "1" })).toThrow();
});
test("validates_origin_and_credentials", () => {
  for (const v of [
    {},
    { CLAMAV_ADDR: "127.0.0.1:3310" },
    { GOOGLE_JWKS_REFRESH_SECONDS: "1800" },
    { TRUSTED_PROXY_CIDRS: "127.0.0.1/32,10.0.0.0/8" },
  ])
    expect(() => cfg(v)).not.toThrow();
  for (const v of [
    { CLAMAV_ADDR: "1.2.3.4:3310" },
    { CLAMAV_ADDR: "localhost:3310" },
    { STORAGE_ENDPOINT: "https://example.com" },
    { APP_ORIGIN: "http://example.com" },
    { APP_ORIGIN: "https://example.com/path" },
    { AUTH_SECRET: "short" },
    { GOOGLE_CLIENT_ID: "id" },
    { GOOGLE_JWKS_REFRESH_SECONDS: "0" },
    {
      GOOGLE_JWKS_MAX_STALE_SECONDS: "3601",
      GOOGLE_JWKS_REFRESH_SECONDS: "3602",
    },
    { GOOGLE_JWKS_MAX_STALE_SECONDS: "86401" },
    { GOOGLE_JWKS_MIN_RETRY_SECONDS: "0" },
    { TRUSTED_PROXY_CIDRS: "not-a-cidr" },
    { TRUSTED_PROXY_CIDRS: "0.0.0.0/0" },
  ])
    expect(() => cfg(v)).toThrow();
});
test("relay_configuration_only_accepts_bounded_operator_https_origins", () => {
  expect(relays()).toEqual([]);
  expect(relays("https://relay.example, https://relay.example/")).toEqual([
    "https://relay.example",
  ]);
  for (const v of [
    "http://relay.example",
    "https://user:password@relay.example",
    "https://relay.example/path",
    "https://relay.example?secret=x",
  ])
    expect(() => relays(v)).toThrow();
});
