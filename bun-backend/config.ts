// Offline reference configuration analysis. Never start a listener or contact a provider here.
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { inspect } from "node:util";
import { z } from "zod";
const invalid = (key: string): never => {
  throw Error("Invalid " + key);
};
function number(value: string, min: number, max: number) {
  if (!/^\d+$/.test(value) || +value < min || +value > max)
    invalid("integer range");
  return +value;
}
const loop = (h: string) => ["localhost", "127.0.0.1", "[::1]"].includes(h);
function socket(s: string) {
  const m = /^(\[[^\]]+\]|[\d.]+):(\d+)$/.exec(s);
  if (!m) return invalid("socket");
  const host = m[1].replace(/^\[|\]$/g, "");
  if (!isIP(host)) invalid("IP");
  return {
    port: number(m[2], 0, 65535),
    local:
      host.startsWith("127.") || new URL("http://" + m[1]).hostname === "[::1]",
  };
}
function origin(s: string, publicOnly: boolean, relay = false) {
  const u = URL.parse(s);
  if (
    !u ||
    !u.hostname ||
    u.username ||
    u.password ||
    /[?#]/.test(s) ||
    u.pathname !== "/" ||
    !(
      u.protocol === "https:" ||
      (!publicOnly && !relay && loop(u.hostname) && u.protocol === "http:")
    )
  )
    return invalid("origin");
  if (
    publicOnly &&
    (loop(u.hostname) ||
      u.hostname.endsWith(".localhost") ||
      /^127\./.test(u.hostname))
  )
    invalid("public origin");
  return u.origin;
}
export function relays(s = "") {
  const urls = new Set<string>();
  for (const v of s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)) {
    if (Buffer.byteLength(v) > 2048) invalid("relay");
    urls.add(origin(v, false, true));
  }
  if (urls.size > 4) invalid("relay count");
  return [...urls];
}
export class DatabaseOptions {
  #token?: string;
  backend: "sqlite" | "postgres";
  path?: string;
  constructor(raw: string, token?: string) {
    if (raw.startsWith("sqlite:")) {
      this.backend = "sqlite";
      try {
        this.path = decodeURIComponent(raw.replace(/^sqlite:(\/\/)?/, ""));
      } catch {
        return invalid("database path");
      }
      if (!this.path.trim() || this.path === ":memory:" || raw.includes("?"))
        invalid("database path");
      return;
    }
    const url = URL.parse(raw);
    if (!url?.hostname) throw Error("Invalid database URL");
    if (["postgres:", "postgresql:"].includes(url.protocol)) {
      this.backend = "postgres";
      return;
    }
    if (
      url.protocol !== "libsql:" ||
      url.username ||
      url.password ||
      /[?#]/.test(raw)
    )
      throw Error("Invalid database URL");
    this.backend = "sqlite";
    if (token?.trim()) this.#token = token;
    if (!this.#token && !loop(url.hostname)) invalid("TURSO_AUTH_TOKEN");
  }
  get token() {
    return this.#token;
  }
  [inspect.custom]() {
    return this.backend + (this.#token ? " <redacted>" : "");
  }
}
export const defaults = { refresh: 3600, stale: 86400, retry: 60 };
export function analyze(e: Record<string, string | undefined>) {
  const railway = [
    "RAILWAY_ENVIRONMENT_NAME",
    "RAILWAY_PROJECT_ID",
    "RAILWAY_SERVICE_ID",
  ].some((k) => e[k]?.trim());
  if (railway && e.PORT === undefined) throw Error("PORT is required");
  const port =
    e.PORT !== undefined && (railway || e.BIND_ADDR === undefined)
      ? number(e.PORT, 1, 65535)
      : undefined;
  const bind = e.BIND_ADDR ?? (port ? "0.0.0.0:" + port : "127.0.0.1:3000"),
    addr = socket(bind);
  if (railway && addr.local)
    throw Error("loopback is invalid for Railway PORT");
  if (railway && port !== addr.port) throw Error("Bind port must equal PORT");
  const app = origin(e.APP_ORIGIN ?? "", railway);
  if (Buffer.byteLength(e.AUTH_SECRET ?? "") < 32) invalid("AUTH_SECRET");
  const database = new DatabaseOptions(
    e.DATABASE_URL ?? "",
    e.TURSO_AUTH_TOKEN,
  );
  if (e.TRUSTED_PROXY_CIDRS !== undefined)
    for (const cidr of e.TRUSTED_PROXY_CIDRS.split(",")) {
      const v = cidr.trim();
      if (
        !z.union([z.cidrv4(), z.cidrv6()]).safeParse(v).success ||
        Number(v.split("/")[1]) === 0
      )
        invalid("CIDR");
    }
  if (e.CLAMAV_ADDR !== undefined && !socket(e.CLAMAV_ADDR).local)
    invalid("CLAMAV_ADDR");
  if (
    (e.GOOGLE_CLIENT_ID !== undefined ||
      e.GOOGLE_CLIENT_SECRET !== undefined) &&
    (!e.GOOGLE_CLIENT_ID?.trim() || !e.GOOGLE_CLIENT_SECRET?.trim())
  )
    invalid("Google configuration");
  const refresh = number(e.GOOGLE_JWKS_REFRESH_SECONDS ?? "3600", 60, 86400),
    stale = number(e.GOOGLE_JWKS_MAX_STALE_SECONDS ?? "86400", refresh, 86400),
    retry = number(e.GOOGLE_JWKS_MIN_RETRY_SECONDS ?? "60", 1, 3600);
  const approval = e.TEMPORARY_LOG_APPROVALS ?? "false";
  if (!["true", "false"].includes(approval)) invalid("temporary log approvals");
  const s3 = ["ENDPOINT", "REGION", "BUCKET", "ACCESS_KEY", "SECRET_KEY"].map(
      (k) => e["STORAGE_" + k],
    ),
    local = e.STORAGE_LOCAL_DIR;
  const remote = s3.some((x) => x !== undefined);
  if (local !== undefined && (!isAbsolute(local) || remote))
    invalid("local storage");
  if (
    remote &&
    (!s3.every((x) => x?.trim()) || URL.parse(s3[0]!)?.protocol !== "https:")
  )
    invalid("S3 settings");
  return {
    railway,
    bind,
    app,
    database,
    storage: local ? "local" : remote ? "s3" : null,
    approval: approval === "true",
    jwks: { refresh, stale, retry },
    relays: relays(e.PEER_RELAY_URLS),
  };
}
if (import.meta.main) {
  try {
    const cfg = analyze(
      z.record(z.string(), z.string()).parse(await Bun.stdin.json()),
    );
    console.log(
      JSON.stringify({
        mode: "offline",
        railway: cfg.railway,
        bind: cfg.bind,
        backend: cfg.database.backend,
        storage: cfg.storage,
        jwks: cfg.jwks,
        relayCount: cfg.relays.length,
        temporaryLogApprovals: cfg.approval,
      }),
    );
  } catch {
    console.error("Invalid reference configuration");
    process.exitCode = 1;
  }
}
