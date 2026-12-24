import { integrations, parseKey } from "./integrations";
import { adminRead } from "./admin-read";
import { migrateHistory, completeHistory } from "./history";
import { plugins } from "./plugin-catalog";
import { pagination } from "./pages";
import { legacy } from "./legacy";
import { Pool } from "pg";
import { pgReady, migratePg, pgRoutes, pgBudget } from "./postgres";
import { backups } from "./backup";
import { catalog } from "./catalog";
import { library } from "./library";
import { assets } from "./assets";
import { sync, HttpError } from "./workspace";
import { Database } from "bun:sqlite";
import { username } from "better-auth/plugins";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Hono, type MiddlewareHandler } from "hono";
import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { Failure, reject, status, envelope, digest } from "./wire";
import {
  view,
  assign,
  planSchema,
  notifications,
  read,
  readAll,
  throttle,
} from "./store";
export type Env = {
  Variables: { user: { id: string; email: string; name: string }; rid: string };
};
const schema = readFileSync(join(import.meta.dir, "schema.sql"), "utf8");
const tables = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)]
  .map((m) => m[1])
  .concat(["session", "user", "account", "verification"]);
function oldVersion(db: Database) {
  try {
    return (
      !!db
        .query("SELECT 1 FROM bun_schema WHERE hash=?")
        .get(
          "c3f9300d66eb895187793d2fc89d5ac42308f6f3df0db624b9b6db38eeb90f46",
        ) &&
      [
        "session",
        "user",
        "account",
        "verification",
        "cloud_assets",
        "cloud_workspace_cursors",
        "cloud_workspace_records",
        "cloud_workspace_changes",
        "cloud_notifications",
        "cloud_library_documents",
        "cloud_library_versions",
        "cloud_backups",
        "cloud_account_roles",
        "cloud_account_plan",
        "cloud_audit_events",
        "bun_throttle",
      ].every((t) =>
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(t),
      )
    );
  } catch {
    return false;
  }
}
function historyReady(db: Database) {
  const marker = db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bun_history'",
    )
    .get();
  return (
    !marker ||
    (completeHistory(db) &&
      !!db.query("SELECT 1 FROM bun_history WHERE version=22").get())
  );
}
export function ready(db: Database) {
  try {
    return (
      historyReady(db) &&
      tables.every((t) =>
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(t),
      ) &&
      !!db.query("SELECT 1 FROM bun_schema WHERE hash=?").get(digest(schema))
    );
  } catch {
    return false;
  }
}
export async function create(
  db: Database | Pool,
  origin: string,
  secret: string,
  admin?: string,
  dedicatedKey?: string,
) {
  const key = dedicatedKey === undefined ? undefined : parseKey(dedicatedKey);
  if (secret.length < 32) throw Error("Need a dedicated random secret");
  if (!(db instanceof Pool)) {
    db.exec(
      "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL",
    );
    if (
      db.query("SELECT 1 FROM sqlite_master WHERE type='table'").get() &&
      !ready(db) &&
      !oldVersion(db)
    )
      throw Error("Unknown or incomplete experimental database");
  }
  const options = {
    database: db,
    baseURL: origin,
    secret,
    trustedOrigins: [origin],
    emailAndPassword: { enabled: true },
    plugins: [
      username({
        usernameValidator: (s) =>
          /^[a-zA-Z0-9][a-zA-Z0-9_.]{2,29}$/.test(s.trim()),
        usernameNormalization: (s) => s.trim().toLowerCase(),
      }),
    ] as [ReturnType<typeof username>],
    advanced: {
      useSecureCookies: origin.startsWith("https:"),
      disableIPTracking: true,
    },
    telemetry: { enabled: false },
  };
  const authMigration = async () => {
    const migrations = await getMigrations(options);
    await migrations.runMigrations();
  };
  if (db instanceof Pool) await migratePg(db, authMigration);
  else {
    const fresh = !db
      .query("SELECT 1 FROM sqlite_schema WHERE type='table'")
      .get();
    await authMigration();
    db.transaction(() => {
      if (fresh) {
        migrateHistory(db, 22, true);
        db.run("CREATE TABLE bun_history(version INTEGER PRIMARY KEY)");
        db.run("INSERT INTO bun_history VALUES(22)");
      }
      db.exec(schema);
      db.exec("CREATE TABLE IF NOT EXISTS bun_schema(hash TEXT PRIMARY KEY)");
      db.run("DELETE FROM bun_schema");
      db.run("INSERT OR IGNORE INTO bun_schema VALUES(?)", [digest(schema)]);
    }).immediate();
  }
  const auth = betterAuth(options);
  const app = new Hono<Env>();
  app.use(async (c, next) => {
    c.set("rid", crypto.randomUUID());
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    if (origin.startsWith("https:"))
      c.header(
        "Strict-Transport-Security",
        "max-age=63072000; includeSubDomains",
      );
    if (c.req.path.startsWith("/api/v3/")) c.header("x-request-id", c.var.rid);
    if (!c.res.headers.has("cache-control"))
      c.header("cache-control", "no-store");
  });
  app.onError((e, c) => {
    if (e instanceof HttpError) return c.body(null, e.status);
    const code =
      e instanceof Failure
        ? e.code
        : e instanceof z.ZodError ||
            e instanceof SyntaxError ||
            e instanceof URIError
          ? "invalidRequest"
          : "temporaryFailure";
    if (c.req.path.startsWith("/api/v3/"))
      return c.json(envelope(code, c.var.rid), status[code]);
    return c.body(null, code === "temporaryFailure" ? 500 : status[code]);
  });
  app.get("/health/live", (c) => c.body(null, 200));
  app.get("/health/ready", async (c) =>
    c.body(
      null,
      (db instanceof Pool ? await pgReady(db) : ready(db)) ? 200 : 503,
    ),
  );
  app.get("/api/v1/auth/providers", (c) => c.json({ google: false }));
  app.post(
    "/api/v3/integrations/connections/:connection/operations/:operation",
    () => reject("unsupported"),
  );
  const web = join(import.meta.dir, "../crates/cloud-api/web/dist");
  for (const [path, file, mime] of [
    ["/", "index.html", "text/html"],
    ["/desktop/login", "index.html", "text/html"],
    ["/desktop/login.js", "login.js", "text/javascript"],
    ["/desktop/login.css", "login.css", "text/css"],
  ]) {
    const body = readFileSync(join(web, file), "utf8");
    app.get(path, (c) =>
      c.body(body, 200, {
        "content-type": mime + "; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      }),
    );
  }
  if (admin) {
    const index = readFileSync(join(admin, "index.html"), "utf8");
    const assets = join(realpathSync(admin), "assets");
    if (!lstatSync(assets).isDirectory()) throw Error("Missing assets");
    const csp =
      "default-src 'none'; script-src 'self' 'sha256-s183EwDi/ZvUIL8bQcxVOuNRoXsPqlj8tuSYCYP5tgk='; style-src 'self' 'sha256-xkdVNFlc5CUuULQ3WqPWX1DyExQKr2xLsmTWkVJ3Pmg='; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
    for (const path of [
      "/app",
      "/app/*",
      "/login",
      "/logout",
      "/403",
      "/auth/callback",
    ])
      app.get(path, (c) =>
        c.html(index, 200, { "content-security-policy": csp }),
      );
    app.get("/assets/*", async (c) => {
      try {
        const file = realpathSync(
          join(assets, decodeURIComponent(c.req.path.slice(8))),
        );
        if (!file.startsWith(assets + sep) || !lstatSync(file).isFile())
          return c.notFound();
        return new Response(Bun.file(file), {
          headers: { "content-security-policy": csp },
        });
      } catch {
        return c.notFound();
      }
    });
  }
  app.use("/api/*", async (c, next) => {
    if (c.req.header("authorization") !== undefined) reject("unauthorized");
    const from = c.req.header("origin");
    if (
      (from !== undefined || !["GET", "HEAD"].includes(c.req.method)) &&
      from !== origin
    )
      reject("forbidden");
    await next();
  });
  app.get("/api/auth/get-session", (c) => auth.handler(c.req.raw));
  for (const path of [
    "sign-up/email",
    "sign-in/email",
    "sign-in/username",
    "is-username-available",
    "sign-out",
  ]) {
    app.post("/api/auth/" + path, async (c) => {
      if (path !== "sign-out")
        db instanceof Pool
          ? await pgBudget(db, "auth", 10)
          : throttle(db, "auth", 10);
      const response = await auth.handler(c.req.raw);
      return path === "is-username-available" && response.status === 422
        ? c.body(null, 400)
        : response;
    });
  }
  const session: MiddlewareHandler<Env> = async (c, next) => {
    const s = await auth.api.getSession({
      headers: c.req.raw.headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!s) reject("unauthorized");
    c.set("user", s.user);
    await next();
  };
  app.post("/api/auth/username/set", session, async (c) => {
    const input = z
      .strictObject({
        username: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.]{2,29}$/),
      })
      .parse(await c.req.json());
    const username = input.username.toLowerCase();
    try {
      await auth.api.updateUser({
        headers: c.req.raw.headers,
        body: { username },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "status" in error &&
        error.status === "BAD_REQUEST"
      )
        reject();
      throw error;
    }
    return c.json({ username });
  });
  integrations(app, db, session, key);
  adminRead(app, db, session);
  catalog(app, db, session);
  plugins(app, db);
  library(app, db, session);
  pagination(app, db);
  legacy(app, db, session);
  assets(app, db, session);
  backups(app, db, session);
  if (db instanceof Pool) {
    sync(app, db, session, !!key);
    pgRoutes(app, db, session);
    return app;
  }
  app.get("/api/v1/me", session, (c) => {
    const { id, email, name } = c.var.user;
    const roles = db
      .query<{ role: string }, [string]>(
        "SELECT role FROM cloud_account_roles WHERE user_id=? ORDER BY role",
      )
      .all(id)
      .map((r) => r.role);
    return c.json({ id, email, name, roles });
  });
  app.get("/api/v1/me/plan", session, (c) => c.json(view(db, c.var.user.id)));
  app.post("/api/v1/admin/account-plan", session, async (c) => {
    const input = z
      .strictObject({ userId: z.string(), plan: planSchema })
      .parse(await c.req.json());
    assign(db, c.var.user.id, input.userId, input.plan);
    return c.body(null, 204);
  });
  const base = "/api/v1/me/notifications";
  app.get(base, session, (c) =>
    c.json(notifications(db, c.var.user.id, new URL(c.req.url).search)),
  );
  app.post(base + "/read-all", session, (c) =>
    c.json(readAll(db, c.var.user.id)),
  );
  app.post(base + "/:id/read", session, (c) => {
    read(db, c.var.user.id, c.req.param("id")!);
    return c.body(null, 204);
  });
  sync(app, db, session, !!key);

  return app;
}
