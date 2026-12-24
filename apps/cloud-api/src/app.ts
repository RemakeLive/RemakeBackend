import type { Client } from "@libsql/client";
import { Hono } from "hono";
import { COLLECTIONS, isCollection, OPTIONAL_COLLECTIONS, validKey } from "./portable";
import { StoreError, WorkspaceStore, type Record as WsRecord } from "./workspace-store";
import { LibraryError, LibraryStore, documentValid, validIdentity, type LibraryRecord } from "./library-store";
import { BackupError, BackupStore, libraryView } from "./backup";
import { hashPassword, newSessionToken, verifyPassword, SESSION_COOKIE } from "./auth";
import { bumpGeneration, issueHandoff, redeemHandoff, redeemLoginCode, relayLoginCode, reserveLoginCode, seedOutboxCode } from "./auth-flows";
import { PublishersStore, PublisherError, validNamespace } from "./publishers-store";
import { ModerationError, ModerationStore } from "./moderation-store";
import { LegacyError, LegacySyncStore, allowedCollection, validCollectionKey, validPluginId, validateLegacy } from "./legacy-sync";
import { CredentialBridge, looksLikeJwt, SCOPE_READ, SCOPE_WRITE } from "./sync-credentials";
import { inspect as inspectImage } from "./media";
import { RelayHub } from "./remote-relay";
import { sidecarPubkey, sidecarSign } from "./promote";
import { canonical } from "./portable";
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as verifyEd25519Sig, verify as verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { withTimeout } from "./timeout";

export interface AppDeps {
  ready: () => Promise<boolean>;
  client?: Client;
  /** Enables POST /test/seed-users (mirrors the Rust test fixture sign-up). */
  allowSeed?: boolean;
}

type ErrorKind =
  | { code: "notFound"; status: 404; messageKey: "api.notFound"; retryable: false }
  | { code: "temporaryFailure"; status: 503; messageKey: "api.temporaryFailure"; retryable: true };

const NOT_FOUND: ErrorKind = {
  code: "notFound",
  status: 404,
  messageKey: "api.notFound",
  retryable: false,
};
const TEMPORARY_FAILURE: ErrorKind = {
  code: "temporaryFailure",
  status: 503,
  messageKey: "api.temporaryFailure",
  retryable: true,
};

const STORE_STATUS: Record<StoreError["kind"], number> = {
  badRequest: 400,
  conflict: 409,
  preconditionRequired: 428,
  preconditionFailed: 412,
  insufficientStorage: 507,
  gone: 410,
  invalidData: 500,
  unavailable: 503,
};

/** Canonical non-negative i64 decimal, like the Rust request_epoch parser. */
function parseEpoch(raw: string | null): number | null | undefined {
  if (raw === null) return null;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return undefined;
  const n = BigInt(raw);
  return n <= 9223372036854775807n ? Number(n) : undefined;
}

/**
 * Error envelope matches crates/cloud-api/src/api_error.rs for unknown
 * routes. Workspace store errors mirror axum StatusCode rejections: bare
 * status, empty body — which is what cloud-client maps to SyncError::Http.
 */
export function createApp(deps: AppDeps) {
  const app = new Hono<{ Variables: { requestId: string } }>();
  const store = deps.client ? new WorkspaceStore(deps.client) : null;
  const library = deps.client ? new LibraryStore(deps.client) : null;
  const backups = deps.client ? new BackupStore(deps.client) : null;
  const publishers = deps.client ? new PublishersStore(deps.client) : null;
  const moderation = deps.client ? new ModerationStore(deps.client) : null;
  const legacySync = deps.client ? new LegacySyncStore(deps.client) : null;
  const bridge = new CredentialBridge(process.env.APP_ORIGIN ?? "http://127.0.0.1:3000");
  const relayHub = deps.client ? new RelayHub(deps.client) : null;
  (app as any).relayHub = relayHub;

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    await next();
  });

  app.get("/health/live", (c) => c.body(null, 200));
  app.get("/health/ready", async (c) => {
    const ok = (await withTimeout(deps.ready(), 3000)) === true;
    return c.body(null, ok ? 200 : 503);
  });

  const fail = (c: any, status: number) => c.body(null, status);
  const storeFail = (c: any, e: unknown) =>
    fail(c, e instanceof StoreError ? STORE_STATUS[e.kind] : 503);

  async function authUser(c: any): Promise<string | null> {
    if (!deps.client) return null;
    const header = c.req.header("authorization") ?? "";
    let token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) {
      const cookie = c.req.header("cookie") ?? "";
      for (const part of cookie.split(";")) {
        const [k, v] = part.trim().split("=");
        if (k === SESSION_COOKIE && v) token = decodeURIComponent(v);
      }
    }
    if (!token) return null;
    const r = await deps.client.execute({
      sql: "SELECT user_id FROM sessions WHERE token=?",
      args: [token],
    });
    return r.rows[0] ? String(r.rows[0].user_id) : null;
  }

  const requireUser = async (c: any): Promise<string | null> => {
    const user = await authUser(c);
    if (!user) void fail(c, 401);
    return user;
  };
  const authSession = (c: any): string => {
    const header = c.req.header("authorization") ?? "";
    if (header.startsWith("Bearer ")) return header.slice(7);
    const cookie = c.req.header("cookie") ?? "";
    for (const part of cookie.split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === SESSION_COOKIE && v) return decodeURIComponent(v);
    }
    return "";
  };

  app.get("/api/v2/capabilities", (c) =>
    c.json({
      apiVersion: 2,
      instanceMode: "single",
      userConfigurableRegistries: false,
      catalog: { plugins: "/api/v2/catalog/plugins", documents: "/api/v2/catalog/documents" },
      library: {
        documents: "/api/v2/library/documents",
        kinds: ["template", "profile"],
        independentReview: true,
        fork: { path: "/api/v2/catalog/documents/{id}/fork", method: "POST", provenance: "metadata", available: true },
      },
      sync: {
        basePath: "/api/v2/sync",
        schemaVersion: 2,
        collections: [...COLLECTIONS],
        optionalCollections: [...OPTIONAL_COLLECTIONS],
        maxRecords: 1000,
        maxBytes: 8 * 1024 * 1024,
        maxDocumentBytes: 256 * 1024,
        conflictStatus: 409,
        expiredCursorStatus: 410,
        preconditionsRequired: true,
        writeEpochBarrier: {
          epochPath: "/api/v2/sync/write-epoch",
          barrierPath: "/api/v2/sync/write-barrier",
          header: "X-Workspace-Write-Epoch",
          staleStatus: 412,
          requireEpochPath: "/api/v2/sync/require-write-epoch",
          missingEpochStatus: 428,
        },
      },
      registry: {
        current: "/api/v1/registry/current",
        files: "/api/v1/registry/generations/{generation}/files/{path}",
        independentTrustPinsRequired: true,
      },
      authentication: {
        providers: "/api/v1/auth/providers",
        nativeHandoff: "/api/v1/desktop/handoff",
        nativeRedeem: "/api/v1/native/handoff/redeem",
      },
    }),
  );

  const userRow = async (id: string) => {
    if (!deps.client) return null;
    const r = await deps.client.execute({
      sql: "SELECT id,email,name,username,password_hash FROM users WHERE id=?",
      args: [id],
    });
    return r.rows[0] ?? null;
  };
  const rolesOf = async (id: string): Promise<string[]> => {
    if (!deps.client) return [];
    const r = await deps.client.execute({
      sql: "SELECT role FROM cloud_account_roles WHERE user_id=? ORDER BY role",
      args: [id],
    });
    return r.rows.map((row) => String(row.role));
  };
  const meJson = async (id: string) => {
    const u = await userRow(id);
    return { id, email: String(u?.email ?? ""), name: String(u?.name ?? ""), roles: await rolesOf(id) };
  };

  app.get("/api/v1/native/me", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    return c.json(await meJson(user));
  });

  app.get("/api/v1/me", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    return c.json(await meJson(user));
  });

  app.get("/api/v1/auth/providers", (c) =>
    c.json({
      google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    }),
  );

  const issueSession = async (c: any, userId: string) => {
    const token = newSessionToken();
    await deps.client!.execute({
      sql: "INSERT INTO sessions(token,user_id) VALUES(?,?)",
      args: [token, userId],
    });
    c.header("Set-Cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`);
    return token;
  };
  const authBody = async (c: any, userId: string) => {
    const token = await issueSession(c, userId);
    const u = await userRow(userId);
    return c.json({
      token,
      sessionToken: token,
      user: {
        id: userId,
        email: String(u?.email ?? ""),
        name: String(u?.name ?? ""),
        username: (u?.username as string | null) ?? null,
        emailVerified: true,
      },
    });
  };
  const findByEmail = async (email: string) => {
    const r = await deps.client!.execute({
      sql: "SELECT id,password_hash FROM users WHERE lower(email)=lower(?)",
      args: [email],
    });
    return r.rows[0] ?? null;
  };

  app.post("/api/auth/sign-up/email", async (c) => {
    if (!deps.client) return fail(c, 503);
    const input = await c.req.json().catch(() => null) as { email?: unknown; password?: unknown; name?: unknown } | null;
    const email = typeof input?.email === "string" ? input.email.trim() : "";
    const password = typeof input?.password === "string" ? input.password : "";
    if (!email.includes("@") || password.length < 8) return fail(c, 400);
    if (await findByEmail(email)) {
      return c.json({ message: "User already exists", code: "USER_ALREADY_EXISTS" }, 422);
    }
    const id = crypto.randomUUID();
    await deps.client.execute({
      sql: "INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)",
      args: [id, email, typeof input?.name === "string" && input.name ? input.name : email.split("@")[0], hashPassword(password)],
    });
    return authBody(c, id);
  });


  app.post("/api/auth/sign-in/email", async (c) => {
    if (!deps.client) return fail(c, 503);
    const input = await c.req.json().catch(() => null) as { email?: unknown; password?: unknown } | null;
    const row = typeof input?.email === "string" ? await findByEmail(input.email) : null;
    if (!row || typeof input?.password !== "string" || !verifyPassword(input.password, row.password_hash as string | null)) {
      return c.json({ message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" }, 401);
    }
    return authBody(c, String(row.id));
  });

  app.post("/api/auth/sign-in/username", async (c) => {
    if (!deps.client) return fail(c, 503);
    const input = await c.req.json().catch(() => null) as { username?: unknown; password?: unknown } | null;
    const r = typeof input?.username === "string"
      ? await deps.client.execute({
          sql: "SELECT id,password_hash FROM users WHERE lower(username)=lower(?)",
          args: [input.username],
        })
      : null;
    const row = r?.rows[0] ?? null;
    if (!row || typeof input?.password !== "string" || !verifyPassword(input.password, row.password_hash as string | null)) {
      return c.json({ message: "Invalid username or password", code: "INVALID_USERNAME_OR_PASSWORD" }, 401);
    }
    return authBody(c, String(row.id));
  });

  app.post("/api/auth/username/set", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { username?: unknown } | null;
    const username = typeof input?.username === "string" ? input.username.trim() : "";
    if (!/^[A-Za-z0-9._-]{3,20}$/.test(username)) return fail(c, 400);
    const taken = await deps.client.execute({
      sql: "SELECT 1 FROM users WHERE lower(username)=lower(?) AND id<>? LIMIT 1",
      args: [username, user],
    });
    if (taken.rows[0]) return c.json({ message: "Username already taken", code: "USERNAME_TAKEN" }, 409);
    await deps.client.execute({ sql: "UPDATE users SET username=? WHERE id=?", args: [username, user] });
    return c.json({ success: true });
  });

  const dropSession = async (c: any) => {
    if (!deps.client) return;
    const header = c.req.header("authorization") ?? "";
    let token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) {
      const cookie = c.req.header("cookie") ?? "";
      for (const part of cookie.split(";")) {
        const [k, v] = part.trim().split("=");
        if (k === SESSION_COOKIE && v) token = v;
      }
    }
    if (token) {
      await deps.client.execute({ sql: "DELETE FROM sessions WHERE token=?", args: [token] });
    }
  };

  app.post("/api/auth/sign-out", async (c) => {
    await dropSession(c);
    return c.json({ success: true });
  });

  app.post("/api/v1/native/logout", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    await dropSession(c);
    if (deps.client) await bumpGeneration(deps.client, user);
    return c.body(null, 204);
  });

  app.get("/api/v1/native/plan", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const rec = await deps.client.execute({
      sql: "SELECT count(*) AS n, COALESCE(sum(length(value)),0) AS bytes FROM cloud_workspace_records WHERE user_id=? AND deleted=0",
      args: [user],
    });
    const bak = await deps.client.execute({
      sql: "SELECT count(*) AS n, COALESCE(sum(size_bytes),0) AS bytes FROM cloud_backups WHERE user_id=?",
      args: [user],
    });
    const planRow = await deps.client.execute({
      sql: "SELECT plan FROM users WHERE id=?", args: [user],
    }).catch(() => ({ rows: [] as any[] }));
    return c.json({
      plan: String((planRow.rows[0] as any)?.plan ?? "free"),
      limits: {
        maxRecords: 1000, maxBytes: 8388608, maxChanges: 10000, maxChangeBytes: 16777216,
        maxAssets: 200, maxAssetsBytes: 33554432, maxOverlays: 50,
        maxRevisionsPerOverlay: 100, maxOverlayBytes: 16777216,
        maxBackups: 3, maxBackupBytes: 16777216,
      },
      usage: {
        records: Number(rec.rows[0]?.n ?? 0), recordBytes: Number(rec.rows[0]?.bytes ?? 0),
        assets: 0, assetBytes: 0, overlays: 0, overlayBytes: 0,
        backups: Number(bak.rows[0]?.n ?? 0), backupBytes: Number(bak.rows[0]?.bytes ?? 0),
      },
    });
  });
  app.get("/api/v1/me/plan", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const rec = await deps.client.execute({
      sql: "SELECT count(*) AS n, COALESCE(sum(length(value)),0) AS bytes FROM cloud_workspace_records WHERE user_id=? AND deleted=0",
      args: [user],
    });
    const bak = await deps.client.execute({
      sql: "SELECT count(*) AS n, COALESCE(sum(size_bytes),0) AS bytes FROM cloud_backups WHERE user_id=?",
      args: [user],
    });
    const planRow = await deps.client.execute({
      sql: "SELECT plan FROM users WHERE id=?", args: [user],
    }).catch(() => ({ rows: [] as any[] }));
    return c.json({
      plan: String((planRow.rows[0] as any)?.plan ?? "free"),
      limits: {
        maxRecords: 1000, maxBytes: 8388608, maxChanges: 10000, maxChangeBytes: 16777216,
        maxAssets: 200, maxAssetsBytes: 33554432, maxOverlays: 50,
        maxRevisionsPerOverlay: 100, maxOverlayBytes: 16777216,
        maxBackups: 3, maxBackupBytes: 16777216,
      },
      usage: {
        records: Number(rec.rows[0]?.n ?? 0), recordBytes: Number(rec.rows[0]?.bytes ?? 0),
        assets: 0, assetBytes: 0, overlays: 0, overlayBytes: 0,
        backups: Number(bak.rows[0]?.n ?? 0), backupBytes: Number(bak.rows[0]?.bytes ?? 0),
      },
    });
  });

  const staticMetadataPath = (generation: number, id: string) =>
    `/api/v1/registry/generations/${generation}/files/${shardPath(id)}`;
  const staticCursorEncode = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const staticCursorDecode = (raw: string): any | null => {
    try { return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { return null; }
  };
  // The bounded catalog contract orders versions, targets and ids by ASCII;
  // localeCompare follows the host locale and disagrees with the code-unit
  // continuation predicates, so ordering and pagination must not use it.
  const asciiCompare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const validCatalogTarget = (target: string | null) =>
    target === null || (target.length > 0 && target.length <= 128 && /^[A-Za-z0-9_-]+$/.test(target));
  const staticCatalogEntries = async (generation: number): Promise<any[]> => {
    const config = await generationJson(generation, "config.json");
    const pages = Math.min(64, Math.max(0, Number(config?.catalogPages ?? 0)));
    const entries: any[] = [];
    for (let page = 1; page <= pages; page += 1) {
      const catalog = await generationJson(generation, `catalog/page-${page}.json`);
      if (Array.isArray(catalog?.entries)) entries.push(...catalog.entries);
    }
    return entries.sort((left, right) => asciiCompare(String(left.id), String(right.id)));
  };
  // Signed generation files are immutable: moderation outcomes, yanks,
  // advisories and key revocations that land after publication only exist in
  // the live tables. Overlay them per (version, target) so rechecking an
  // endpoint before installation observes the current state; releases without
  // a live row (seeded or imported generations) keep their signed metadata.
  const liveReleaseOverlay = async (id: string): Promise<Map<string, any>> => {
    const overlay = new Map<string, any>();
    if (!deps.client) return overlay;
    try {
      const result = await deps.client.execute({
        sql: `SELECT r.version, r.target, r.status AS release_status, r.yanked,
          r.advisory_severity, r.advisory_message, r.advisory_url,
          k.status AS key_status, p.status AS publisher_status
          FROM cloud_releases r
          JOIN cloud_publisher_keys k ON k.id = r.publisher_key_id
          JOIN cloud_publishers p ON p.id = r.publisher_id
          WHERE r.plugin_id = ?`,
        args: [id],
      });
      for (const row of result.rows as any[]) {
        overlay.set(`${row.version}|${row.target}`, row);
      }
    } catch {
      // The immutable generation content remains the conservative fallback.
    }
    return overlay;
  };
  const liveAdvisory = (row: any) => row.advisory_severity ? {
    severity: String(row.advisory_severity),
    message: row.advisory_message ?? null,
    url: row.advisory_url ?? null,
  } : null;
  const livePublisherApproved = (row: any) =>
    String(row.release_status) === "review_approved"
      && String(row.key_status) === "approved"
      && String(row.publisher_status) === "approved";
  const staticVersionItems = async (generation: number, id: string, target: string | null): Promise<any[] | null> => {
    const document = await pluginDocument(generation, id);
    if (!document || !Array.isArray(document.releases)) return null;
    const keys = await generationJson(generation, "keys.json");
    const revokedKeys = new Set((Array.isArray(keys?.keys) ? keys.keys : [])
      .filter((key: any) => key?.revoked === true)
      .map((key: any) => String(key?.keyId ?? "")));
    const overlay = await liveReleaseOverlay(id);
    const rows: any[] = [];
    for (const release of document.releases) {
      for (const artifact of Array.isArray(release?.artifacts) ? release.artifacts : []) {
        if (typeof artifact?.target !== "string" || (target !== null && artifact.target !== target && artifact.target !== "any")) continue;
        const live = overlay.get(`${release.version}|${artifact.target}`);
        rows.push({
          version: String(release.version),
          target: String(artifact.target),
          sha256: String(artifact.sha256),
          size: String(Number(artifact.size)),
          yanked: live ? Number(live.yanked) === 1 : release.yanked === true,
          keyRevoked: live
            ? String(live.key_status) === "revoked"
            : typeof artifact.keyId === "string" && revokedKeys.has(artifact.keyId),
          publisherApproved: live ? livePublisherApproved(live) : true,
          advisory: live
            ? liveAdvisory(live)
            : release.advisory && typeof release.advisory === "object" ? {
              severity: String(release.advisory.severity ?? ""),
              message: release.advisory.message ?? null,
              url: release.advisory.url ?? null,
            } : null,
        });
      }
    }
    rows.sort((left, right) => left.version === right.version
      ? asciiCompare(left.target, right.target)
      : asciiCompare(left.version, right.version));
    return rows;
  };

  const generationEntries = async (): Promise<{ generation: number; items: any[] } | null> => {
    if (!publishers) return null;
    const g = await publishers.currentGeneration();
    if (!g) return null;
    const manifest = (await publishers.generationManifest(Number(g.generation))) as any;
    const items = Array.isArray(manifest?.plugins) ? manifest.plugins
      : Array.isArray(manifest?.releases) ? manifest.releases : [];
    return { generation: Number(g.generation), items };
  };
  app.get("/api/v2/catalog/plugins", async (c) => {
    const gen = await generationEntries();
    if (!gen) return c.json({ generation: null, items: [], nextCursor: null });
    const after = c.req.query("after");
    const items = gen.items.filter((i: any) => !after || String(i.id) > after);
    return c.json({ generation: gen.generation, items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null });
  });
  app.get("/api/v2/catalog/plugins/:id", async (c) => {
    const gen = await generationEntries();
    if (!gen) return fail(c, 404);
    const mine = gen.items.filter((i: any) => i.id === c.req.param("id"));
    if (!mine.length) return fail(c, 404);
    return c.json({ id: c.req.param("id"), generation: gen.generation, versions: mine });
  });
  app.get("/api/v2/catalog/plugins/:id/version-pages", async (c) => {
    const id = c.req.param("id");
    const valid = id.length >= 2 && id.length <= 128 && /^[a-z]/.test(id) && /^[a-z0-9._-]+$/.test(id.slice(1));
    if (!valid) return fail(c, 400);
    const target = c.req.query("target") ?? null;
    if (!validCatalogTarget(target)) return fail(c, 400);
    const generationRaw = c.req.query("generation");
    const generation = generationRaw === undefined ? await activeRegistryGeneration() : Number(generationRaw);
    if (!Number.isSafeInteger(generation) || generation === null || generation < 1 || String(generation) !== String(generationRaw ?? generation)) return fail(c, 400);
    let after: { version: string; target: string } | null = null;
    const cursorRaw = c.req.query("cursor");
    if (cursorRaw !== undefined) {
      const cursor = staticCursorDecode(cursorRaw);
      if (!cursor || cursor.kind !== "versions" || Number(cursor.generation) !== generation || cursor.id !== id || (cursor.target ?? null) !== target) return fail(c, 400);
      if (typeof cursor.version !== "string" || typeof cursor.last_target !== "string") return fail(c, 400);
      after = { version: cursor.version, target: cursor.last_target };
    }
    const rows = await staticVersionItems(generation, id, target);
    if (!rows) return fail(c, 404);
    const filtered = rows.filter((row) => after === null || row.version > after.version || (row.version === after.version && row.target > after.target));
    // The advertised bounded-catalog contract limits pages to 512 KiB, not
    // only to 50 rows: advisories can carry long messages and URLs, so rows
    // accumulate against the serialized byte budget (with a reserve for the
    // envelope and cursor) before the row cap applies.
    const MAX_PAGE_BYTES = 512 * 1024;
    const ENVELOPE_RESERVE = 2048;
    const page: any[] = [];
    let bytes = 0;
    for (const row of filtered) {
      if (page.length >= 50) break;
      const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
      if (bytes + rowBytes > MAX_PAGE_BYTES - ENVELOPE_RESERVE) {
        if (page.length === 0) return fail(c, 413);
        break;
      }
      bytes += rowBytes;
      page.push(row);
    }
    if (!page.length && after === null) return fail(c, 404);
    const more = filtered.length > page.length;
    const last = page[page.length - 1];
    return c.json({
      generation: String(generation),
      id,
      metadataPath: staticMetadataPath(generation, id),
      items: page,
      nextCursor: more && last ? staticCursorEncode({ kind: "versions", generation, id, target, version: last.version, last_target: last.target }) : null,
    });
  });
  app.get("/api/v2/catalog/plugin-summaries", async (c) => {
    const generationRaw = c.req.query("generation");
    const generation = generationRaw === undefined ? await activeRegistryGeneration() : Number(generationRaw);
    // No published generation is an empty registry, not an invalid request:
    // the bounded-discovery contract documents the null-generation empty page.
    if (generationRaw === undefined && generation === null) {
      return c.json({ generation: null, items: [], nextCursor: null });
    }
    if (!Number.isSafeInteger(generation) || generation === null || generation < 1 || String(generation) !== String(generationRaw ?? generation)) return fail(c, 400);
    const target = c.req.query("target") ?? null;
    if (!validCatalogTarget(target)) return fail(c, 400);
    const q = c.req.query("q");
    if (q !== undefined && q.length > 100) return fail(c, 400);
    let after: string | null = null;
    const cursorRaw = c.req.query("cursor");
    if (cursorRaw !== undefined) {
      const cursor = staticCursorDecode(cursorRaw);
      if (!cursor || cursor.kind !== "summary" || Number(cursor.generation) !== generation || (cursor.q ?? null) !== (q ?? null) || (cursor.target ?? null) !== target || typeof cursor.last !== "string") return fail(c, 400);
      after = cursor.last;
    }
    const entries = await staticCatalogEntries(generation);
    const rows: any[] = [];
    for (const entry of entries) {
      // Only the page budget plus one continuation probe is ever hydrated;
      // scanning the remaining inventory on every page is quadratic work.
      if (rows.length > 50) break;
      const id = typeof entry?.id === "string" ? entry.id : "";
      if (!id || (after !== null && id <= after)) continue;
      if (q && !id.includes(q.toLowerCase())) continue;
      const versions = await staticVersionItems(generation, id, target);
      if (target !== null && !versions?.length) continue;
      // The client recomputes the latest stable version from the version
      // rows it can actually install for its target — in page order, the
      // first stable row that is neither yanked, key-revoked nor publisher
      // unapproved — so the summary derives from the same rows rather than
      // copying a catalog-wide latest that may not match the target.
      let latestStableVersion: string | null = null;
      for (const row of versions ?? []) {
        if (!row.yanked && !row.keyRevoked && row.publisherApproved && !row.version.includes("-")) {
          latestStableVersion = row.version;
          break;
        }
      }
      rows.push({
        id,
        metadataPath: staticMetadataPath(generation, id),
        latestStableVersion,
      });
    }
    const page = rows.slice(0, 50);
    const more = rows.length > page.length;
    const last = page[page.length - 1];
    return c.json({
      generation: String(generation),
      items: page,
      nextCursor: more && last ? staticCursorEncode({ kind: "summary", generation, q: q ?? null, target, last: last.id }) : null,
    });
  });
  app.get("/api/v2/catalog/pagination-capabilities", (c) =>
    c.json({
      schemaVersion: 1,
      summaryPath: "/api/v2/catalog/plugin-summaries",
      versionPagePath: "/api/v2/catalog/plugins/{id}/version-pages",
      maxItems: 50,
      maxBytes: 512 * 1024,
      versionOrder: "ascii-version-target",
    }),
  );

  if (deps.allowSeed) {
    app.post("/test/seed-users", async (c) => {
      if (!deps.client) return fail(c, 503);
      const body = (await c.req.json().catch(() => ({}))) as { count?: number; moderators?: number };
      const count = Math.min(Math.max(body.count ?? 2, 1), 10);
      const users = [];
      for (let i = 0; i < count; i++) {
        const id = crypto.randomUUID();
        const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
        await deps.client.execute({ sql: "INSERT INTO users(id,email,name) VALUES(?,?,?)", args: [id, `${id}@example.test`, "E2E Test"] });
        await deps.client.execute({ sql: "INSERT INTO sessions(token,user_id) VALUES(?,?)", args: [token, id] });
        if (i < (body.moderators ?? 0)) {
          await deps.client.execute({
            sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'moderator') ON CONFLICT DO NOTHING",
            args: [id],
          });
        }
        users.push({ id, token });
      }
      return c.json({ users });
    });
  }

  const epochJson = (epoch: number, required?: boolean) =>
    required === undefined
      ? { writeEpoch: String(epoch) }
      : { writeEpoch: String(epoch), epochRequired: required };

  app.get("/api/v2/sync/write-epoch", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    try {
      const { epoch, required } = await store.writeEpoch(user);
      return c.json(epochJson(epoch, required));
    } catch (e) { return storeFail(c, e); }
  });

  app.post("/api/v2/sync/write-barrier", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    try {
      return c.json(epochJson(await store.advanceEpoch(user, false)));
    } catch (e) { return storeFail(c, e); }
  });

  app.post("/api/v2/sync/require-write-epoch", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    try {
      return c.json(epochJson(await store.advanceEpoch(user, true), true));
    } catch (e) { return storeFail(c, e); }
  });

  app.get("/api/v2/sync/head", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    try { return c.json({ cursor: await store.head(user) }); }
    catch (e) { return storeFail(c, e); }
  });

  app.get("/api/v2/sync/changes", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    const raw = c.req.query("cursor");
    const cursor = raw === undefined ? 0 : Number(raw);
    if (!Number.isInteger(cursor) || cursor < 0) return fail(c, 400);
    try {
      const page = await store.changes(user, cursor);
      return c.json({ changes: page.changes, cursor: page.cursor, has_more: page.hasMore });
    } catch (e) { return storeFail(c, e); }
  });

  app.get("/api/v2/sync/export", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    try {
      const snap = await store.snapshot(user);
      return c.json({ schemaVersion: 2, cursor: snap.cursor, records: snap.records });
    } catch (e) { return storeFail(c, e); }
  });

  app.get("/api/v2/sync/collections/:collection", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    const collection = c.req.param("collection");
    if (!isCollection(collection)) return fail(c, 400);
    const after = c.req.query("after");
    if (after !== undefined && !validKey(collection, after)) return fail(c, 400);
    try {
      const page = await store.list(user, collection, after ?? null);
      return c.json({ records: page.records, nextAfter: page.nextAfter });
    } catch (e) { return storeFail(c, e); }
  });

  const precondition = (c: any): { expected: number | null } | { status: number } => {
    const ifMatch = c.req.header("if-match");
    const ifNone = c.req.header("if-none-match");
    if (ifMatch === undefined && ifNone === undefined) return { status: 428 };
    if (ifNone !== undefined && ifNone === "*" && ifMatch === undefined) return { expected: null };
    if (ifMatch !== undefined && ifNone === undefined) {
      const m = /^"([1-9]\d*)"$/.exec(ifMatch);
      if (m) return { expected: Number(m[1]) };
    }
    return { status: 400 };
  };

  const recordResponse = (c: any, status: number, record: WsRecord) => {
    c.header("ETag", `"${record.revision}"`);
    return c.json(record, status as any);
  };

  app.get("/api/v2/sync/collections/:collection/:key", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    const { collection, key } = c.req.param();
    if (!validKey(collection, key)) return fail(c, 400);
    try {
      const record = await store.get(user, collection, key);
      if (!record) return fail(c, 404);
      return recordResponse(c, 200, record);
    } catch (e) { return storeFail(c, e); }
  });

  app.put("/api/v2/sync/collections/:collection/:key", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    const { collection, key } = c.req.param();
    if (!validKey(collection, key)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    const epoch = parseEpoch(c.req.header("x-workspace-write-epoch") ?? null);
    if (epoch === undefined) return fail(c, 400);
    let value: unknown;
    try { value = await c.req.json(); } catch { return fail(c, 400); }
    try {
      const out = await store.mutate(user, collection, key, value, pre.expected, epoch);
      return recordResponse(c, out.created ? 201 : 200, out.record);
    } catch (e) { return storeFail(c, e); }
  });

  app.delete("/api/v2/sync/collections/:collection/:key", async (c) => {
    const user = await requireUser(c);
    if (!user || !store) return fail(c, user ? 503 : 401);
    const { collection, key } = c.req.param();
    if (!validKey(collection, key)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    if (pre.expected === null) return fail(c, 400);
    const epoch = parseEpoch(c.req.header("x-workspace-write-epoch") ?? null);
    if (epoch === undefined) return fail(c, 400);
    try {
      const out = await store.mutate(user, collection, key, null, pre.expected, epoch);
      return recordResponse(c, out.created ? 201 : 200, out.record);
    } catch (e) { return storeFail(c, e); }
  });


  const LIB_STATUS: Record<LibraryError["kind"], number> = {
    notFound: 404, unauthorized: 401, forbidden: 403, conflict: 409,
    badRequest: 400, insufficientStorage: 507, corruptIdentity: 503,
    payloadTooLarge: 413, database: 500,
  };
  const libFail = (c: any, e: unknown) =>
    fail(c, e instanceof LibraryError ? LIB_STATUS[e.kind] : 503);
  const view = (record: LibraryRecord, content: boolean): Record<string, unknown> => {
    if (!validIdentity(record.kind, record.sha256, record.document)) {
      throw new LibraryError("corruptIdentity");
    }
    return libraryView(record, content);
  };
  const checkPage = (c: any) => {
    const kind = c.req.query("kind");
    const q = c.req.query("q");
    if ((kind !== undefined && kind !== "template" && kind !== "profile") ||
        (q !== undefined && q.length > 100)) return false;
    return true;
  };
  const pageArgs = (c: any) => ({ after: c.req.query("after") ?? null, kind: c.req.query("kind") ?? null, q: c.req.query("q") ?? null });
  const listing = (rows: LibraryRecord[], key: "id" | "revision") => {
    const items = rows.slice(0, 50).map((r) => view(r, false));
    const next = rows.length > 50 && items.length ? items[items.length - 1]![key] : null;
    return { items, nextCursor: next };
  };
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  app.post("/api/v2/library/documents", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { kind?: unknown; document?: unknown } | null;
    if (!input || typeof input.kind !== "string" || !documentValid(input.kind, input.document)) return fail(c, 400);
    try {
      const created = await library.create(user, input.kind, input.document);
      c.header("ETag", '"1"');
      return c.json({ id: created.id, revision: 1, status: "draft" }, 201);
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/library/documents", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!checkPage(c)) return fail(c, 400);
    try { return c.json(listing(await library.listOwned(user, pageArgs(c)), "id")); }
    catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/library/documents/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) return fail(c, 404);
    try {
      const record = await library.getOwned(user, id);
      c.header("ETag", `"${record.revision}"`);
      return c.json(view(record, true));
    } catch (e) { return libFail(c, e); }
  });

  app.put("/api/v2/library/documents/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    if (pre.expected === null) return fail(c, 400);
    const input = await c.req.json().catch(() => null) as { document?: unknown } | null;
    if (!input || input.document === undefined) return fail(c, 400);
    try {
      const updated = await library.update(user, c.req.param("id"), pre.expected, input.document);
      c.header("ETag", `"${updated.revision}"`);
      return c.json({ id: c.req.param("id"), revision: updated.revision, status: "draft" });
    } catch (e) { return libFail(c, e); }
  });

  app.delete("/api/v2/library/documents/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    if (pre.expected === null) return fail(c, 400);
    try {
      await library.delete(user, c.req.param("id"), pre.expected);
      return c.body(null, 204);
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/library/documents/:id/versions", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const afterRaw = c.req.query("after");
    const after = afterRaw === undefined ? 0 : Number(afterRaw);
    if (!Number.isInteger(after) || after < 0) return fail(c, 400);
    try {
      if (!(await library.owned(user, c.req.param("id")))) return fail(c, 404);
      return c.json(listing(await library.versions(user, c.req.param("id"), after), "revision"));
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/library/documents/:id/versions/:revision", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const revision = Number(c.req.param("revision"));
    if (!Number.isInteger(revision)) return fail(c, 404);
    try {
      const record = await library.version(user, c.req.param("id"), revision);
      c.header("ETag", `"${revision}"`);
      return c.json(view(record, true));
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v2/library/documents/:id/versions/:revision/submit", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    try {
      await library.submit(user, c.req.param("id"), Number(c.req.param("revision")));
      return c.body(null, 204);
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v2/library/documents/:id/versions/:revision/withdraw", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { reason?: unknown } | null;
    if (!input || typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.length > 500) return fail(c, 400);
    try {
      await library.withdraw(user, c.req.param("id"), Number(c.req.param("revision")), input.reason, false);
      return c.body(null, 204);
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/catalog/documents", async (c) => {
    if (!library) return fail(c, 503);
    if (!checkPage(c)) return fail(c, 400);
    try { return c.json(listing(await library.catalog(pageArgs(c)), "id")); }
    catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/catalog/documents/:id", async (c) => {
    if (!library) return fail(c, 503);
    try {
      const record = await library.published(c.req.param("id"));
      c.header("ETag", `"${record.revision}"`);
      return c.json(view(record, true));
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/catalog/documents/:id/versions/:revision", async (c) => {
    if (!library) return fail(c, 503);
    try {
      const record = await library.publishedVersion(c.req.param("id"), Number(c.req.param("revision")));
      c.header("ETag", `"${record.revision}"`);
      return c.json(view(record, true));
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v2/catalog/documents/:id/fork", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const raw = await c.req.text();
    let revision: number | null = null;
    if (raw.trim() !== "" && raw.trim() !== "null") {
      const parsed = JSON.parse(raw) as { revision?: unknown } | null;
      if (parsed?.revision !== undefined) {
        if (typeof parsed.revision !== "number" || parsed.revision < 1) return fail(c, 400);
        revision = parsed.revision;
      }
    }
    try {
      const fork = await library.fork(user, c.req.param("id"), revision);
      c.header("ETag", '"1"');
      return c.json({ id: fork.id, revision: 1, status: "draft", forkOf: { documentId: c.req.param("id"), revision: fork.forkOfRevision } }, 201);
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/moderation/documents", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!checkPage(c)) return fail(c, 400);
    try {
      const rows = await library.queue(user, pageArgs(c));
      const more = rows.length > 50;
      const items = rows.slice(0, 50).map((r) => view(r, true));
      return c.json({ items, nextCursor: more && items.length ? items[items.length - 1]!.id : null });
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v2/moderation/documents/:id/versions/:revision/decision", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { decision?: unknown; reason?: unknown } | null;
    if (!input || (input.decision !== "approve" && input.decision !== "reject") ||
        typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.length > 500) return fail(c, 400);
    try {
      await library.decide(user, c.req.param("id"), Number(c.req.param("revision")), input.decision === "approve", input.reason);
      return c.body(null, 204);
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v2/moderation/documents/:id/versions/:revision/withdraw", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { reason?: unknown } | null;
    if (!input || typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.length > 500) return fail(c, 400);
    try {
      await library.withdraw(user, c.req.param("id"), Number(c.req.param("revision")), input.reason, true);
      return c.body(null, 204);
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/me/export", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !store) return fail(c, user ? 503 : 401);
    try {
      const rows = await library.exportAll(user);
      const snap = await store.snapshot(user);
      return c.json({
        schemaVersion: 2,
        account: {},
        workspaceSync: { schemaVersion: 2, cursor: snap.cursor, records: snap.records },
        library: { items: rows.map((r) => view(r, true)) },
      });
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v2/me/backup", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups || !store || !library) return fail(c, user ? 503 : 401);
    try {
      return c.json(await backups.buildManifest(user, store, () => library.exportAll(user), async () => (await legacySync!.snapshot(user)).records));
    } catch (e) { return e instanceof BackupError ? fail(c, e.status) : libFail(c, e); }
  });

  const applyRestoreRoute = async (c: any, getManifest: () => Promise<unknown>) => {
    const user = await requireUser(c);
    if (!user || !backups) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { mode?: unknown; dryRun?: unknown } | null;
    const mode = input?.mode === "merge" ? "merge" : "replace";
    const dryRun = input?.dryRun === true;
    try {
      return c.json(await backups.applyRestore(user, await getManifest(), mode, dryRun));
    } catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  };

  app.post("/api/v2/me/restore", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { manifest?: unknown; mode?: unknown; dryRun?: unknown } | null;
    if (!input || input.manifest === undefined) return fail(c, 400);
    try {
      return c.json(await backups.applyRestore(user, input.manifest, input.mode === "merge" ? "merge" : "replace", input.dryRun === true));
    } catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  });

  app.get("/api/v2/me/backups", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups) return fail(c, user ? 503 : 401);
    try { return c.json({ items: await backups.list(user) }); }
    catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  });

  app.post("/api/v2/me/backups", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups || !store || !library) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { name?: unknown; manifest?: unknown } | null;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (!name || [...name].length > 120) return fail(c, 400);
    try {
      let manifest: Record<string, unknown>;
      if (input?.manifest !== undefined) {
        await backups.applyRestore(user, input.manifest, "replace", true);
        const src = input.manifest as Record<string, unknown>;
        manifest = {};
        for (const k of ["schemaVersion", "createdAt", "legacySync", "workspaceSync", "library", "mediaLibrary", "assets"]) {
          if (k in src) manifest[k] = src[k];
        }
      } else {
        manifest = await backups.buildManifest(user, store, () => library.exportAll(user), async () => (await legacySync!.snapshot(user)).records);
      }
      const size = new TextEncoder().encode(JSON.stringify(manifest)).length;
      const usage = await backups.usage(user);
      if (usage.count >= 3 || usage.totalBytes + size > 16 * 1024 * 1024 || size > 64 * 1024 * 1024) return fail(c, 413);
      return c.json(await backups.insert(user, name, manifest, size), 201);
    } catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  });

  app.get("/api/v2/me/backups/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return fail(c, 400);
    try { return c.json(await backups.manifest(user, c.req.param("id"))); }
    catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  });

  app.delete("/api/v2/me/backups/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !backups) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return fail(c, 400);
    try {
      await backups.delete(user, c.req.param("id"));
      return c.json({ deleted: true });
    } catch (e) { return e instanceof BackupError ? fail(c, e.status) : fail(c, 503); }
  });

  app.post("/api/v2/me/backups/:id/restore", async (c) => {
    if (!UUID_RE.test(c.req.param("id"))) return fail(c, 400);
    return applyRestoreRoute(c, async () => {
      const user = await requireUser(c);
      return backups!.manifest(user!, c.req.param("id"));
    });
  });


  // --- Native login-code and desktop handoff (login_code.rs / desktop.rs) ---
  const flowResult = (c: any, r: { status: number; body?: Record<string, unknown> }) =>
    r.body ? c.json(r.body, r.status as any) : fail(c, r.status);

  app.post("/api/v1/native/login-code/reserve", async (c) => {
    if (!deps.client) return fail(c, 503);
    return flowResult(c, await reserveLoginCode(deps.client, await c.req.json().catch(() => ({}))));
  });
  app.post("/api/v1/native/login-code/relay", async (c) => {
    if (!deps.client) return fail(c, 503);
    return flowResult(c, await relayLoginCode(deps.client, await c.req.json().catch(() => ({})), deps.allowSeed === true));
  });
  app.post("/api/v1/native/login-code/redeem", async (c) => {
    if (!deps.client) return fail(c, 503);
    return flowResult(c, await redeemLoginCode(deps.client, await c.req.json().catch(() => ({}))));
  });
  if (deps.allowSeed) {
    app.get("/test/login-code/:reservationId", async (c) => {
      if (!deps.client) return fail(c, 503);
      const code = await seedOutboxCode(deps.client, c.req.param("reservationId"));
      if (!code) return fail(c, 404);
      return c.json({ code });
    });
  }
  app.post("/api/v1/desktop/handoff", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    return flowResult(c, await issueHandoff(deps.client, user, await c.req.json().catch(() => ({}))));
  });
  app.post("/api/v1/native/handoff/redeem", async (c) => {
    if (!deps.client) return fail(c, 503);
    return flowResult(c, await redeemHandoff(deps.client, await c.req.json().catch(() => ({}))));
  });

  // --- Unified catalog v3 over published library documents ---
  const v3fail = (c: any, status: number, code: string, messageKey: string, retryable = false) =>
    c.json({ code, requestId: c.get("requestId"), messageKey, retryable }, status);
  const v3Invalid = (c: any) => v3fail(c, 400, "invalidRequest", "api.invalidRequest");
  const v3NotFound = (c: any) => v3fail(c, 404, "notFound", "api.notFound");
  const docItem = (r: LibraryRecord) => ({
    identity: { kind: r.kind, id: r.id },
    presentation: {
      title: r.title,
      summary: typeof (r.document as any)?.description === "string" ? (r.document as any).description : null,
      publisher: null,
      authors: [],
      categories: [],
      tags: [],
    },
    media: { iconAssetId: null },
    compatibility: { targets: [], engine: null, homepage: null },
    releaseRef: { type: "documentRevision", revision: r.revision, sha256: r.sha256 },
    publication: { status: r.status },
    hasScript: false,
    requirements: { dependencies: {} },
  });
  const KINDS_V3 = ["plugin", "profile", "template", "overlay"] as const;
  const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");
  const unb64url = (s: string) => Buffer.from(s, "base64url").toString("utf8");

  const shardPath = (id: string) => {
    const chars = [...id];
    const pad = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => chars[start + i] ?? "_").join("");
    const second = pad(2, 4);
    return second === ".." ? `index/${id}.json` : `index/${pad(0, 2)}/${second}/${id}.json`;
  };
  const generationJson = async (generation: number, path: string): Promise<any | null> => {
    if (!publishers) return null;
    const bytes = await publishers.generationFile(generation, path);
    if (!bytes) return null;
    try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
  };
  const activeRegistryGeneration = async (): Promise<number | null> => {
    if (!publishers) return null;
    const generation = await publishers.currentGeneration();
    return generation ? Number(generation.generation) : null;
  };
  // Semantic-version precedence: numeric core components, prerelease
  // identifiers by the specification rules, build metadata ignored. Equal
  // precedence falls back to ASCII so the order stays total and deterministic.
  const compareVersions = (left: string, right: string) => {
    const parse = (version: string) => {
      const noBuild = version.split("+")[0];
      const dash = noBuild.indexOf("-");
      const core = dash === -1 ? noBuild : noBuild.slice(0, dash);
      const pre = dash === -1 ? [] : noBuild.slice(dash + 1).split(".");
      return { nums: core.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : 0)), pre };
    };
    const a = parse(left);
    const b = parse(right);
    for (let i = 0; i < 3; i += 1) {
      const diff = (a.nums[i] ?? 0) - (b.nums[i] ?? 0);
      if (diff !== 0) return diff;
    }
    if (a.pre.length === 0 && b.pre.length === 0) return asciiCompare(left, right);
    if (a.pre.length === 0) return 1;
    if (b.pre.length === 0) return -1;
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
      const x = a.pre[i];
      const y = b.pre[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      const xNumeric = /^\d+$/.test(x);
      const yNumeric = /^\d+$/.test(y);
      if (xNumeric && yNumeric) {
        const diff = Number(x) - Number(y);
        if (diff !== 0) return diff;
        continue;
      }
      if (xNumeric) return -1;
      if (yNumeric) return 1;
      if (x !== y) return x < y ? -1 : 1;
    }
    return asciiCompare(left, right);
  };
  const pluginDocument = async (generation: number, id: string) => generationJson(generation, shardPath(id));
  const matchingArtifacts = (release: any, target: string | null) => {
    const artifacts = Array.isArray(release?.artifacts) ? release.artifacts : [];
    if (!target) return artifacts;
    return artifacts.filter((artifact: any) => artifact?.target === target || artifact?.target === "any");
  };
  const pluginItem = async (generation: number, id: string, target: string | null): Promise<Record<string, unknown> | null> => {
    const document = await pluginDocument(generation, id);
    if (!document || !Array.isArray(document.releases)) return null;
    if (target !== null && !document.releases.some((release: any) => matchingArtifacts(release, target).length > 0)) return null;
    // Installation eligibility follows the live moderation state, not the
    // immutable signed metadata: a release yanked or whose key was revoked
    // after publication must not be selected as the installation reference.
    const overlay = await liveReleaseOverlay(id);
    const liveYanked = (release: any) => {
      const rows = matchingArtifacts(release, target)
        .map((artifact: any) => overlay.get(`${release.version}|${artifact.target}`))
        .filter((row: any) => row !== undefined);
      if (!rows.length) return release?.yanked === true;
      return rows.every((row: any) => Number(row.yanked) === 1);
    };
    const releases = document.releases
      .filter((release: any) => !liveYanked(release) && matchingArtifacts(release, target).length > 0)
      .sort((left: any, right: any) => compareVersions(String(right.version), String(left.version)));
    const stable = releases.find((release: any) => !String(release.version).includes("-"));
    const representative = stable ?? releases[0] ?? null;
    const allTargets = [...new Set(document.releases.flatMap((release: any) =>
      (Array.isArray(release?.artifacts) ? release.artifacts : []).map((artifact: any) => artifact?.target).filter((value: unknown) => typeof value === "string"),
    ))] as string[];
    const artifacts = representative ? matchingArtifacts(representative, target) : [];
    const artifact = artifacts.find((entry: any) => entry?.target === target) ?? artifacts.find((entry: any) => entry?.target === "any") ?? artifacts[0] ?? null;
    const advisory = representative?.advisory && typeof representative.advisory === "object" ? {
      severity: representative.advisory.severity ?? null,
      message: representative.advisory.message ?? null,
      url: representative.advisory.url ?? null,
    } : null;
    return {
      identity: { kind: "plugin", id },
      presentation: {
        title: typeof document.name === "string" ? document.name : id,
        summary: typeof document.description === "string" ? document.description : null,
        publisher: typeof document.publisher === "string" ? document.publisher : null,
        authors: [],
        categories: Array.isArray(document.categories) ? document.categories : [],
        tags: Array.isArray(document.tags) ? document.tags : [],
      },
      media: { iconAssetId: null },
      compatibility: {
        targets: allTargets,
        engine: representative?.engines?.tiktools ?? null,
        homepage: document.homepage ?? null,
      },
      releaseRef: representative && artifact ? {
        type: "pluginRelease",
        generation,
        version: String(representative.version),
        target: String(artifact.target),
        sha256: String(artifact.sha256),
        size: Number(artifact.size),
      } : null,
      publication: {
        status: representative ? "published" : "notInstallable",
        yanked: representative ? liveYanked(representative) : false,
        keyRevoked: representative && artifact
          ? (() => {
            const live = overlay.get(`${representative.version}|${artifact.target}`);
            return live ? String(live.key_status) === "revoked" : false;
          })()
          : false,
        publisherApproved: representative && artifact
          ? (() => {
            const live = overlay.get(`${representative.version}|${artifact.target}`);
            return live ? livePublisherApproved(live) : true;
          })()
          : true,
        advisory: representative && artifact && overlay.get(`${representative.version}|${artifact.target}`)
          ? liveAdvisory(overlay.get(`${representative.version}|${artifact.target}`))
          : advisory,
      },
      requirements: { dependencies: representative?.dependencies && typeof representative.dependencies === "object" ? representative.dependencies : {} },
    };
  };
  const pluginCatalogItems = async (generation: number, after: string | null, q: string, target: string | null, needed: number = 51): Promise<Record<string, unknown>[]> => {
    const config = await generationJson(generation, "config.json");
    const pages = Math.min(64, Math.max(0, Number(config?.catalogPages ?? 0)));
    const entries: any[] = [];
    for (let page = 1; page <= pages; page += 1) {
      const catalog = await generationJson(generation, `catalog/page-${page}.json`);
      if (Array.isArray(catalog?.entries)) entries.push(...catalog.entries);
    }
    const needle = q.toLowerCase();
    const items: Record<string, unknown>[] = [];
    for (const entry of entries) {
      const id = typeof entry?.id === "string" ? entry.id : "";
      if (!id || (after !== null && id <= after)) continue;
      const searchable = [entry.id, entry.name, entry.publisher, entry.description, ...(Array.isArray(entry.tags) ? entry.tags : []), ...(Array.isArray(entry.categories) ? entry.categories : [])]
        .filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
      if (needle && !searchable.includes(needle)) continue;
      // Each hydration is a separate generation-file read; once the caller's
      // page budget plus its continuation probe is filled, the remaining
      // inventory is never read.
      if (items.length >= needed) break;
      const item = await pluginItem(generation, id, target);
      if (item) items.push(item);
    }
    return items;
  };

  app.get("/api/v3/catalog/items", async (c) => {
    if (!library) return fail(c, 503);
    const qRaw = c.req.query("q") ?? "";
    const q = qRaw.trim();
    if ([...q].length > 100 || [...q].some((ch) => ch < " ")) return v3Invalid(c);
    const kindRaw = c.req.query("kind");
    const kinds = kindRaw === undefined || kindRaw === "" ? [...KINDS_V3] : [kindRaw];
    if (kinds.some((k) => !(KINDS_V3 as readonly string[]).includes(k))) return v3Invalid(c);
    const target = c.req.query("target") ?? null;
    if (target !== null && (target.length === 0 || target.length > 128 || !/^[A-Za-z0-9_-]+$/.test(target))) return v3Invalid(c);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return v3Invalid(c);
    const generation = await activeRegistryGeneration();
    let rank = 0;
    let afterId: string | null = null;
    const cursorRaw = c.req.query("cursor");
    if (cursorRaw !== undefined) {
      try {
        const cur = JSON.parse(unb64url(cursorRaw)) as any;
        if (cur.q !== q || (cur.kind ?? null) !== (kindRaw ?? null) || (cur.target ?? null) !== target) return v3Invalid(c);
        if ((cur.gen ?? null) !== generation) return v3fail(c, 410, "expired", "api.expired");
        rank = Number(cur.rank); afterId = String(cur.id);
      } catch { return v3Invalid(c); }
    }
    const collected: { rank: number; item: Record<string, unknown> }[] = [];
    try {
      // Ranks mirror the production catalog: plugin=0, profile=1, template=2, overlay=3.
      for (const [r, kind] of [[0, "plugin"], [1, "profile"], [2, "template"]] as const) {
        if (r < rank || !kinds.includes(kind) || collected.length >= limit + 1) continue;
        const after = r === rank ? afterId : null;
        if (kind === "plugin") {
          if (generation !== null) {
            for (const item of await pluginCatalogItems(generation, after, q, target, limit + 1 - collected.length)) {
              if (collected.length >= limit + 1) break;
              collected.push({ rank: r, item });
            }
          }
          continue;
        }
        const rows = await library.catalog({ after, kind, q: q || null });
        for (const row of rows.slice(0, 51)) {
          if (collected.length >= limit + 1) break;
          collected.push({ rank: r, item: docItem(row) });
        }
      }
    } catch (e) { return libFail(c, e); }
    const more = collected.length > limit;
    const page = collected.slice(0, limit);
    let nextCursor: string | null = null;
    if (more && page.length) {
      const last = page[page.length - 1]!;
      nextCursor = b64url(JSON.stringify({ v: 1, gen: generation, q, kind: kindRaw ?? null, target, rank: last.rank, id: (last.item.identity as any).id }));
    }
    return c.json({
      dataState: generation === null ? "noActiveGeneration" : "ready",
      generation,
      items: page.map((p) => p.item),
      nextCursor,
    });
  });

  app.get("/api/v3/catalog/items/:kind/:id", async (c) => {
    if (!library) return fail(c, 503);
    const kind = c.req.param("kind");
    const id = c.req.param("id");
    if (kind !== "plugin" && kind !== "template" && kind !== "profile") return v3Invalid(c);
    if (!id || id.length > 128 || !/^[A-Za-z0-9._-]+$/.test(id)) return v3Invalid(c);
    const target = c.req.query("target") ?? null;
    if (target !== null && (target.length === 0 || target.length > 128 || !/^[A-Za-z0-9_-]+$/.test(target))) return v3Invalid(c);
    try {
      if (kind === "plugin") {
        const generation = await activeRegistryGeneration();
        const item = generation === null ? null : await pluginItem(generation, id, target);
        return item ? c.json(item) : v3NotFound(c);
      }
      const record = await library.published(id);
      if (record.kind !== kind) return v3NotFound(c);
      return c.json(docItem(record));
    } catch (e) { return libFail(c, e); }
  });

  app.post("/api/v3/catalog/items/resolve", async (c) => {
    if (!library) return fail(c, 503);
    const input = await c.req.json().catch(() => null) as { items?: unknown } | null;
    if (!input || !Array.isArray(input.items) || input.items.length === 0 || input.items.length > 50) return v3Invalid(c);
    const found: unknown[] = [];
    const missing: unknown[] = [];
    for (const ref of input.items) {
      const r = ref as { kind?: unknown; id?: unknown };
      let hit: Record<string, unknown> | null = null;
      if (typeof r.kind === "string" && typeof r.id === "string" && (r.kind === "template" || r.kind === "profile" || r.kind === "plugin")) {
        try {
          if (r.kind === "plugin") {
            const generation = await activeRegistryGeneration();
            hit = generation === null ? null : await pluginItem(generation, r.id, null);
          } else {
            const record = await library.published(r.id);
            if (record.kind === r.kind) hit = docItem(record);
          }
        } catch { hit = null; }
      }
      if (hit) found.push(hit); else missing.push(ref);
    }
    return c.json({ apiVersion: 3, items: found, missing });
  });

  app.get("/api/v3/library/items", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const kind = c.req.query("kind");
    if (kind !== undefined && !["template", "profile", "overlay", "package"].includes(kind)) return v3Invalid(c);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return v3Invalid(c);
    try {
      const rows = await library.listOwned(user, { after: c.req.query("cursor") ?? null, kind: kind ?? null, q: c.req.query("q") ?? null });
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      return c.json({ items: page.map((r) => docItem(r)), nextCursor: more && page.length ? page[page.length - 1]!.id : null });
    } catch (e) { return libFail(c, e); }
  });

  app.get("/api/v3/library/items/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return v3Invalid(c);
    try {
      return c.json({ apiVersion: 3, item: docItem(await library.getOwned(user, c.req.param("id"))) });
    } catch (e) { return libFail(c, e); }
  });


  // --- Publishers, keys, uploads, releases, registry (v1) ---
  const PUB_STATUS: Record<PublisherError["kind"], number> = {
    unauthorized: 401, notFound: 404, forbidden: 403, conflict: 409,
    tooManyRequests: 429, insufficientStorage: 507, badRequest: 400,
    gone: 410, stepUpRequired: 403, stepUpExpired: 403, database: 500,
  };
  const pubFail = (c: any, e: unknown) =>
    fail(c, e instanceof PublisherError ? PUB_STATUS[e.kind] : 503);
  const keyFail = (c: any, e: unknown) => {
    if (e instanceof PublisherError) {
      if (e.kind === "stepUpRequired") return c.json({ error: "step_up_required" }, 403);
      if (e.kind === "stepUpExpired") return c.json({ error: "step_up_expired" }, 403);
      const code: Record<string, string> = { notFound: "not_found", forbidden: "forbidden", conflict: "conflict", tooManyRequests: "rate_limited", badRequest: "invalid_request" }; const codeName = code[e.kind];
      return codeName ? c.json({ error: codeName }, PUB_STATUS[e.kind]) : fail(c, PUB_STATUS[e.kind]);
    }
    return fail(c, 503);
  };

  app.post("/api/v1/step-up/password", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers || !deps.client) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as any;
    const action = input?.action;
    if ((action !== "publisher.key.enroll" && action !== "publisher.key.approve") ||
        typeof input?.publisherId !== "string" || typeof input?.password !== "string" ||
        input.password.length === 0 || input.password.length > 1024) {
      return c.json({ error: "invalid_target" }, 400);
    }
    const pub = await deps.client.execute({ sql: "SELECT id FROM cloud_publishers WHERE id=?", args: [input.publisherId] });
    if (!pub.rows[0]) return c.json({ error: "unknown_publisher" }, 404);
    const u = await deps.client.execute({
      sql: "SELECT password_hash FROM users WHERE id=?", args: [user],
    });
    if (!u.rows[0]?.password_hash) return c.json({ error: "password_unavailable" }, 403);
    if (!verifyPassword(input.password, String(u.rows[0].password_hash))) {
      return c.json({ error: "invalid_credentials" }, 401);
    }
    const grantId = await publishers.mintGrant(user, authSession(c), action, input.publisherId, input.keyId ?? null);
    return c.json({ grantId, expiresIn: 300 });
  });

  app.post("/api/v1/publishers", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { namespace?: unknown } | null;
    if (typeof input?.namespace !== "string" || !validNamespace(input.namespace)) return fail(c, 400);
    try { return c.json(await publishers.createPending(user, input.namespace), 201); }
    catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/publishers", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.listForUser(user)); }
    catch (e) { return pubFail(c, e); }
  });

  app.delete("/api/v1/publishers/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.deleteUnused(user, c.req.param("id")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/publishers/:id/members", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.members(user, c.req.param("id"))); }
    catch (e) { return pubFail(c, e); }
  });

  app.put("/api/v1/publishers/:id/members/:userId", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { role?: unknown } | null;
    const target = c.req.param("userId");
    if (!["admin", "publisher", "viewer"].includes(input?.role as string) || !target || target.length > 256) return fail(c, 400);
    try { await publishers.setMember(user, c.req.param("id"), target, input!.role as string); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.delete("/api/v1/publishers/:id/members/:userId", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.removeMember(user, c.req.param("id"), c.req.param("userId")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.delete("/api/v1/publishers/:id/membership", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.leave(user, c.req.param("id")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.post("/api/v1/publishers/:id/transfer", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { recipientUserId?: unknown } | null;
    const recipient = typeof input?.recipientUserId === "string" ? input.recipientUserId : "";
    if (!recipient || recipient.length > 256 || recipient === user) return fail(c, 400);
    try { return c.json(await publishers.offerTransfer(user, c.req.param("id"), recipient), 201); }
    catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/publishers/:id/transfer", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.currentTransfer(user, c.req.param("id"))); }
    catch (e) { return pubFail(c, e); }
  });

  app.delete("/api/v1/publishers/:id/transfer", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.cancelTransfer(user, c.req.param("id")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.post("/api/v1/publishers/:id/transfer/:transferId/accept", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.acceptTransfer(user, c.req.param("id"), c.req.param("transferId")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.post("/api/v1/admin/publishers/:id/approve", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.approvePublisher(user, c.req.param("id")); return c.body(null, 204); }
    catch (e) { return pubFail(c, e); }
  });

  app.post("/api/v1/publishers/:id/keys/challenges", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { stepUpGrant?: unknown } | null;
    if (typeof input?.stepUpGrant !== "string") return fail(c, 400);
    try {
      const ch = await publishers.createChallenge(user, authSession(c), c.req.param("id"), input.stepUpGrant);
      return c.json({ challengeId: ch.challengeId, nonce: ch.nonce, expiresIn: ch.expiresIn });
    } catch (e) { return keyFail(c, e); }
  });

  app.post("/api/v1/publishers/:id/keys", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as any;
    if (!input || typeof input.challengeId !== "string" || typeof input.keyId !== "string" ||
        typeof input.publicKey !== "string" || typeof input.signature !== "string" || typeof input.stepUpGrant !== "string") {
      return c.json({ error: "invalid_request" }, 400);
    }
    try {
      const key = await publishers.registerKey(user, authSession(c), c.req.param("id"), input);
      return c.json(key, 201);
    } catch (e) { return keyFail(c, e); }
  });

  app.get("/api/v1/publishers/:id/keys", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.listKeys(user, c.req.param("id"), false)); }
    catch (e) { return keyFail(c, e); }
  });

  app.post("/api/v1/publishers/:id/keys/:keyId/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.revokeKey(user, c.req.param("id"), c.req.param("keyId")); return c.body(null, 204); }
    catch (e) { return keyFail(c, e); }
  });

  app.get("/api/v1/admin/publishers/:id/keys", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.listKeys(user, c.req.param("id"), true)); }
    catch (e) { return keyFail(c, e); }
  });

  app.post("/api/v1/admin/publishers/:id/keys/:keyId/approve", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { stepUpGrant?: unknown } | null;
    if (typeof input?.stepUpGrant !== "string") return c.json({ error: "invalid_request" }, 400);
    try { await publishers.approveKey(user, authSession(c), c.req.param("id"), c.req.param("keyId"), input.stepUpGrant); return c.body(null, 204); }
    catch (e) { return keyFail(c, e); }
  });

  app.post("/api/v1/admin/publishers/:id/keys/:keyId/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { await publishers.adminRevokeKey(user, c.req.param("id"), c.req.param("keyId")); return c.body(null, 204); }
    catch (e) { return keyFail(c, e); }
  });

  const uploadDir = () => process.env.UPLOAD_DIR ?? "uploads-quarantine";

  app.post("/api/v1/plugins/uploads", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const idem = c.req.header("idempotency-key");
    if (!idem || idem.length < 16 || idem.length > 128 || !/^[A-Za-z0-9\-_.~]+$/.test(idem)) return fail(c, 400);
    const input = await c.req.json().catch(() => null) as { publisherId?: unknown; size?: unknown; sha256?: unknown } | null;
    if (!input || typeof input.publisherId !== "string" ||
        typeof input.size !== "number" || !(input.size >= 1 && input.size <= 128 * 1024 * 1024) ||
        typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256)) return fail(c, 400);
    try {
      const r = await publishers.reserveUpload(user, input.publisherId, idem, input.size, input.sha256);
      const ttl = Math.min(r.remainingSeconds, 299);
      return c.json({
        id: r.id,
        url: `/api/v1/plugins/uploads/${r.id}/content`,
        headers: {},
        expiresIn: ttl,
      });
    } catch (e) { return pubFail(c, e); }
  });

  app.put("/api/v1/plugins/uploads/:id/content", async (c) => {
    if (!publishers) return fail(c, 503);
    const row = await publishers.uploadRow(c.req.param("id"));
    if (!row || row.status !== "pending") return fail(c, 404);
    const bytes = Buffer.from(await c.req.arrayBuffer());
    const dest = `${uploadDir()}/${String(row.object_key)}`;
    await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
    await writeFile(dest, bytes);
    return c.body(null, 200);
  });

  app.post("/api/v1/plugins/uploads/:id/complete", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const id = c.req.param("id");
    const row = await publishers.uploadRow(id);
    if (!row || row.requested_by !== user) return fail(c, 404);
    if (row.status === "quarantined") return c.json({ id, status: "quarantined" });
    try {
      const bytes = await readFile(`${uploadDir()}/${String(row.object_key)}`);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== Number(row.expected_size) || digest !== row.expected_sha256) return fail(c, 409);
      await publishers.finishUpload(user, id, digest);
      return c.json({ id, status: "quarantined" });
    } catch (e) { return pubFail(c, e); }
  });

  app.post("/api/v1/plugins/releases", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as any;
    if (!input || typeof input.uploadId !== "string" || typeof input.publisherKeyId !== "string" ||
        typeof input.pluginId !== "string" || typeof input.version !== "string" || typeof input.target !== "string") {
      return fail(c, 400);
    }
    try {
      const out = await publishers.submitRelease(user, input);
      return c.json(out.release, out.created ? 201 : 200);
    } catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/plugins/releases/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.getRelease(user, c.req.param("id"))); }
    catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/publishers/:id/releases", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers) return fail(c, user ? 503 : 401);
    try { return c.json(await publishers.listPublisherReleases(user, c.req.param("id"))); }
    catch (e) { return pubFail(c, e); }
  });

  app.get("/api/v1/registry/current", async (c) => {
    if (!publishers) return fail(c, 503);
    const g = await publishers.currentGeneration();
    if (!g) return fail(c, 404);
    return c.json({
      generation: Number(g.generation), inventorySha256: g.inventory_sha256,
      manifestSha256: g.manifest_sha256, rootFingerprint: g.root_fingerprint,
      indexKeyId: g.index_key_id, releaseCount: Number(g.release_count),
      fileCount: Number(g.file_count), activatedAt: g.activated_at,
    });
  });

  app.get("/api/v1/registry/generations/:generation/files/:path{.+}", async (c) => {
    if (!publishers) return fail(c, 503);
    const generation = Number(c.req.param("generation"));
    const path = c.req.param("path");
    if (!Number.isInteger(generation) || generation < 1 || !path || path.length > 2048 || path.includes("\\") || path.split("/").includes("..")) {
      return fail(c, 400);
    }
    const bytes = await publishers.generationFile(generation, path);
    if (!bytes) return fail(c, 404);
    const copy = new Uint8Array(bytes); return new Response(copy, { headers: { "content-type": "application/octet-stream" } });
  });

  if (deps.allowSeed) {
    app.post("/test/seed-generation", async (c) => {
      if (!publishers) return fail(c, 503);
      const input = await c.req.json().catch(() => null) as any;
      if (!input || typeof input.generation !== "number" || typeof input.files !== "object") return fail(c, 400);
      await publishers.seedGeneration({
        generation: input.generation,
        inventorySha256: input.inventorySha256 ?? "0".repeat(64),
        manifestSha256: input.manifestSha256 ?? "0".repeat(64),
        rootFingerprint: input.rootFingerprint ?? "seed-root",
        indexKeyId: input.indexKeyId ?? "seed-key",
        files: input.files,
      });
      return c.json({ generation: input.generation });
    });
  }


  // --- Release moderation (moderation.rs) ---
  const MOD_STATUS: Record<ModerationError["kind"], number> = {
    notFound: 404, forbidden: 403, conflict: 409, badRequest: 400, quotaExceeded: 507, database: 500,
  };
  const modFail = (c: any, e: unknown) =>
    fail(c, e instanceof ModerationError ? MOD_STATUS[e.kind] : 503);

  app.get("/api/v1/moderation/releases", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    try {
      const q = await moderation.queue(user, c.req.query("after") ?? null);
      return c.json(q);
    } catch (e) { return modFail(c, e); }
  });

  app.post("/api/v1/moderation/releases/:id/decision", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { decision?: unknown; reasonCode?: unknown } | null;
    const pairs: Record<string, boolean> = { "approve:policy_reviewed": true, "reject:policy": false, "reject:malware": false, "reject:other": false };
    const approve = pairs[`${input?.decision}:${input?.reasonCode}`];
    if (approve === undefined) return fail(c, 400);
    try {
      await moderation.decide(user, c.req.param("id"), input!.decision as string, input!.reasonCode as string, approve);
      return c.body(null, 204);
    } catch (e) { return modFail(c, e); }
  });

  app.post("/api/v1/moderation/releases/:id/yank", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { reason?: unknown } | null;
    const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 1024) return fail(c, 400);
    try { await moderation.yank(user, c.req.param("id"), reason); return c.body(null, 204); }
    catch (e) { return modFail(c, e); }
  });

  app.post("/api/v1/moderation/releases/:id/advisory", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { severity?: unknown; message?: unknown; url?: unknown } | null;
    const severity = input?.severity;
    const message = typeof input?.message === "string" ? input.message.trim() : "";
    let url: string | null = null;
    if (input?.url !== undefined && input?.url !== null) {
      if (typeof input.url !== "string") return fail(c, 400);
      url = input.url;
    }
    if (!["low", "moderate", "high", "critical"].includes(severity as string) ||
        !message || message.length > 1024 || /[\u0000-\u001F\u007F-\u009F]/.test(message)) return fail(c, 400);
    if (url !== null) {
      try {
        const u = new URL(url);
        if (u.protocol !== "https:" || !u.hostname || u.username || u.password || u.hash) return fail(c, 400);
      } catch { return fail(c, 400); }
    }
    try { await moderation.advisory(user, c.req.param("id"), severity as string, message, url); return c.body(null, 204); }
    catch (e) { return modFail(c, e); }
  });

  app.post("/api/v1/moderation/releases/:id/inspection", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    try {
      const granted = await moderation.inspection(user, c.req.param("id"));
      return c.json({ url: `/api/v1/plugins/uploads/${granted.uploadId}/inspection`, expiresIn: 60 });
    } catch (e) { return modFail(c, e); }
  });

  // Replica inspection download: the Rust presigned S3 URL is a 60s bearer
  // capability; here the reviewer reads the quarantined bytes with their
  // session instead (re-authorized on every read).
  app.get("/api/v1/plugins/uploads/:id/inspection", async (c) => {
    const user = await requireUser(c);
    if (!user || !publishers || !moderation) return fail(c, user ? 503 : 401);
    const row = await publishers.uploadRow(c.req.param("id"));
    if (!row) return fail(c, 404);
    try {
      const rel = await deps.client!.execute({
        sql: "SELECT id FROM cloud_releases WHERE upload_id=?",
        args: [c.req.param("id")],
      });
      if (!rel.rows[0]) return fail(c, 404);
      try {
        await moderation.inspection(user, String(rel.rows[0].id));
      } catch (e) { return modFail(c, e); }
      const bytes = await readFile(`${uploadDir()}/${String(row.object_key)}`);
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/octet-stream" } });
    } catch { return fail(c, 404); }
  });

  // --- Managed media assets (assets.rs) ---
  const checkLabel = (raw: string): string | null => {
    const label = raw.trim();
    const chars = [...label].length;
    if (chars < 1 || chars > 120 || /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(label)) return null;
    return label;
  };
  const assetFail = (c: any, e: unknown) => {
    if (e instanceof ModerationError) {
      if (e.kind === "notFound") return v3NotFound(c);
      if (e.kind === "conflict") return v3fail(c, 409, "conflict", "api.conflict");
      if (e.kind === "quotaExceeded") return v3fail(c, 507, "quotaExceeded", "api.quotaExceeded");
    }
    return v3fail(c, 500, "internalError", "api.internalError", true);
  };

  app.post("/api/v3/assets", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    const rawQuery = c.req.url.split("?")[1] ?? "";
    const labels = [...new URLSearchParams(rawQuery).getAll("label")];
    if (labels.length > 1) return v3Invalid(c);
    let label: string | null = null;
    if (labels[0] !== undefined) {
      label = checkLabel(labels[0]);
      if (label === null) return v3Invalid(c);
    }
    const bodyBytes = new Uint8Array(await c.req.raw.clone().arrayBuffer());
    let image;
    try {
      image = inspectImage(bodyBytes);
    } catch { return v3Invalid(c); }
    try {
      const digest = createHash("sha256").update(bodyBytes).digest("hex");
      const out = await moderation.uploadAsset(user, digest, image.mime, image.width, image.height, bodyBytes, label);
      return c.json(out.asset, out.created ? 201 : 200);
    } catch (e) { return assetFail(c, e); }
  });

  app.get("/api/v3/assets", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return v3Invalid(c);
    let afterAt: string | null = null;
    let afterId: string | null = null;
    const cursor = c.req.query("cursor");
    if (cursor !== undefined) {
      try {
        const pos = JSON.parse(unb64url(cursor)) as any;
        if (pos.scope !== "assets" || pos.owner !== user) return v3Invalid(c);
        afterAt = String(pos.at); afterId = String(pos.id);
      } catch { return v3Invalid(c); }
    }
    try {
      const rows = await moderation.listAssets(user, afterAt, afterId, limit + 1);
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor = more && last
        ? b64url(JSON.stringify({ scope: "assets", owner: user, at: last.createdAt, id: last.id }))
        : null;
      return c.json({ items: page, nextCursor });
    } catch (e) { return assetFail(c, e); }
  });

  app.get("/api/v3/assets/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return v3Invalid(c);
    const asset = await moderation.readAsset(user, c.req.param("id"));
    if (!asset) return v3NotFound(c);
    const copy = new Uint8Array(asset.content);
    return new Response(copy, {
      headers: {
        "content-type": asset.mime,
        "cache-control": "private, max-age=300",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.patch("/api/v3/assets/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return v3Invalid(c);
    const input = await c.req.json().catch(() => null) as { label?: unknown } | null;
    if (!input || !("label" in input) || Object.keys(input).length !== 1) return v3Invalid(c);
    let label: string | null = null;
    if (input.label !== null) {
      if (typeof input.label !== "string") return v3Invalid(c);
      label = checkLabel(input.label);
      if (label === null) return v3Invalid(c);
    }
    try { return c.json(await moderation.renameAsset(user, c.req.param("id"), label)); }
    catch (e) { return assetFail(c, e); }
  });

  app.delete("/api/v3/assets/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !moderation) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return v3Invalid(c);
    try {
      await moderation.deleteAsset(user, c.req.param("id"));
      return c.json({ id: c.req.param("id"), deleted: true });
    } catch (e) { return assetFail(c, e); }
  });


  // --- Legacy v1 native sync + scoped credentials ---
  const LEGACY_STATUS: Record<LegacyError["kind"], number> = {
    badRequest: 400, conflict: 409, insufficientStorage: 507, gone: 410, invalidData: 500, database: 500,
  };
  const legacyFail = (c: any, e: unknown) =>
    fail(c, e instanceof LegacyError ? LEGACY_STATUS[e.kind] : 503);

  const resolveNative = async (c: any, scope: string): Promise<string | null> => {
    if (!deps.client) return null;
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return null;
    if (looksLikeJwt(token)) {
      let claims;
      try { claims = bridge.verify(token); } catch { return null; }
      if (!claims.scopes.includes(scope)) return "__forbidden__";
      if (bridge.isRevoked(claims.sub, claims.iat_ms)) return null;
      const u = await deps.client.execute({ sql: "SELECT id FROM users WHERE id=?", args: [claims.sub] });
      return u.rows[0] ? claims.sub : null;
    }
    const r = await deps.client.execute({
      sql: "SELECT user_id FROM sessions WHERE token=?",
      args: [token],
    });
    return r.rows[0] ? String(r.rows[0].user_id) : null;
  };
  const requireNative = async (c: any, scope: string): Promise<string | null> => {
    const user = await resolveNative(c, scope);
    if (!user) void fail(c, 401);
    if (user === "__forbidden__") return null;
    return user;
  };
  const nativeGate = async (c: any, scope: string): Promise<string | null> => {
    const user = await resolveNative(c, scope);
    return user;
  };
  void requireNative;

  app.post("/api/v1/native/sync-credentials", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    const input = await c.req.json().catch(() => ({})) as { scopes?: unknown };
    const scopes = input.scopes === undefined
      ? [SCOPE_READ, SCOPE_WRITE]
      : (Array.isArray(input.scopes) ? input.scopes.map(String) : null);
    if (!scopes) return fail(c, 400);
    try {
      const minted = bridge.mint(user, scopes);
      return c.json({ token: minted.token, expiresInSeconds: minted.ttl, scopes: [...new Set(scopes)].sort() });
    } catch { return fail(c, 400); }
  });

  app.post("/api/v1/native/sync-credentials/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    bridge.revokeBefore(user, Date.now());
    return c.body(null, 204);
  });

  app.get("/api/v1/native/sync-credentials/jwks.json", (c) =>
    c.body(bridge.jwksJson(), 200, { "content-type": "application/json" }),
  );

  app.get("/api/v1/native/sync/head", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    try { return c.json({ cursor: await legacySync.head(user) }); }
    catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/native/sync/changes", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const keys = [...new URL(c.req.url).searchParams.keys()];
    if (keys.some((k) => k !== "cursor")) return fail(c, 400);
    const cursor = Number(c.req.query("cursor") ?? 0);
    if (!Number.isInteger(cursor) || cursor < 0) return fail(c, 400);
    try {
      const page = await legacySync.changes(user, cursor);
      return c.json({ changes: page.changes, cursor: page.cursor, has_more: page.hasMore });
    } catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/native/sync/export", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    try {
      const snap = await legacySync.snapshot(user);
      return c.json({ schemaVersion: 1, cursor: snap.cursor, records: snap.records });
    } catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/native/sync/collections/:name", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const name = c.req.param("name");
    const after = c.req.query("after");
    if (!allowedCollection(name) || (after !== undefined && !validCollectionKey(name, after))) return fail(c, 400);
    try {
      const page = await legacySync.list(user, name, after ?? null);
      return c.json({ records: page.records, nextAfter: page.nextAfter });
    } catch (e) { return legacyFail(c, e); }
  });

  app.put("/api/v1/native/sync/collections/:name/:key", async (c) => {
    const user = await nativeGate(c, SCOPE_WRITE);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > 1_048_576 + 65_536) return fail(c, 413);
    const { name, key } = c.req.param();
    let value: unknown;
    try { value = await c.req.json(); } catch { return fail(c, 400); }
    if (!validateLegacy(name, key, value)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    try {
      const out = await legacySync.mutate(user, name, key, value, pre.expected);
      c.header("ETag", `"${out.record.revision}"`);
      return c.json(out.record, out.created ? 201 : 200);
    } catch (e) { return legacyFail(c, e); }
  });

  app.delete("/api/v1/native/sync/collections/:name/:key", async (c) => {
    const user = await nativeGate(c, SCOPE_WRITE);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const { name, key } = c.req.param();
    if (!allowedCollection(name) || !validCollectionKey(name, key)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    if (pre.expected === null) return fail(c, 400);
    try {
      const out = await legacySync.mutate(user, name, key, null, pre.expected);
      c.header("ETag", `"${out.record.revision}"`);
      return c.json(out.record, out.created ? 201 : 200);
    } catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/sync/head", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    try { return c.json({ cursor: await legacySync.head(user) }); }
    catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/sync/changes", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const keys = [...new URL(c.req.url).searchParams.keys()];
    if (keys.some((k) => k !== "cursor")) return fail(c, 400);
    const cursor = Number(c.req.query("cursor") ?? 0);
    if (!Number.isInteger(cursor) || cursor < 0) return fail(c, 400);
    try {
      const page = await legacySync.changes(user, cursor);
      return c.json({ changes: page.changes, cursor: page.cursor, has_more: page.hasMore });
    } catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/sync/export", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    try {
      const snap = await legacySync.snapshot(user);
      return c.json({ schemaVersion: 1, cursor: snap.cursor, records: snap.records });
    } catch (e) { return legacyFail(c, e); }
  });

  app.get("/api/v1/sync/collections/:name", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const name = c.req.param("name");
    const after = c.req.query("after");
    if (!allowedCollection(name) || (after !== undefined && !validCollectionKey(name, after))) return fail(c, 400);
    try {
      const page = await legacySync.list(user, name, after ?? null);
      return c.json({ records: page.records, nextAfter: page.nextAfter });
    } catch (e) { return legacyFail(c, e); }
  });

  app.put("/api/v1/sync/collections/:name/:key", async (c) => {
    const user = await nativeGate(c, SCOPE_WRITE);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > 1_048_576 + 65_536) return fail(c, 413);
    const { name, key } = c.req.param();
    let value: unknown;
    try { value = await c.req.json(); } catch { return fail(c, 400); }
    if (!validateLegacy(name, key, value)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    try {
      const out = await legacySync.mutate(user, name, key, value, pre.expected);
      c.header("ETag", `"${out.record.revision}"`);
      return c.json(out.record, out.created ? 201 : 200);
    } catch (e) { return legacyFail(c, e); }
  });

  app.delete("/api/v1/sync/collections/:name/:key", async (c) => {
    const user = await nativeGate(c, SCOPE_WRITE);
    if (user === "__forbidden__") return fail(c, 403); if (!user || !legacySync) return fail(c, user ? 503 : 401);
    const { name, key } = c.req.param();
    if (!allowedCollection(name) || !validCollectionKey(name, key)) return fail(c, 400);
    const pre = precondition(c);
    if ("status" in pre) return fail(c, pre.status);
    if (pre.expected === null) return fail(c, 400);
    try {
      const out = await legacySync.mutate(user, name, key, null, pre.expected);
      c.header("ETag", `"${out.record.revision}"`);
      return c.json(out.record, out.created ? 201 : 200);
    } catch (e) { return legacyFail(c, e); }
  });


  // --- Admin reads, account providers/deletion, notifications ---
  const requireAdmin = async (c: any): Promise<{ user?: string; status: number }> => {
    const user = await requireUser(c);
    if (!user) return { status: 401 };
    if (!deps.client) return { status: 503 };
    const roles = await rolesOf(user);
    if (!roles.includes("admin")) return { status: 403 };
    return { user, status: 200 };
  };
  const pageLimit = (raw: string | undefined): number | null => {
    if (raw === undefined) return 50;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
  };

  app.get("/api/v1/admin/overview", async (c) => {
    const adm = await requireAdmin(c); if (!adm.user) return fail(c, adm.status);
    const counts = async (sql: string) => {
      const r = await deps.client!.execute({ sql });
      const map: Record<string, number> = {};
      for (const row of r.rows) map[String(row.status)] = Number(row.n ?? row.count ?? 0);
      return map;
    };
    const pubs = await counts("SELECT status,count(*) AS n FROM cloud_publishers GROUP BY status");
    const rels = await counts("SELECT status,count(*) AS n FROM cloud_releases GROUP BY status");
    const pendingKeys = await deps.client!.execute({
      sql: "SELECT count(*) AS n FROM cloud_publisher_keys WHERE status='pending'",
    });
    const auditCount = await deps.client!.execute({ sql: "SELECT count(*) AS n FROM cloud_audit_events" });
    return c.json({
      contractVersion: 1,
      publishers: { pending: pubs.pending ?? 0, approved: pubs.approved ?? 0, suspended: pubs.suspended ?? 0 },
      releases: {
        awaitingVerification: rels.awaiting_verification ?? 0,
        integrityPassed: rels.integrity_passed ?? 0,
        antivirusPassed: rels.antivirus_passed ?? 0,
        reviewApproved: rels.review_approved ?? 0,
        reviewRejected: rels.review_rejected ?? 0,
        rejected: rels.rejected ?? 0,
      },
      pendingKeys: Number(pendingKeys.rows[0]?.n ?? 0),
      auditEvents: Number(auditCount.rows[0]?.n ?? 0),
    });
  });

  app.get("/api/v1/admin/publishers", async (c) => {
    const adm = await requireAdmin(c); if (!adm.user) return fail(c, adm.status);
    const keys = [...new URL(c.req.url).searchParams.keys()];
    if (keys.some((k) => !["status", "cursor", "limit"].includes(k))) return fail(c, 400);
    const status = c.req.query("status");
    if (status !== undefined && !["pending", "approved", "suspended"].includes(status)) return fail(c, 400);
    const limit = pageLimit(c.req.query("limit"));
    if (limit === null) return fail(c, 400);
    const cursor = c.req.query("cursor");
    const r = await deps.client!.execute({
      sql: `SELECT id,namespace,status,created_at FROM cloud_publishers
            WHERE (? IS NULL OR status=?) AND (? IS NULL OR id>? OR (created_at=(SELECT created_at FROM cloud_publishers WHERE id=?) AND id>?))
            ORDER BY created_at,id LIMIT ?`,
      args: [status ?? null, status ?? null, cursor ?? null, cursor ?? null, cursor ?? null, cursor ?? null, limit + 1],
    });
    const rows = r.rows as any[];
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => ({
      id: String(row.id), namespace: String(row.namespace), status: String(row.status), createdAt: String(row.created_at),
    }));
    return c.json({ contractVersion: 1, items, nextCursor: more && items.length ? items[items.length - 1]!.id : null });
  });

  app.get("/api/v1/admin/audit", async (c) => {
    const adm = await requireAdmin(c); if (!adm.user) return fail(c, adm.status);
    const limit = pageLimit(c.req.query("limit"));
    if (limit === null) return fail(c, 400);
    const cursor = c.req.query("cursor");
    const r = await deps.client!.execute({
      sql: `SELECT id,action,actor_user_id,target_user_id,publisher_id,subject_id,old_role,new_role,created_at
            FROM cloud_audit_events
            WHERE (? IS NULL OR created_at < (SELECT created_at FROM cloud_audit_events WHERE id=?) OR (created_at=(SELECT created_at FROM cloud_audit_events WHERE id=?) AND id<?))
            ORDER BY created_at DESC,id DESC LIMIT ?`,
      args: [cursor ?? null, cursor ?? null, cursor ?? null, cursor ?? null, limit + 1],
    });
    const rows = r.rows as any[];
    const more = rows.length > limit;
    const events = rows.slice(0, limit).map((row) => ({
      id: String(row.id), action: String(row.action), actorUserId: String(row.actor_user_id),
      targetUserId: row.target_user_id ?? null, publisherId: row.publisher_id ?? null,
      subjectId: row.subject_id ?? null, oldRole: row.old_role ?? null, newRole: row.new_role ?? null,
      createdAt: String(row.created_at),
    }));
    return c.json({ contractVersion: 1, events, nextCursor: more && events.length ? events[events.length - 1]!.id : null });
  });

  app.get("/api/v1/admin/registry/generations", async (c) => {
    const adm = await requireAdmin(c); if (!adm.user) return fail(c, adm.status);
    const r = await deps.client!.execute({
      sql: "SELECT * FROM cloud_registry_generations ORDER BY CAST(generation AS INTEGER) DESC LIMIT 100",
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.generation), generation: Number(row.generation), candidateId: String(row.generation),
      inventorySha256: String(row.inventory_sha256), manifestSha256: String(row.manifest_sha256),
      rootFingerprint: String(row.root_fingerprint), indexKeyId: String(row.index_key_id),
      releaseCount: Number(row.release_count), fileCount: Number(row.file_count),
      status: "active", createdAt: String(row.activated_at), activatedAt: String(row.activated_at),
      activatedBy: null, supersededBy: null,
    }));
    return c.json({ contractVersion: 1, currentGeneration: items[0]?.generation ?? null, items });
  });

  const blockersFor = async (user: string, after: string | null) => {
    const roles = await rolesOf(user);
    const r = await deps.client!.execute({
      sql: "SELECT p.id,p.namespace,m.role FROM cloud_publisher_memberships m JOIN cloud_publishers p ON p.id=m.publisher_id WHERE m.user_id=? AND (? IS NULL OR p.id>?) ORDER BY p.id LIMIT 101",
      args: [user, after, after],
    });
    const rows = r.rows as any[];
    const more = rows.length > 100;
    const memberships = rows.slice(0, 100).map((row) => ({
      publisherId: String(row.id), namespace: String(row.namespace), role: String(row.role),
    }));
    return {
      cloudRoles: roles,
      memberships,
      nextAfter: more && memberships.length ? memberships[memberships.length - 1]!.publisherId : null,
    };
  };

  app.get("/api/v1/me/deletion-blockers", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    return c.json(await blockersFor(user, c.req.query("after") ?? null));
  });
  app.get("/api/v1/native/me/deletion-blockers", async (c) => {
    const user = await nativeGate(c, SCOPE_READ);
    if (user === "__forbidden__") return fail(c, 403);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    return c.json(await blockersFor(user, c.req.query("after") ?? null));
  });

  app.get("/api/v1/me/providers", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const u = await userRow(user);
    const out: { providerId: string; accountId: string }[] = [];
    if (u?.password_hash) out.push({ providerId: "credential", accountId: user });
    const linked = await deps.client.execute({
      sql: "SELECT provider_id,account_id FROM account WHERE user_id=? ORDER BY provider_id,account_id",
      args: [user],
    }).catch(() => ({ rows: [] as any[] }));
    for (const r of linked.rows as any[]) {
      out.push({ providerId: String(r.provider_id), accountId: String(r.account_id) });
    }
    return c.json(out);
  });

  app.post("/api/v1/me/providers/unlink", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { providerId?: unknown } | null;
    if (!input || typeof input.providerId !== "string") return fail(c, 400);
    if (input.providerId === "credential") {
      const u = await userRow(user);
      if (u?.password_hash) return fail(c, 409);
    } else {
      await deps.client.execute({
        sql: "DELETE FROM account WHERE user_id=? AND provider_id=?",
        args: [user, input.providerId],
      }).catch(() => {});
    }
    return c.body(null, 204);
  });

  app.delete("/api/v1/me", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client || !legacySync) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { password?: unknown } | null;
    const password = typeof input?.password === "string" ? input.password : "";
    if (!password || password.length > 1024) return fail(c, 400);
    const hash = await deps.client.execute({ sql: "SELECT password_hash FROM users WHERE id=?", args: [user] });
    if (!hash.rows[0]?.password_hash) return fail(c, 409);
    if (!verifyPassword(password, String(hash.rows[0].password_hash))) return fail(c, 401);
    const blockers = await blockersFor(user, null);
    if (blockers.cloudRoles.length || blockers.memberships.length) return fail(c, 409);
    await legacySync.deleteUserData(user);
    for (const [sql, args] of [
      ["DELETE FROM cloud_workspace_changes WHERE user_id=?", [user]],
      ["DELETE FROM cloud_workspace_records WHERE user_id=?", [user]],
      ["DELETE FROM cloud_workspace_cursors WHERE user_id=?", [user]],
      ["DELETE FROM cloud_library_versions WHERE document_id IN (SELECT id FROM cloud_library_documents WHERE owner_user_id=?)", [user]],
      ["DELETE FROM cloud_library_documents WHERE owner_user_id=?", [user]],
      ["DELETE FROM cloud_assets WHERE owner_user_id=?", [user]],
      ["DELETE FROM cloud_backups WHERE user_id=?", [user]],
      ["DELETE FROM cloud_notifications WHERE user_id=?", [user]],
      ["DELETE FROM sessions WHERE user_id=?", [user]],
      ["DELETE FROM users WHERE id=?", [user]],
    ] as [string, string[]][]) {
      await deps.client.execute({ sql, args });
    }
    return c.body(null, 204);
  });

  app.get("/api/v1/me/notifications", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Math.min(100, Math.max(1, Number(limitRaw) || 50));
    const r = await deps.client.execute({
      sql: "SELECT * FROM cloud_notifications WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT ?",
      args: [user, limit],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), kind: String(row.kind), title: String(row.title), body: String(row.body),
      subjectId: row.subject_id ?? null, isRead: Number(row.is_read) === 1, createdAt: String(row.created_at),
    }));
    return c.json({ items, unread: items.filter((i) => !i.isRead).length });
  });

  app.post("/api/v1/me/notifications/read-all", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "UPDATE cloud_notifications SET is_read=1 WHERE user_id=? AND is_read=0",
      args: [user],
    });
    return c.json({ updated: r.rowsAffected });
  });

  app.post("/api/v1/me/notifications/:id/read", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    if (!UUID_RE.test(c.req.param("id"))) return fail(c, 400);
    const r = await deps.client.execute({
      sql: "UPDATE cloud_notifications SET is_read=1 WHERE id=? AND user_id=?",
      args: [c.req.param("id"), user],
    });
    if (r.rowsAffected === 0) return fail(c, 404);
    return c.body(null, 204);
  });


  // --- Registry promotion (operator publish-generation, as an admin route) ---
  app.post("/api/v1/admin/registry/promote", async (c) => {
    const adm = await requireAdmin(c);
    if (!adm.user || !publishers || !deps.client) return fail(c, adm.status || 503);
    const rels = await deps.client.execute({
      sql: `SELECT r.id,r.plugin_id,r.version,r.target,u.expected_sha256,u.expected_size,u.object_key
            FROM cloud_releases r JOIN cloud_upload_sessions u ON u.id=r.upload_id
            WHERE r.status='review_approved' AND r.yanked=0
            ORDER BY r.plugin_id,r.version,r.target`,
      args: [],
    });
    if (!rels.rows.length) return c.json({ error: "no_approved_releases" }, 409);
    const current = await publishers.currentGeneration();
    const generation = (current ? Number(current.generation) : 0) + 1;
    const entries = (rels.rows as any[]).map((row) => ({
      id: String(row.plugin_id),
      version: String(row.version),
      target: String(row.target),
      sha256: String(row.expected_sha256),
      size: String(Number(row.expected_size)),
      releaseId: String(row.id),
    }));
    const manifest = { schemaVersion: 1, generation, releases: entries };
    const manifestBytes = new TextEncoder().encode(canonical(manifest));
    const files: Record<string, string | Uint8Array> = {
      "manifest.json": new TextDecoder().decode(manifestBytes),
    };
    for (const [i, row] of (rels.rows as any[]).entries()) {
      try {
        const bytes = await readFile(`${uploadDir()}/${String(row.object_key)}`);
        files[`packages/${entries[i]!.id}/${entries[i]!.version}/${entries[i]!.target}.pkg`] = new Uint8Array(bytes);
      } catch {
        return c.json({ error: "release_content_missing" }, 409);
      }
    }
    const bin = process.env.SIGNER_SIDECAR_BIN;
    let signed = false;
    let rootFingerprint = process.env.SNAPSHOT_ROOT_FINGERPRINT ?? "unsigned-staging";
    let indexKeyId = "unsigned";
    if (bin) {
      try {
        const pub = await sidecarPubkey(bin);
        const signature = await sidecarSign(bin, manifestBytes);
        files["manifest.sig"] = signature;
        rootFingerprint = pub.fingerprint;
        indexKeyId = pub.keyId;
        signed = true;
      } catch {
        return v3fail(c, 502, "temporaryFailure", "api.temporaryFailure", true);
      }
    }
    const inventorySha256 = createHash("sha256").update(canonical(entries)).digest("hex");
    const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    await publishers.seedGeneration({
      generation, inventorySha256, manifestSha256, rootFingerprint, indexKeyId, files,
    });
    return c.json({
      generation, manifestSha256, inventorySha256, rootFingerprint, indexKeyId,
      releaseCount: entries.length, fileCount: Object.keys(files).length, signed,
    });
  });

  // --- Signer API keys (management) + TikTok signer (sidecar-required) ---
  const signerKeyView = (row: any) => ({
    id: String(row.id), label: String(row.label), prefix: String(row.prefix),
    createdAt: String(row.created_at), lastUsedAt: row.last_used_at ?? null,
  });

  app.post("/api/v3/signer/api-keys", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as { label?: unknown } | null;
    const label = typeof input?.label === "string" ? input.label.trim() : "";
    if (!label || [...label].length > 120 || /[\u0000-\u001F\u007F-\u009F]/.test(label)) return v3Invalid(c);
    const key = `ttk_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await deps.client.execute({
      sql: "INSERT INTO cloud_signer_keys(id,user_id,label,key_hash,prefix,created_at) VALUES(?,?,?,?,?,?)",
      args: [id, user, label, createHash("sha256").update(key).digest("hex"), key.slice(0, 12), createdAt],
    });
    return c.json({ id, label, prefix: key.slice(0, 12), key, createdAt }, 201);
  });

  app.get("/api/v3/signer/api-keys", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "SELECT * FROM cloud_signer_keys WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at,id",
      args: [user],
    });
    return c.json({ items: (r.rows as any[]).map(signerKeyView) });
  });

  app.delete("/api/v3/signer/api-keys/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "UPDATE cloud_signer_keys SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
      args: [new Date().toISOString(), c.req.param("id"), user],
    });
    if (r.rowsAffected === 0) return v3NotFound(c);
    return c.body(null, 204);
  });

  // TikTok request signing lives in the Rust ttl-sign sidecar crates by
  // design (byte-identical signatures); the Bun replica reports the signer
  // as temporarily unavailable instead of faking signatures.
  const signerUnavailable = (c: any) => v3fail(c, 503, "temporaryFailure", "api.temporaryFailure", true);
  app.post("/api/v3/signer/connect", signerUnavailable);
  app.post("/api/v3/signer/snapshot", signerUnavailable);
  app.get("/api/v3/signer/discovery/channels", signerUnavailable);
  app.get("/api/v3/signer/live", signerUnavailable);

  // --- Overlays v3 (overlays.rs) over library kind=overlay ---
  // Structural validation ports check()/check_behavior(); the pinned
  // toolchain compile validation stays in Rust (documented deviation).
  const ovSchemaVersion = 2;
  const ovHasScript = (doc: any): boolean =>
    typeof doc?.template === "string" && doc.template.includes("<script setup");
  const ovDocKind = (doc: any): string => {
    if (typeof doc?.kind === "string") return doc.kind;
    const b = doc?.behavior ?? {};
    switch (b.type) {
      case "alert": return typeof b.event === "string" ? b.event : "follow";
      case "gift-combo": return "gift";
      case "chat-list": return "chat";
      case "leaderboard": return "likes";
      case "ranking": case "reveal": return "ranking";
      default: return "chat";
    }
  };
  const ovCheck = (doc: any): boolean => {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
    if (new TextEncoder().encode(JSON.stringify(doc)).length > 64 * 1024) return false;
    const keys = Object.keys(doc);
    if (keys.some((k) => !["title", "behavior", "template"].includes(k))) return false;
    if (["title", "behavior", "template"].some((k) => !(k in doc))) return false;
    const title = doc.title;
    if (typeof title !== "string" || title.trim() === "" || [...title].length > 120 ||
        [...title].some((ch) => ch < " ")) return false;
    const tpl = doc.template;
    if (typeof tpl !== "string" || new TextEncoder().encode(tpl).length > 32 * 1024 ||
        !tpl.includes("<template")) return false;
    const b = doc.behavior;
    if (!b || typeof b !== "object" || Array.isArray(b)) return false;
    const allowed: Record<string, string[]> = {
      "alert": ["type", "event", "visibleMs"],
      "gift-combo": ["type", "visibleMs", "comboTimeoutMs", "minDiamonds"],
      "chat-list": ["type", "limit"], "leaderboard": ["type", "limit"],
      "ranking": ["type", "rankingId"], "reveal": ["type", "rankingId", "competitionId"],
    };
    const keysB: string[] | undefined = allowed[String(b.type)];
    if (!keysB || Object.keys(b).some((k) => !keysB.includes(k))) return false;
    const num = (k: string, max: number) =>
      typeof b[k] === "number" && Number.isFinite(b[k]) && b[k] >= 0 && b[k] <= max;
    switch (b.type) {
      case "alert": return ["follow", "share", "subscribe"].includes(b.event) && num("visibleMs", 600000);
      case "gift-combo": return num("visibleMs", 600000) && num("comboTimeoutMs", 600000) && num("minDiamonds", 1000000);
      case "chat-list": case "leaderboard": return Number.isInteger(b.limit) && b.limit >= 1 && b.limit <= 500;
      case "ranking": case "reveal": {
        const r = typeof b.rankingId === "string" ? b.rankingId : "";
        return r.trim() !== "" && r.length <= 128;
      }
      default: return false;
    }
  };
  const ovFail = (c: any, e: any) => {
    if (e instanceof LibraryError) {
      if (e.kind === "notFound") return v3NotFound(c);
      if (e.kind === "forbidden") return v3fail(c, 403, "forbidden", "api.forbidden");
      if (e.kind === "conflict") return v3fail(c, 409, "conflict", "api.conflict");
      if (e.kind === "insufficientStorage") return v3fail(c, 507, "quotaExceeded", "api.quotaExceeded");
      if (e.kind === "badRequest") return v3Invalid(c);
    }
    return v3fail(c, 503, "temporaryFailure", "api.temporaryFailure", true);
  };
  const UUID_RE2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ovReason = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const r = v.trim();
    if (r === "" || r.length > 500 || [...r].some((ch) => ch < " ")) return null;
    return r;
  };
  const ovBody = async (c: any, keys: string[]) => {
    const body = await c.req.json().catch(() => null) as any;
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    if (Object.keys(body).some((k) => !keys.includes(k))) return null;
    return body;
  };
  const ovRevParam = (c: any): number | null => {
    const n = Number(c.req.param("revision"));
    return Number.isInteger(n) && n >= 1 ? n : null;
  };

  app.post("/api/v3/overlays", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["document"]);
    if (!body || !ovCheck(body.document)) return v3Invalid(c);
    try {
      const { id } = await library.create(user, "overlay", body.document,
        { slug: `ov-${crypto.randomUUID().replaceAll("-", "")}` });
      return c.json({ id, revision: 1, status: "draft", schemaVersion: ovSchemaVersion }, 201);
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/overlays", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return v3Invalid(c);
    let afterC: string | null = null, afterI: string | null = null;
    const cursorRaw = c.req.query("cursor");
    if (cursorRaw !== undefined) {
      try {
        const cur = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8")) as any;
        if (cur.k !== "overlays" || typeof cur.c !== "string" || typeof cur.i !== "string") return v3Invalid(c);
        afterC = cur.c; afterI = cur.i;
      } catch { return v3Invalid(c); }
    }
    try {
      const r = await deps.client.execute({
        sql: `SELECT d.id, v.title, v.status, d.created_at, v.created_at AS updated_at, v.document
          FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id AND v.revision=d.revision
          WHERE d.owner_user_id=? AND d.kind='overlay'
          ${afterC ? "AND (d.created_at<? OR (d.created_at=? AND d.id<?))" : ""}
          ORDER BY d.created_at DESC, d.id DESC LIMIT ?`,
        args: afterC ? [user, afterC, afterC, afterI, limit + 1] : [user, limit + 1],
      });
      const rows = r.rows as any[];
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      const items = page.map((row) => {
        const doc = JSON.parse(String(row.document));
        return {
          id: String(row.id), kind: ovDocKind(doc), name: String(row.title),
          revision: 0, status: String(row.status),
          createdAt: String(row.created_at), updatedAt: String(row.updated_at),
          hasScript: ovHasScript(doc),
          elementCount: Array.isArray(doc?.elements) ? doc.elements.length : 1,
        };
      });
      // revision per item comes from the document head row.
      for (let i = 0; i < page.length; i++) {
        const rev = await deps.client.execute({
          sql: "SELECT revision FROM cloud_library_documents WHERE id=?", args: [String(page[i].id)],
        });
        items[i]!.revision = Number(rev.rows[0]?.revision ?? 0);
      }
      const nextCursor = more && page.length
        ? Buffer.from(JSON.stringify({ k: "overlays", c: String(page[page.length - 1]!.created_at), i: String(page[page.length - 1]!.id) }), "utf8").toString("base64url")
        : null;
      return c.json({ items, nextCursor });
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/overlays/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    try {
      const rec = await library.getOwned(user, c.req.param("id"));
      if (rec.kind !== "overlay") return v3NotFound(c);
      return c.json({ id: rec.id, revision: rec.revision, status: rec.status,
        schemaVersion: ovSchemaVersion, hasScript: ovHasScript(rec.document), document: rec.document });
    } catch (e) { return ovFail(c, e); }
  });

  app.delete("/api/v3/overlays/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    try {
      await library.deleteAny(user, c.req.param("id"), "overlay");
      return c.json({ id: c.req.param("id"), deleted: true });
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/overlays/:id/revisions", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const body = await ovBody(c, ["document", "expectedRevision"]);
    if (!body || !ovCheck(body.document) || !Number.isInteger(body.expectedRevision)) return v3Invalid(c);
    try {
      const out = await library.update(user, c.req.param("id"), body.expectedRevision, body.document);
      return c.json({ id: c.req.param("id"), revision: out.revision, status: "draft" }, 201);
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/overlays/:id/revisions", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return v3Invalid(c);
    const beforeRaw = c.req.query("cursor");
    let before: number | null = null;
    if (beforeRaw !== undefined) {
      try {
        const cur = JSON.parse(Buffer.from(beforeRaw, "base64url").toString("utf8")) as any;
        if (cur.k !== `overlays:${c.req.param("id")}` || !Number.isInteger(cur.n)) return v3Invalid(c);
        before = cur.n;
      } catch { return v3Invalid(c); }
    }
    try {
      const own = await deps.client.execute({
        sql: "SELECT revision FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind='overlay'",
        args: [c.req.param("id"), user],
      });
      if (!own.rows[0]) return v3NotFound(c);
      const current = Number(own.rows[0].revision);
      const r = await deps.client.execute({
        sql: `SELECT revision,title,sha256,status,created_at FROM cloud_library_versions
          WHERE document_id=? ${before !== null ? "AND revision<?" : ""} ORDER BY revision DESC LIMIT ?`,
        args: before !== null ? [c.req.param("id"), before, limit + 1] : [c.req.param("id"), limit + 1],
      });
      const rows = r.rows as any[];
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      const items = page.map((row) => ({
        revision: Number(row.revision), status: String(row.status), name: String(row.title),
        sha256: String(row.sha256), createdAt: String(row.created_at),
        current: Number(row.revision) === current,
      }));
      const nextCursor = more && page.length
        ? Buffer.from(JSON.stringify({ k: `overlays:${c.req.param("id")}`, n: Number(page[page.length - 1]!.revision) }), "utf8").toString("base64url")
        : null;
      return c.json({ id: c.req.param("id"), currentRevision: current, items, nextCursor });
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/overlays/:id/revisions/:revision", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    try {
      const r = await deps.client.execute({
        sql: `SELECT v.status, v.sha256, v.created_at, v.document, d.revision AS current_rev
          FROM cloud_library_versions v JOIN cloud_library_documents d ON d.id=v.document_id
          WHERE d.id=? AND d.owner_user_id=? AND d.kind='overlay' AND v.revision=?`,
        args: [c.req.param("id"), user, num],
      });
      if (!r.rows[0]) return v3NotFound(c);
      const row = r.rows[0] as any;
      const doc = JSON.parse(String(row.document));
      return c.json({ id: c.req.param("id"), revision: num, status: String(row.status),
        schemaVersion: ovSchemaVersion, sha256: String(row.sha256), createdAt: String(row.created_at),
        current: Number(row.current_rev) === num, hasScript: ovHasScript(doc), document: doc });
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/overlays/:id/prune", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const body = await ovBody(c, ["keepRevisions"]);
    if (!body || !Number.isInteger(body.keepRevisions) || body.keepRevisions < 1 || body.keepRevisions > 100) return v3Invalid(c);
    try {
      const deleted = await library.prune(user, c.req.param("id"), body.keepRevisions);
      return c.json({ id: c.req.param("id"), deletedRevisions: deleted });
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/overlays/:id/revisions/:revision/submit", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    try {
      await library.submit(user, c.req.param("id"), num);
      return c.json({ id: c.req.param("id"), revision: num, status: "pending" });
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/overlays/:id/revisions/:revision/withdraw", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    const body = await ovBody(c, ["reason"]);
    const reason = ovReason(body?.reason);
    if (reason === null) return v3Invalid(c);
    try {
      await library.withdraw(user, c.req.param("id"), num, reason, false);
      return c.json({ id: c.req.param("id"), revision: num, status: "withdrawn" });
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/moderation/overlays", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    const after = c.req.query("after");
    if (after !== undefined && !UUID_RE2.test(after)) return v3Invalid(c);
    try {
      await library.queue(user, {}); // reviewer guard (throws forbidden)
    } catch (e) { return ovFail(c, e); }
    try {
      const r = await deps.client.execute({
        sql: `SELECT d.id, d.owner_user_id, v.title, v.revision, v.sha256, v.created_at, v.document
          FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id
          WHERE d.kind='overlay' AND v.status='pending' AND d.owner_user_id<>?
          AND v.revision=(SELECT min(revision) FROM cloud_library_versions WHERE document_id=d.id AND status='pending')
          ${after ? "AND (v.created_at>(SELECT created_at FROM cloud_library_versions WHERE document_id=?) OR (v.created_at=(SELECT created_at FROM cloud_library_versions WHERE document_id=?) AND d.id>?))" : ""}
          ORDER BY v.created_at ASC, d.id ASC LIMIT 51`,
        args: after ? [user, after, after, after] : [user],
      });
      const rows = r.rows as any[];
      const more = rows.length > 50;
      const items = rows.slice(0, 50).map((row) => {
        const doc = JSON.parse(String(row.document));
        return { id: String(row.id), owner: String(row.owner_user_id), title: String(row.title),
          revision: Number(row.revision), sha256: String(row.sha256), createdAt: String(row.created_at),
          hasScript: ovHasScript(doc), document: doc };
      });
      return c.json({ items, nextCursor: more && items.length ? items[items.length - 1]!.id : null });
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/moderation/overlays/:id/versions/:revision/decision", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    const body = await ovBody(c, ["decision", "reason"]);
    if (!body || (body.decision !== "approve" && body.decision !== "reject")) return v3Invalid(c);
    const reason = ovReason(body.reason);
    if (reason === null) return v3Invalid(c);
    try {
      await library.decide(user, c.req.param("id"), num, body.decision === "approve", reason);
      return c.body(null, 204);
    } catch (e) { return ovFail(c, e); }
  });

  app.post("/api/v3/moderation/overlays/:id/versions/:revision/withdraw", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    const body = await ovBody(c, ["reason"]);
    const reason = ovReason(body?.reason);
    if (reason === null) return v3Invalid(c);
    try {
      await library.withdraw(user, c.req.param("id"), num, reason, true);
      return c.json({ id: c.req.param("id"), revision: num, status: "withdrawn" });
    } catch (e) { return ovFail(c, e); }
  });

  const ovPublicView = (row: any) => {
    const doc = JSON.parse(String(row.document));
    return { id: String(row.id), title: String(row.title), revision: Number(row.revision),
      status: String(row.status), schemaVersion: ovSchemaVersion, sha256: String(row.sha256),
      createdAt: String(row.created_at), hasScript: ovHasScript(doc), document: doc };
  };
  const ovPublishedRow = async (id: string, rev: number | null) => {
    const depsClient = deps.client!;
    const r = await depsClient.execute({
      sql: `SELECT d.id, v.title, v.revision, v.status, v.sha256, v.created_at, v.document
        FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id
        WHERE d.id=? AND d.kind='overlay' AND v.status='published'
        ${rev !== null ? "AND v.revision=?" : "AND v.revision=d.published_revision"}`,
      args: rev !== null ? [id, rev] : [id],
    });
    return r.rows[0] as any | undefined;
  };

  app.get("/api/v3/catalog/overlays", async (c) => {
    if (!deps.client) return fail(c, 503);
    const after = c.req.query("after");
    if (after !== undefined && !UUID_RE2.test(after)) return v3Invalid(c);
    const r = await deps.client.execute({
      sql: `SELECT d.id, v.title, v.revision, v.status, v.sha256, v.created_at, v.document
        FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id AND v.revision=d.published_revision
        WHERE d.kind='overlay' AND v.status='published' ${after ? "AND d.id>?" : ""} ORDER BY d.id ASC LIMIT 51`,
      args: after ? [after] : [],
    });
    const rows = r.rows as any[];
    const more = rows.length > 50;
    const items = rows.slice(0, 50).map((row) => {
      const doc = JSON.parse(String(row.document));
      return { id: String(row.id), title: String(row.title), kind: ovDocKind(doc),
        revision: Number(row.revision), status: String(row.status), sha256: String(row.sha256),
        createdAt: String(row.created_at), hasScript: ovHasScript(doc) };
    });
    return c.json({ items, nextCursor: more && items.length ? items[items.length - 1]!.id : null });
  });

  app.get("/api/v3/catalog/overlays/:id", async (c) => {
    if (!deps.client) return fail(c, 503);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const row = await ovPublishedRow(c.req.param("id"), null);
    if (!row) return v3NotFound(c);
    return c.json(ovPublicView(row));
  });

  app.get("/api/v3/catalog/overlays/:id/versions/:revision", async (c) => {
    if (!deps.client) return fail(c, 503);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const num = ovRevParam(c);
    if (num === null) return v3Invalid(c);
    const row = await ovPublishedRow(c.req.param("id"), num);
    if (!row) return v3NotFound(c);
    return c.json(ovPublicView(row));
  });

  app.post("/api/v3/catalog/overlays/:id/fork", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    const raw = await c.req.text();
    let rev: number | null = null;
    if (raw.trim() !== "") {
      const body = JSON.parse(raw) as any;
      if (body && Object.keys(body).some((k) => k !== "revision")) return v3Invalid(c);
      if (body?.revision !== undefined) {
        if (!Number.isInteger(body.revision) || body.revision < 1) return v3Invalid(c);
        rev = body.revision;
      }
    }
    const row = await ovPublishedRow(c.req.param("id"), rev);
    if (!row) return v3NotFound(c);
    const doc = JSON.parse(String(row.document));
    if (!ovCheck(doc)) return v3Invalid(c);
    try {
      const { id } = await library.create(user, "overlay", doc,
        { slug: `ov-${crypto.randomUUID().replaceAll("-", "")}` });
      await deps.client.execute({
        sql: "UPDATE cloud_library_documents SET fork_of_document=?, fork_of_revision=? WHERE id=?",
        args: [c.req.param("id"), Number(row.revision), id],
      });
      return c.json({ id, revision: 1, status: "draft", schemaVersion: ovSchemaVersion,
        forkOf: { documentId: c.req.param("id"), revision: Number(row.revision) } }, 201);
    } catch (e) { return ovFail(c, e); }
  });

  // --- Account export v1 (account.rs export_inner) ---
  const accountExport = async (user: string) => {
    const client = deps.client!;
    const rowsOf = async (sql: string, args: any[] = []) => {
      try { return (await client.execute({ sql, args })).rows as any[]; } catch { return []; }
    };
    const mapRows = (rows: any[], cols: string[]) =>
      rows.map((r) => Object.fromEntries(cols.map((col) => [col, r[col] ?? null])));
    const prof = await rowsOf("SELECT id,email,name FROM users WHERE id=?", [user]);
    const sync = legacySync ? await legacySync.snapshot(user) : { cursor: 0, records: [] };
    return {
      schemaVersion: 1,
      profile: prof[0] ? { id: String(prof[0].id), email: String(prof[0].email), name: String(prof[0].name) }
        : { id: user, email: "", name: "" },
      cloudRoles: mapRows(await rowsOf("SELECT role FROM cloud_account_roles WHERE user_id=?", [user]), ["role"]),
      publisherMemberships: mapRows(await rowsOf("SELECT publisher_id,role FROM cloud_publisher_members WHERE user_id=?", [user]), ["publisher_id", "role"]),
      publisherKeysRequested: mapRows(await rowsOf("SELECT id,publisher_id,status FROM cloud_publisher_keys WHERE requested_by=?", [user]), ["id", "publisher_id", "status"]),
      releasesSubmitted: mapRows(await rowsOf("SELECT id,plugin_id,version,target,status FROM cloud_releases WHERE requested_by=?", [user]), ["id", "plugin_id", "version", "target", "status"]),
      uploadsRequested: mapRows(await rowsOf("SELECT id,publisher_id,status FROM cloud_upload_sessions WHERE requested_by=?", [user]), ["id", "publisher_id", "status"]),
      reviewsRecorded: mapRows(await rowsOf("SELECT release_id,decision,reason_code FROM cloud_moderation_events WHERE actor_user_id=?", [user]), ["release_id", "decision", "reason_code"]),
      publicationRequests: mapRows(await rowsOf("SELECT id,release_id,status FROM cloud_publication_requests WHERE requested_by=?", [user]), ["id", "release_id", "status"]),
      ownershipTransfers: mapRows(await rowsOf("SELECT id,publisher_id,status FROM cloud_ownership_transfers WHERE requested_by=? OR recipient_user_id=?", [user, user]), ["id", "publisher_id", "status"]),
      auditEventsByActor: mapRows(await rowsOf("SELECT subject_id,action FROM cloud_audit_events WHERE actor_user_id=?", [user]), ["subject_id", "action"]),
      yanksRecorded: mapRows(await rowsOf("SELECT id,yank_reason FROM cloud_releases WHERE yanked=1 AND requested_by=?", [user]), ["id", "yank_reason"]),
      advisoriesRecorded: mapRows(await rowsOf("SELECT id,advisory_severity,advisory_message,advisory_url FROM cloud_releases WHERE advisory_severity IS NOT NULL AND requested_by=?", [user]), ["id", "advisory_severity", "advisory_message", "advisory_url"]),
      sync: { schemaVersion: 1, cursor: sync.cursor, records: sync.records },
    };
  };
  app.get("/api/v1/me/export", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    return c.json(await accountExport(user));
  });
  app.get("/api/v1/native/me/export", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    return c.json(await accountExport(user));
  });

  // --- Release review / revocation / publish (releases.rs, publication.rs) ---
  app.get("/api/v1/plugins/releases/:id/revocation", async (c) => {
    if (!deps.client) return fail(c, 503);
    const r = await deps.client.execute({
      sql: `SELECT r.plugin_id, r.version, r.target, r.yanked, r.yank_reason,
        r.advisory_severity, r.advisory_message, r.advisory_url, k.status AS key_status
        FROM cloud_releases r JOIN cloud_publisher_keys k ON k.id=r.publisher_key_id WHERE r.id=?`,
      args: [c.req.param("id")],
    });
    const row = r.rows[0] as any | undefined;
    if (!row) return fail(c, 404);
    return c.json({
      id: c.req.param("id"), pluginId: String(row.plugin_id), version: String(row.version),
      target: String(row.target), yanked: Number(row.yanked) === 1,
      yankReason: (row.yank_reason as string | null) ?? null,
      advisory: row.advisory_severity ? {
        severity: String(row.advisory_severity), message: String(row.advisory_message ?? ""),
        url: (row.advisory_url as string | null) ?? null,
      } : null,
      keyRevoked: String(row.key_status) === "revoked",
    });
  });

  app.get("/api/v1/plugins/releases/:id/review", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const rel = await deps.client.execute({
      sql: "SELECT yanked,yank_reason FROM cloud_releases WHERE id=?", args: [c.req.param("id")],
    });
    if (!rel.rows[0]) return fail(c, 404);
    const ev = await deps.client.execute({
      sql: "SELECT decision,reason_code FROM cloud_moderation_events WHERE release_id=? AND actor_user_id=? ORDER BY created_at DESC LIMIT 1",
      args: [c.req.param("id"), user],
    });
    return c.json({
      decision: ev.rows[0] ? String((ev.rows[0] as any).decision) : null,
      reasonCode: ev.rows[0] ? String((ev.rows[0] as any).reason_code) : null,
      yanked: Number((rel.rows[0] as any).yanked) === 1,
      yankReason: ((rel.rows[0] as any).yank_reason as string | null) ?? null,
      advisory: null,
    });
  });

  app.post("/api/v1/plugins/releases/:id/publish", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const role = await deps.client.execute({
      sql: "SELECT 1 AS ok FROM cloud_account_roles WHERE user_id=? AND role IN ('admin','moderator') LIMIT 1",
      args: [user],
    });
    if (!role.rows[0]) return fail(c, 403);
    const rel = await deps.client.execute({
      sql: "SELECT publisher_key_id,requested_by FROM cloud_releases WHERE id=?",
      args: [c.req.param("id")],
    });
    if (!rel.rows[0]) return fail(c, 404);
    const keyReq = await deps.client.execute({
      sql: "SELECT requested_by FROM cloud_publisher_keys WHERE id=?",
      args: [String((rel.rows[0] as any).publisher_key_id)],
    });
    if (String((rel.rows[0] as any).requested_by) === user ||
        String(keyReq.rows[0]?.requested_by ?? "") === user) return fail(c, 403);
    const jobId = crypto.randomUUID();
    await deps.client.execute({
      sql: "INSERT INTO cloud_publication_requests(id,release_id,requested_by,status,created_at) VALUES(?,?,?,?,?)",
      args: [jobId, c.req.param("id"), user, "pending", new Date().toISOString()],
    });
    return c.json({ jobId, status: "pending", processingAvailable: false }, 202);
  });

  // --- Packages v3 (packages.rs) over library kind=package ---
  const pkgVersionOk = (v: string) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v);
  const pkgIdOk = (id: string) => validPluginId(id);
  const pkgCheck = (title: any, items: any): boolean => {
    if (typeof title !== "string" || title.trim() === "" || [...title].length > 120 ||
        [...title].some((ch) => ch < " ")) return false;
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) return false;
    const seen = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== "object") return false;
      const key = `${item.kind} ${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      if (typeof item.required !== "boolean") return false;
      if (item.kind === "plugin") {
        if (typeof item.id !== "string" || !pkgIdOk(item.id)) return false;
        if (typeof item.version !== "string" || !pkgVersionOk(item.version)) return false;
        if (item.revision !== undefined && item.revision !== null) return false;
      } else if (["template", "profile", "overlay"].includes(item.kind)) {
        if (typeof item.id !== "string" || !UUID_RE2.test(item.id)) return false;
        if (item.version !== undefined && item.version !== null) return false;
        if (!Number.isInteger(item.revision) || item.revision < 1) return false;
      } else return false;
    }
    return true;
  };
  const pkgEvaluate = async (user: string, item: any): Promise<string> => {
    const client = deps.client!;
    if (item.kind === "plugin") {
      if (!publishers) return "noActiveGeneration";
      const gen = await publishers.currentGeneration();
      if (!gen) return "noActiveGeneration";
      const manifest = (await publishers.generationManifest(Number(gen.generation))) as any;
      const items = Array.isArray(manifest?.plugins) ? manifest.plugins : [];
      return items.some((p: any) => p.pluginId === item.id && p.version === item.version)
        ? "ready" : "missing";
    }
    if (item.kind === "template" || item.kind === "profile") {
      const r = await client.execute({
        sql: `SELECT d.published_revision FROM cloud_library_documents d
          JOIN cloud_library_versions v ON v.document_id=d.id AND v.revision=d.published_revision
          WHERE d.id=? AND d.kind=? AND v.status='published'`,
        args: [item.id, item.kind],
      });
      const row = r.rows[0] as any | undefined;
      if (!row || row.published_revision === null || row.published_revision === undefined) return "missing";
      return Number(row.published_revision) === item.revision ? "ready" : "revisionChanged";
    }
    // overlay (private): own current revision, or another user's published
    const r = await client.execute({
      sql: "SELECT owner_user_id,revision,published_revision FROM cloud_library_documents WHERE id=? AND kind='overlay'",
      args: [item.id],
    });
    const row = r.rows[0] as any | undefined;
    if (!row) return "missing";
    if (String(row.owner_user_id) === user) {
      return Number(row.revision) === item.revision ? "ready" : "revisionChanged";
    }
    if (row.published_revision === null || row.published_revision === undefined) return "missing";
    return Number(row.published_revision) === item.revision ? "ready" : "revisionChanged";
  };
  const pkgOverlayHasScript = async (user: string, item: any): Promise<boolean> => {
    const client = deps.client!;
    const own = await client.execute({
      sql: `SELECT v.document FROM cloud_library_versions v
        JOIN cloud_library_documents d ON d.id=v.document_id
        WHERE d.id=? AND d.owner_user_id=? AND v.revision=?`,
      args: [item.id, user, item.revision],
    });
    let doc: any = own.rows[0] ? JSON.parse(String((own.rows[0] as any).document)) : null;
    if (!doc) {
      const pub = await client.execute({
        sql: `SELECT v.document FROM cloud_library_versions v
          JOIN cloud_library_documents d ON d.id=v.document_id
          WHERE d.id=? AND v.revision=? AND v.status='published'`,
        args: [item.id, item.revision],
      });
      doc = pub.rows[0] ? JSON.parse(String((pub.rows[0] as any).document)) : null;
    }
    return doc ? ovHasScript(doc) : false;
  };

  app.post("/api/v3/packages", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["title", "items"]);
    if (!body || !pkgCheck(body.title, body.items)) return v3Invalid(c);
    for (const item of body.items) {
      const status = await pkgEvaluate(user, item);
      if (status === "missing" || status === "noActiveGeneration") return v3NotFound(c);
      if (status === "revisionChanged") return v3fail(c, 409, "conflict", "api.conflict");
    }
    const document = {
      packageVersion: 1, title: String(body.title).trim(),
      items: body.items.map((i: any) => ({
        kind: i.kind, id: i.id, version: i.version ?? null,
        revision: i.revision ?? null, required: i.required,
      })),
    };
    try {
      const { id } = await library.create(user, "package", document,
        { slug: `pkg-${crypto.randomUUID().replaceAll("-", "")}` });
      return c.json({ id, revision: 1, status: "draft", packageVersion: 1 }, 201);
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/packages", async (c) => {
    const user = await requireUser(c);
    if (!user || !library || !deps.client) return fail(c, user ? 503 : 401);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return v3Invalid(c);
    let afterC: string | null = null, afterI: string | null = null;
    const cursorRaw = c.req.query("cursor");
    if (cursorRaw !== undefined) {
      try {
        const cur = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8")) as any;
        if (cur.k !== "packages" || typeof cur.c !== "string" || typeof cur.i !== "string") return v3Invalid(c);
        afterC = cur.c; afterI = cur.i;
      } catch { return v3Invalid(c); }
    }
    const r = await deps.client.execute({
      sql: `SELECT d.id, v.title, d.revision, d.created_at, v.document
        FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id AND v.revision=d.revision
        WHERE d.owner_user_id=? AND d.kind='package'
        ${afterC ? "AND (d.created_at<? OR (d.created_at=? AND d.id<?))" : ""}
        ORDER BY d.created_at DESC, d.id DESC LIMIT ?`,
      args: afterC ? [user, afterC, afterC, afterI, limit + 1] : [user, limit + 1],
    });
    const rows = r.rows as any[];
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const items = page.map((row) => {
      const doc = JSON.parse(String(row.document));
      return { id: String(row.id), title: String(row.title), revision: Number(row.revision),
        createdAt: String(row.created_at), itemCount: Array.isArray(doc.items) ? doc.items.length : 0 };
    });
    const nextCursor = more && page.length
      ? Buffer.from(JSON.stringify({ k: "packages", c: String(page[page.length - 1]!.created_at), i: String(page[page.length - 1]!.id) }), "utf8").toString("base64url")
      : null;
    return c.json({ items, nextCursor });
  });

  app.get("/api/v3/packages/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    try {
      const rec = await library.getOwned(user, c.req.param("id"));
      if (rec.kind !== "package") return v3NotFound(c);
      return c.json({ id: rec.id, revision: rec.revision, document: rec.document });
    } catch (e) { return ovFail(c, e); }
  });

  app.delete("/api/v3/packages/:id", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    try {
      await library.deleteAny(user, c.req.param("id"), "package");
      return c.json({ id: c.req.param("id"), deleted: true });
    } catch (e) { return ovFail(c, e); }
  });

  app.get("/api/v3/packages/:id/preflight", async (c) => {
    const user = await requireUser(c);
    if (!user || !library) return fail(c, user ? 503 : 401);
    if (!UUID_RE2.test(c.req.param("id"))) return v3Invalid(c);
    let rec;
    try {
      rec = await library.getOwned(user, c.req.param("id"));
    } catch (e) { return ovFail(c, e); }
    if (rec.kind !== "package") return v3NotFound(c);
    const items = ((rec.document as any)?.items ?? []) as any[];
    const report: any[] = [];
    const blocking: any[] = [];
    let requiresScriptReview = false;
    for (const item of items) {
      const status = await pkgEvaluate(user, item);
      const ready = status === "ready";
      if (item.required && !ready) blocking.push({ kind: item.kind, id: item.id, status });
      const hasScript = item.kind === "overlay" && ready ? await pkgOverlayHasScript(user, item) : false;
      requiresScriptReview = requiresScriptReview || hasScript;
      report.push({
        kind: item.kind, id: item.id, version: item.version ?? null, revision: item.revision ?? null,
        required: item.required, status, hasScript,
        permissions: item.kind === "plugin" ? "reviewRequired" : hasScript ? "scriptReviewRequired" : "none",
        activation: item.kind === "plugin" ? "notApplicable" : "disabledUntilExplicit",
      });
    }
    return c.json({ packageVersion: 1, items: report, blocking,
      canApply: blocking.length === 0, requiresScriptReview, applyMode: "clientJournal" });
  });

  // --- Leave role + admin account-plan (account.rs, plans.rs) ---
  app.delete("/api/v1/me/roles/:role", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const role = c.req.param("role");
    if (role !== "admin" && role !== "moderator") return fail(c, 404);
    await deps.client.execute({
      sql: "DELETE FROM cloud_account_roles WHERE user_id=? AND role=?", args: [user, role],
    });
    return c.body(null, 204);
  });

  app.post("/api/v1/admin/account-plan", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin.user) return fail(c, admin.status);
    if (!deps.client) return fail(c, 503);
    const body = await ovBody(c, ["userId", "plan"]);
    if (!body || typeof body.userId !== "string" ||
        !["free", "pro", "max"].includes(body.plan)) return fail(c, 400);
    const exists = await deps.client.execute({
      sql: "SELECT id FROM users WHERE id=?", args: [body.userId],
    });
    if (!exists.rows[0]) return fail(c, 404);
    await deps.client.execute({
      sql: "UPDATE users SET plan=? WHERE id=?",
      args: [body.plan, body.userId],
    });
    return c.body(null, 204);
  });

  // --- Temporary log approvals (temporary_log_approval.rs) ---
  // Explicit opt-in (TEMPORARY_LOG_APPROVALS=true): an admin starts a
  // challenge, receives an 8-digit code out-of-band (server log, like the
  // Rust tracing warn), and confirms within 5 minutes to approve a pending
  // publisher/key. Single-use, 5 attempts max, bound to admin+session.
  const tlaErr = (c: any, status: number, code: string) => c.json({ error: code }, status);
  const tlaEnabled = () => process.env.TEMPORARY_LOG_APPROVALS === "true";
  const tlaSecret = () =>
    process.env.BETTER_AUTH_SECRET?.trim() || process.env.AUTH_SECRET?.trim() || "local-dev-secret";
  const tlaDigest = (challengeId: string, code: string): string => {
    const secret = tlaSecret();
    const h = createHash("sha256");
    h.update(Buffer.from("cloud-temporary-log-approval-v1\0", "utf8"));
    const len = Buffer.alloc(8);
    len.writeBigUInt64BE(BigInt(Buffer.byteLength(secret, "utf8")));
    h.update(len);
    h.update(Buffer.from(secret, "utf8"));
    h.update(Buffer.from(challengeId.replaceAll("-", ""), "hex"));
    h.update(Buffer.from(code, "utf8"));
    return h.digest("hex");
  };
  const tlaCode = (): string => {
    for (;;) {
      const bytes = crypto.randomUUID().replaceAll("-", "");
      const n = parseInt(bytes.slice(0, 8), 16);
      if (n < 4_200_000_000) return String(n % 100_000_000).padStart(8, "0");
    }
  };
  const tlaSession = (c: any): string =>
    createHash("sha256").update(authSession(c), "utf8").digest("hex");
  const tlaAdmin = async (c: any): Promise<any> => {
    const user = await requireUser(c);
    if (!user || !deps.client) return null;
    const roles = await rolesOf(user);
    if (!roles.includes("admin")) return tlaErr(c, 403, "forbidden");
    return user;
  };

  app.get("/api/v1/admin/temporary-log-approvals", async (c) => {
    if (!deps.client) return fail(c, 503);
    const user = await tlaAdmin(c);
    if (user instanceof Response) return user;
    if (!user) return tlaErr(c, 401, "unauthorized");
    return c.json({ enabled: tlaEnabled() });
  });

  app.post("/api/v1/admin/temporary-log-approvals", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    if (!tlaEnabled()) return tlaErr(c, 404, "not_found");
    const admin = await tlaAdmin(c);
    if (admin instanceof Response) return admin;
    if (!admin) return tlaErr(c, 403, "forbidden");
    const body = await ovBody(c, ["publisherId", "keyId"]);
    if (!body || typeof body.publisherId !== "string" || !UUID_RE2.test(body.publisherId) ||
        (body.keyId !== undefined && body.keyId !== null &&
         (typeof body.keyId !== "string" || !UUID_RE2.test(body.keyId)))) {
      return tlaErr(c, 400, "invalid_request");
    }
    const client = deps.client;
    await client.execute({
      sql: "DELETE FROM cloud_temporary_log_approvals WHERE expires_at < ?",
      args: [new Date(Date.now() - 24 * 3600_000).toISOString()],
    }).catch(() => {});
    const pub = await client.execute({
      sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [body.publisherId],
    });
    if (!pub.rows[0]) return tlaErr(c, 404, "not_found");
    const pubStatus = String((pub.rows[0] as any).status);
    let fingerprint: string | null = null;
    if (body.keyId) {
      const key = await client.execute({
        sql: "SELECT fingerprint,status FROM cloud_publisher_keys WHERE id=? AND publisher_id=?",
        args: [body.keyId, body.publisherId],
      });
      if (!key.rows[0]) return tlaErr(c, 404, "not_found");
      if (pubStatus !== "approved" || String((key.rows[0] as any).status) !== "pending") {
        return tlaErr(c, 409, "conflict");
      }
      fingerprint = String((key.rows[0] as any).fingerprint);
    } else if (pubStatus !== "pending") {
      return tlaErr(c, 409, "conflict");
    }
    const challengeId = crypto.randomUUID();
    const code = tlaCode();
    const now = new Date();
    await client.execute({
      sql: "INSERT INTO cloud_temporary_log_approvals(id,actor_user_id,session_id,publisher_id,key_id,code_digest,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
      args: [challengeId, user, tlaSession(c), body.publisherId, body.keyId ?? null,
        tlaDigest(challengeId, code), new Date(now.getTime() + 300_000).toISOString(), now.toISOString()],
    });
    console.warn(`TEMPORARY operator approval code challenge=${challengeId} code=${code} expires in five minutes`);
    return c.json({ challengeId, expiresIn: 300, fingerprint,
      ...(deps.allowSeed ? { code } : {}) });
  });

  app.post("/api/v1/admin/temporary-log-approvals/:id/confirm", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    if (!tlaEnabled()) return tlaErr(c, 404, "not_found");
    const admin = await tlaAdmin(c);
    if (admin instanceof Response) return admin;
    if (!admin) return tlaErr(c, 403, "forbidden");
    const id = c.req.param("id");
    if (!UUID_RE2.test(id)) return tlaErr(c, 404, "not_found");
    const body = await ovBody(c, ["code"]);
    if (!body || typeof body.code !== "string" || !/^\d{8}$/.test(body.code)) {
      return tlaErr(c, 400, "invalid_code");
    }
    const client = deps.client;
    const row = (await client.execute({
      sql: "SELECT publisher_id,key_id,code_digest,attempts,consumed_at,expires_at FROM cloud_temporary_log_approvals WHERE id=? AND actor_user_id=? AND session_id=?",
      args: [id, user, tlaSession(c)],
    })).rows[0] as any | undefined;
    if (!row) return tlaErr(c, 404, "not_found");
    const expired = String(row.expires_at) <= new Date().toISOString();
    if (row.consumed_at || expired || Number(row.attempts) >= 5) {
      return tlaErr(c, 403, "expired_or_used");
    }
    if (String(row.code_digest) !== tlaDigest(id, body.code)) {
      await client.execute({
        sql: "UPDATE cloud_temporary_log_approvals SET attempts=attempts+1 WHERE id=?", args: [id],
      });
      return tlaErr(c, 403, "invalid_code");
    }
    const publisherId = String(row.publisher_id);
    const keyId = (row.key_id as string | null) ?? null;
    const pub = await client.execute({
      sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [publisherId],
    });
    const pubStatus = pub.rows[0] ? String((pub.rows[0] as any).status) : null;
    let action: string;
    if (keyId) {
      if (pubStatus !== "approved") return tlaErr(c, 409, "conflict");
      const upd = await client.execute({
        sql: "UPDATE cloud_publisher_keys SET status='approved' WHERE id=? AND publisher_id=? AND status='pending'",
        args: [keyId, publisherId],
      });
      if (upd.rowsAffected !== 1) return tlaErr(c, 409, "conflict");
      action = "publisher_key.temporary_operator_approved";
    } else {
      if (pubStatus !== "pending") return tlaErr(c, 409, "conflict");
      await client.execute({
        sql: "UPDATE cloud_publishers SET status='approved' WHERE id=?", args: [publisherId],
      });
      action = "publisher.temporary_operator_approved";
    }
    await client.execute({
      sql: "UPDATE cloud_temporary_log_approvals SET consumed_at=? WHERE id=?",
      args: [new Date().toISOString(), id],
    });
    await client.execute({
      sql: "INSERT INTO cloud_audit_events(id,actor_user_id,publisher_id,subject_id,action,created_at) VALUES(?,?,?,?,?,?)",
      args: [crypto.randomUUID(), user, publisherId, keyId, action, new Date().toISOString()],
    });
    return c.body(null, 204);
  });

  // --- Managed integrations (integrations.rs): signed webhook provider ---
  const intSealingKey = (): Buffer | null => {
    const raw = process.env.INTEGRATION_SECRET_KEY?.trim();
    if (raw) {
      try {
        const bytes = Buffer.from(raw, "base64");
        if (bytes.length === 32) return bytes;
      } catch { /* fall through to derived key */ }
    }
    const authSecret = process.env.AUTH_SECRET?.trim();
    if (!authSecret || authSecret.length < 32) return null;
    return createHmac("sha256", Buffer.from(authSecret, "utf8"))
      .update(Buffer.from("tiktools.integration.sealing.v1", "utf8")).digest();
  };
  const intMisconfigured = (c: any) => v3fail(c, 503, "misconfigured", "api.misconfigured");
  const intUnsupported = (c: any) => v3fail(c, 501, "unsupported", "api.unsupported");
  const intUnauthorized = (c: any) => v3fail(c, 401, "unauthorized", "api.unauthorized");
  const intSeal = (key: Buffer, connectionId: string, plaintext: Buffer): Buffer => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(connectionId.replaceAll("-", ""), "hex"));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([nonce, ct, cipher.getAuthTag()]);
  };
  const intOpen = (key: Buffer, connectionId: string, sealed: Buffer): Buffer | null => {
    if (sealed.length < 12 + 16) return null;
    try {
      const nonce = sealed.subarray(0, 12);
      const tag = sealed.subarray(sealed.length - 16);
      const ct = sealed.subarray(12, sealed.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(Buffer.from(connectionId.replaceAll("-", ""), "hex"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch { return null; }
  };

  app.get("/api/v3/integrations/providers", (c) => {
    const published = intSealingKey()
      ? [{ id: "webhook", deliveryPath: "/api/v3/integrations/webhook/{connectionId}/deliveries" }]
      : [];
    return c.json({ apiVersion: 3, providers: published });
  });

  app.get("/api/v3/integrations/connections", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "SELECT id,provider,label,status,created_at FROM cloud_integration_connections WHERE owner_user_id=? ORDER BY created_at DESC,id ASC LIMIT 100",
      args: [user],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), provider: String(row.provider), label: String(row.label),
      status: String(row.status), createdAt: String(row.created_at),
    }));
    return c.json({ apiVersion: 3, items });
  });

  app.post("/api/v3/integrations/:provider_id/connect", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    if (c.req.param("provider_id") !== "webhook") return intUnsupported(c);
    const key = intSealingKey();
    if (!key) return intMisconfigured(c);
    const body = await ovBody(c, ["label"]);
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    if (!body || label === "" || [...label].length > 120 || [...label].some((ch) => ch < " ")) {
      return v3Invalid(c);
    }
    const secret = randomBytes(32).toString("hex");
    const id = crypto.randomUUID();
    await deps.client.execute({
      sql: "INSERT INTO cloud_integration_connections(id,owner_user_id,provider,label,secret_sealed,status,created_at) VALUES(?,?,?,?,?,'active',?)",
      args: [id, user, "webhook", label, intSeal(key, id, Buffer.from(secret, "utf8")), new Date().toISOString()],
    });
    return c.json({
      connectionId: id, provider: "webhook", label, secret,
      deliveryPath: `/api/v3/integrations/webhook/${id}/deliveries`,
      signature: {
        header: "x-tiktools-signature", timestamp: "x-tiktools-timestamp",
        delivery: "x-tiktools-delivery", algorithm: "hmac-sha256",
        input: "timestamp + \".\" + raw body", format: "sha256=<hex>", maxSkewSeconds: 300,
      },
    }, 201);
  });

  app.delete("/api/v3/integrations/connections/:connection_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const id = c.req.param("connection_id");
    if (!UUID_RE2.test(id)) return v3Invalid(c);
    const upd = await deps.client.execute({
      sql: "UPDATE cloud_integration_connections SET status='revoked',secret_sealed=NULL,revoked_at=? WHERE id=? AND owner_user_id=? AND status='active'",
      args: [new Date().toISOString(), id, user],
    });
    if (upd.rowsAffected > 0) return c.json({ id, status: "revoked" });
    const exists = await deps.client.execute({
      sql: "SELECT 1 AS ok FROM cloud_integration_connections WHERE id=? AND owner_user_id=?",
      args: [id, user],
    });
    if (!exists.rows[0]) return v3NotFound(c);
    return c.json({ id, status: "revoked" });
  });

  app.get("/api/v3/integrations/connections/:connection_id/events", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const id = c.req.param("connection_id");
    if (!UUID_RE2.test(id)) return v3Invalid(c);
    const owned = await deps.client.execute({
      sql: "SELECT 1 AS ok FROM cloud_integration_connections WHERE id=? AND owner_user_id=?",
      args: [id, user],
    });
    if (!owned.rows[0]) return v3NotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT delivery_id,payload,received_at FROM cloud_integration_events WHERE connection_id=? ORDER BY received_at DESC LIMIT 200",
      args: [id],
    });
    const items = (r.rows as any[]).map((row) => ({
      deliveryId: String(row.delivery_id), receivedAt: String(row.received_at),
      payload: JSON.parse(String(row.payload)),
    }));
    return c.json({ apiVersion: 3, items });
  });

  app.post("/api/v3/integrations/connections/:connection_id/operations/:operation_id", (c) =>
    intUnsupported(c));

  app.post("/api/v3/integrations/webhook/:connection_id/deliveries", async (c) => {
    if (!deps.client) return fail(c, 503);
    const key = intSealingKey();
    if (!key) return intMisconfigured(c);
    const id = c.req.param("connection_id");
    if (!UUID_RE2.test(id)) return v3Invalid(c);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, "utf8") > 64 * 1024) return v3Invalid(c);
    const timestamp = c.req.header("x-tiktools-timestamp");
    const delivery = c.req.header("x-tiktools-delivery");
    const signature = c.req.header("x-tiktools-signature");
    if (!timestamp || !delivery || !signature) return intUnauthorized(c);
    const validDelivery = delivery.length >= 1 && delivery.length <= 128 &&
      /^[A-Za-z0-9\-_.:]+$/.test(delivery);
    const tsSeconds = Number(timestamp);
    const now = Math.floor(Date.now() / 1000);
    if (!validDelivery || !Number.isInteger(tsSeconds) || Math.abs(now - tsSeconds) > 300) {
      return intUnauthorized(c);
    }
    const sealedRow = await deps.client.execute({
      sql: "SELECT secret_sealed FROM cloud_integration_connections WHERE id=? AND status='active'",
      args: [id],
    });
    const sealed = sealedRow.rows[0] ? (sealedRow.rows[0] as any).secret_sealed : null;
    if (!sealed) return intUnauthorized(c);
    const sealedBuf = sealed instanceof Uint8Array ? Buffer.from(sealed) : Buffer.from(sealed as ArrayBuffer);
    const secret = intOpen(key, id, sealedBuf);
    if (!secret) return intUnauthorized(c);
    const hexPart = signature.startsWith("sha256=") ? signature.slice(7) : "";
    if (!hexPart || !/^[0-9a-fA-F]+$/.test(hexPart) || hexPart.length % 2 !== 0) {
      return intUnauthorized(c);
    }
    const provided = Buffer.from(hexPart, "hex");
    const expected = createHmac("sha256", secret)
      .update(Buffer.from(timestamp, "utf8")).update(Buffer.from(".", "utf8"))
      .update(Buffer.from(raw, "utf8")).digest();
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return intUnauthorized(c);
    }
    let payload: any;
    try { payload = JSON.parse(raw); } catch { return v3Invalid(c); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return v3Invalid(c);
    const ins = await deps.client.execute({
      sql: "INSERT INTO cloud_integration_events(connection_id,delivery_id,payload,received_at) VALUES(?,?,?,?) ON CONFLICT(connection_id,delivery_id) DO NOTHING",
      args: [id, delivery, JSON.stringify(payload), new Date().toISOString()],
    });
    if (ins.rowsAffected === 0) return c.json({ accepted: true, duplicate: true }, 200);
    await deps.client.execute({
      sql: "DELETE FROM cloud_integration_events WHERE connection_id=? AND delivery_id IN (SELECT delivery_id FROM cloud_integration_events WHERE connection_id=? ORDER BY received_at DESC LIMIT -1 OFFSET 200)",
      args: [id, id],
    }).catch(() => {});
    return c.json({ accepted: true, duplicate: false }, 202);
  });

  // --- Local quarantine objects (local_objects.rs + cloud-storage local) ---
  // Short-lived signed capabilities over STORAGE_LOCAL_DIR. Without the
  // env configured both routes answer 404, like the Rust backend with no
  // object storage. Object files are content-addressed by key hash and
  // verified by size+sha256 on every read, mirroring LocalStore.
  const qLocalSecret = (): Buffer | null => {
    const base = process.env.AUTH_SECRET?.trim() ?? "";
    if (Buffer.byteLength(base, "utf8") < 32) return null;
    let origin = "http://localhost:3000";
    try { origin = new URL(process.env.APP_ORIGIN?.trim() || origin).origin; } catch { return null; }
    return createHmac("sha256", Buffer.from(base, "utf8"))
      .update(Buffer.from("remake-local-origin-v1\n", "utf8"))
      .update(Buffer.from(origin, "utf8")).digest();
  };
  const qSign = (secret: Buffer, message: string): string =>
    createHmac("sha256", secret)
      .update(Buffer.from("remake-local-object-v1\n", "utf8"))
      .update(Buffer.from(message, "utf8")).digest("hex");
  const qVerify = (secret: Buffer, message: string, expires: number, maxTtl: number, signature: string): boolean => {
    const now = Math.floor(Date.now() / 1000);
    if (!/^[0-9a-f]{64}$/.test(signature)) return false;
    if (expires <= now || expires > now + maxTtl) return false;
    const expected = Buffer.from(qSign(secret, message), "hex");
    const provided = Buffer.from(signature, "hex");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };
  const qRoot = () => process.env.STORAGE_LOCAL_DIR?.trim() || null;
  const qPathFor = (root: string, key: string) =>
    `${root}/object-${createHash("sha256").update(key, "utf8").digest("hex")}`;
  let qInflight = 0;

  app.put("/api/v1/local-objects/quarantine/:publisher/:upload", async (c) => {
    const root = qRoot();
    if (!root) return fail(c, 404);
    const secret = qLocalSecret();
    if (!secret) return fail(c, 503);
    const publisher = c.req.param("publisher");
    const upload = c.req.param("upload");
    if (!UUID_RE2.test(publisher) || !UUID_RE2.test(upload)) return fail(c, 400);
    const q = new URL(c.req.url).searchParams;
    const keys = [...q.keys()];
    if (keys.some((k) => !["expires", "size", "sha256", "signature"].includes(k))) return fail(c, 400);
    const expires = Number(q.get("expires"));
    const size = Number(q.get("size"));
    const sha256 = q.get("sha256") ?? "";
    const signature = q.get("signature") ?? "";
    const key = `quarantine/${publisher}/${upload}`;
    if (!Number.isInteger(expires) || !Number.isInteger(size) || size < 1 || size > 128 * 1024 * 1024 ||
        !/^[0-9a-f]{64}$/.test(sha256) ||
        !qVerify(secret, `upload\n${key}\n${size}\n${sha256}\n${expires}`, expires, 300, signature)) {
      return fail(c, 403);
    }
    const checksumB64 = Buffer.from(sha256, "hex").toString("base64");
    if (c.req.header("content-length") !== String(size) ||
        c.req.header("if-none-match") !== "*" ||
        c.req.header("x-amz-checksum-sha256") !== checksumB64 ||
        c.req.header("content-encoding") !== undefined) {
      return fail(c, 400);
    }
    if (qInflight >= 2) return fail(c, 503);
    qInflight++;
    try {
      const body = Buffer.from(await c.req.arrayBuffer());
      const digest = createHash("sha256").update(body).digest("hex");
      if (body.length !== size || digest !== sha256) return fail(c, 422);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const target = qPathFor(root, key);
      const temp = `${root}/.tmp-${crypto.randomUUID()}`;
      writeFileSync(temp, body, { mode: 0o600 });
      try {
        linkSync(temp, target);
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        const existing = readFileSync(target);
        const existingDigest = createHash("sha256").update(existing).digest("hex");
        if (existing.length !== size || existingDigest !== sha256) {
          unlinkSync(temp);
          return fail(c, 422);
        }
      }
      unlinkSync(temp);
      return c.body(null, 200);
    } catch {
      return fail(c, 422);
    } finally {
      qInflight--;
    }
  });

  app.get("/api/v1/local-inspection/quarantine/:publisher/:upload", async (c) => {
    const root = qRoot();
    if (!root) return fail(c, 404);
    const secret = qLocalSecret();
    if (!secret) return fail(c, 503);
    const publisher = c.req.param("publisher");
    const upload = c.req.param("upload");
    if (!UUID_RE2.test(publisher) || !UUID_RE2.test(upload)) return fail(c, 400);
    const q = new URL(c.req.url).searchParams;
    const keys = [...q.keys()];
    if (keys.some((k) => !["expires", "version", "signature"].includes(k))) return fail(c, 400);
    const expires = Number(q.get("expires"));
    const version = q.get("version") ?? "";
    const signature = q.get("signature") ?? "";
    const key = `quarantine/${publisher}/${upload}`;
    if (!Number.isInteger(expires) || !/^[0-9a-f]{64}$/.test(version) ||
        !qVerify(secret, `inspect\n${key}\n${version}\n${expires}`, expires, 60, signature)) {
      return fail(c, 403);
    }
    if (qInflight >= 2) return fail(c, 503);
    qInflight++;
    try {
      const path = qPathFor(root, key);
      let stat;
      try { stat = statSync(path); } catch { return fail(c, 503); }
      if (!stat.isFile()) return fail(c, 503);
      const bytes = readFileSync(path);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== version) return fail(c, 503);
      c.header("content-type", "application/octet-stream");
      c.header("content-disposition", "attachment");
      c.header("cache-control", "no-store");
      return c.body(bytes, 200);
    } finally {
      qInflight--;
    }
  });

  // --- Desktop login pages (web.rs) + remote discovery config ---
  const webAsset = (name: string): string | null => {
    const candidates = [
      `${import.meta.dir}/../../../crates/cloud-api/web/dist/${name}`,
      `${process.cwd()}/crates/cloud-api/web/dist/${name}`,
      `${import.meta.dir}/../web/dist/${name}`,
    ];
    for (const path of candidates) {
      try { return readFileSync(path, "utf8"); } catch { /* next candidate */ }
    }
    return null;
  };
  const webPage = (c: any, body: string, contentType: string) => {
    c.header("content-type", contentType);
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return c.body(body);
  };
  app.get("/", (c) => {
    const html = webAsset("index.html");
    return html === null ? fail(c, 404) : webPage(c, html, "text/html; charset=utf-8");
  });
  app.get("/desktop/login", (c) => {
    const html = webAsset("index.html");
    return html === null ? fail(c, 404) : webPage(c, html, "text/html; charset=utf-8");
  });
  app.get("/desktop/login.js", (c) => {
    const js = webAsset("login.js");
    return js === null ? fail(c, 404) : webPage(c, js, "text/javascript; charset=utf-8");
  });
  app.get("/desktop/login.css", (c) => {
    const css = webAsset("login.css");
    return css === null ? fail(c, 404) : webPage(c, css, "text/css; charset=utf-8");
  });

  const remoteRelayUrls = (): string[] | null => {
    const raw = process.env.PEER_RELAY_URLS ?? "";
    const urls: string[] = [];
    for (const value of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      let url: URL;
      try { url = new URL(value); } catch { return null; }
      if (value.length > 2048 || url.protocol !== "https:" || !url.hostname ||
          url.username || url.password || url.search || url.hash || url.pathname !== "/") {
        return null;
      }
      if (!urls.includes(url.origin)) urls.push(url.origin);
    }
    return urls;
  };
  const remoteStunUrls = (): string[] | null => {
    const raw = process.env.RTC_STUN_URLS ?? "";
    const urls: string[] = [];
    for (const value of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!value.startsWith("stun:")) return null;
      let url: URL;
      try { url = new URL(`udp://${value.slice(5)}`); } catch { return null; }
      if (value.length > 2048 || [...value].some((ch) => ch < " ") || !url.hostname ||
          url.username || url.password || url.pathname !== "/" && url.pathname !== "" ||
          url.search || url.hash || url.port === "0") {
        return null;
      }
      if (!urls.includes(value)) urls.push(value);
      if (urls.length > 8) return null;
    }
    return urls;
  };

  app.get("/api/v3/remote/peer-config", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    const relayUrls = remoteRelayUrls();
    if (relayUrls === null) return v3fail(c, 503, "misconfigured", "api.misconfigured");
    return c.json({ protocolVersion: 1, alpn: "tiktools/collaboration/1", relayUrls, maxOfflineSeconds: 28800 });
  });

  app.get("/api/v3/remote/rtc-config", async (c) => {
    const user = await requireUser(c);
    if (!user) return fail(c, 401);
    const stunUrls = remoteStunUrls();
    if (stunUrls === null) return v3fail(c, 503, "misconfigured", "api.misconfigured");
    return c.json({ protocolVersion: 1, stunUrls });
  });

  app.get("/api/v3/remote/people", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const params = new URL(c.req.url).searchParams;
    if ([...params.keys()].some((k) => k !== "q")) return v3Invalid(c);
    const q = (params.get("q") ?? "").trim().toLowerCase();
    if ([...q].length < 3 || [...q].length > 64 || q.includes("@") ||
        [...q].some((ch) => ch < " ")) return v3Invalid(c);
    const pattern = `${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const r = await deps.client.execute({
      sql: `SELECT * FROM (SELECT id,substr(substr(email,1,instr(email,'@')-1),1,128) AS nickname,count(*) OVER (PARTITION BY lower(substr(email,1,instr(email,'@')-1)))>1 AS ambiguous FROM users WHERE lower(substr(email,1,instr(email,'@')-1)) LIKE ?) candidates WHERE id<>? ORDER BY lower(nickname),id LIMIT 10`,
      args: [pattern, user],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), nickname: String(row.nickname), ambiguous: Number(row.ambiguous) !== 0,
    }));
    return c.json({ items });
  });

  // --- Remote control core (remote/hosts.rs, remote/peers.rs) ---
  // Devices, hosts, proof-of-possession challenges and peer endpoints over
  // cloud_remote_* (schema ported from sqlite_remote_schema.rs). The relay
  // socket/tickets/sessions land in later slices; `online` is therefore
  // false here (no relay leases exist in the replica yet).
  const rmInvalid = (c: any) => v3Invalid(c);
  const rmNotFound = (c: any) => v3NotFound(c);
  const rmForbidden = (c: any) => v3fail(c, 403, "forbidden", "api.forbidden");
  const rmConflict = (c: any) => v3fail(c, 409, "conflict", "api.conflict");
  const rmExpired = (c: any) => v3fail(c, 410, "expired", "api.expired");
  const rmUnauthorized = (c: any) => v3fail(c, 401, "unauthorized", "api.unauthorized");
  const rmUnsupported = (c: any) => intUnsupported(c);
  const rmTempFail = (c: any) => v3fail(c, 503, "temporaryFailure", "api.temporaryFailure", true);
  const rmName = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    if (t === "" || [...t].length > 120 || [...t].some((ch) => ch < " ")) return null;
    return t;
  };
  const rmB64UrlDecode = (s: string): Buffer => {
    const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
    return Buffer.from(s.replaceAll("-", "+").replaceAll("_", "/") + pad, "base64");
  };
  const rmDecodePubkey = (raw: string): Buffer | null => {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    const bytes = rmB64UrlDecode(raw);
    return bytes.length === 32 ? bytes : null;
  };
  const rmVerifyProof = (raw32: Buffer, message: Buffer, signatureB64: string): boolean => {
    try {
      const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw32]);
      const key = createPublicKey({ key: der, format: "der", type: "spki" });
      const sig = rmB64UrlDecode(signatureB64);
      if (sig.length !== 64) return false;
      return verifyEd25519Sig(null, message, key, sig);
    } catch { return false; }
  };
  const rmProofMessage = (purpose: string, nonce: Buffer, bindingSha256: string): Buffer =>
    Buffer.from(`tiktools.remote.v1\n${purpose}\n${nonce.toString("base64url")}\n${bindingSha256}`, "utf8");
  const rmBindingDigest = (binding: unknown): string =>
    createHash("sha256").update(canonical(binding), "utf8").digest("hex");
  const rmAudit = async (tx: any, actor: string, hostId: string | null, action: string, subject: string) => {
    await tx.execute({
      sql: "INSERT INTO cloud_remote_audit(id,actor_user_id,host_id,action,subject_id,created_at) VALUES(?,?,?,?,?,?)",
      args: [crypto.randomUUID(), actor, hostId, action, subject, new Date().toISOString()],
    });
  };
  const rmHostRow = async (user: string, hostId: string) => {
    const r = await deps.client!.execute({
      sql: "SELECT id,name,status,protocol_version,revision FROM cloud_remote_hosts WHERE id=? AND owner_user_id=?",
      args: [hostId, user],
    });
    return r.rows[0] as any | undefined;
  };
  const rmHostView = (row: any) => ({
    id: String(row.id), name: String(row.name), status: String(row.status),
    protocolVersion: Number(row.protocol_version), revision: Number(row.revision), online: false,
  });

  // Enrollment binding checks (hosts::check_enroll_binding).
  const rmCheckEnrollBinding = async (c: any, user: string, binding: any) => {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return rmInvalid(c);
    const label = rmName(binding.label);
    if (label === null) return rmInvalid(c);
    if (typeof binding.publicKey !== "string" || !rmDecodePubkey(binding.publicKey)) return rmInvalid(c);
    if (binding.kind === "controller") {
      if (binding.hostId !== undefined) return rmInvalid(c);
      return null;
    }
    if (binding.kind === "host") {
      if (typeof binding.hostId !== "string" || !UUID_RE2.test(binding.hostId)) return rmInvalid(c);
      const row = await rmHostRow(user, binding.hostId);
      if (!row) return rmNotFound(c);
      if (String(row.status) !== "active") return rmForbidden(c);
      return null;
    }
    return rmInvalid(c);
  };

  // Peer binding parse + relay checks (peers::binding/check_relays).
  const rmParsePeerBinding = (_c: any, binding: any) => {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
    const keys = Object.keys(binding);
    if (keys.some((k) => !["deviceId", "endpointId", "addresses", "relayUrls", "expectedRevision"].includes(k))) return null;
    const { deviceId, endpointId, addresses, relayUrls = [], expectedRevision } = binding;
    if (typeof deviceId !== "string" || !UUID_RE2.test(deviceId)) return null;
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) return null;
    if (!Array.isArray(addresses) || addresses.length > 8) return null;
    if (typeof endpointId !== "string" || !/^[0-9a-f]{64}$/.test(endpointId)) return null;
    for (const addr of addresses) {
      if (typeof addr !== "string") return null;
      const m = addr.match(/^\[([^\]]+)\]:(\d+)$/) ?? addr.match(/^(.+):(\d+)$/);
      if (!m) return null;
      const port = Number(m[2]);
      const ip = m[1]!;
      if (port < 1 || port > 65535) return null;
      if (ip === "0.0.0.0" || ip === "::") return null;
      if (/^22[4-9]\./.test(ip) || /^23\d\./.test(ip) || ip.toLowerCase().startsWith("ff")) return null;
      if (!/^[0-9a-fA-F:.]+$/.test(ip)) return null;
    }
    if (!Array.isArray(relayUrls)) return null;
    return { deviceId, endpointId, addresses, relayUrls, expectedRevision, endpointKey: Buffer.from(endpointId, "hex") };
  };
  const rmCheckRelays = (c: any, relayUrls: string[]): any => {
    if (relayUrls.length > 4) return rmInvalid(c);
    const configured = remoteRelayUrls();
    if (configured === null) return rmTempFail(c);
    for (const raw of relayUrls) {
      if (typeof raw !== "string") return rmInvalid(c);
      let url: URL;
      try { url = new URL(raw); } catch { return rmInvalid(c); }
      if (raw.length > 2048 || url.protocol !== "https:" || url.username || url.password ||
          url.pathname !== "/" || url.search || url.hash || !configured.includes(url.origin)) {
        return rmInvalid(c);
      }
    }
    return null;
  };
  const rmPeerDeviceExists = async (user: string, deviceId: string): Promise<boolean> => {
    const r = await deps.client!.execute({
      sql: "SELECT EXISTS(SELECT 1 FROM cloud_remote_devices d LEFT JOIN cloud_remote_hosts h ON h.id=d.host_id WHERE d.id=? AND d.owner_user_id=? AND d.status='active' AND (d.kind='controller' OR h.status='active')) AS ok",
      args: [deviceId, user],
    });
    return Number((r.rows[0] as any)?.ok ?? 0) === 1;
  };

  app.post("/api/v3/remote/challenges", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["purpose", "binding"]);
    if (!body || typeof body.purpose !== "string" || body.binding === undefined) return rmInvalid(c);
    if (body.purpose === "enroll") {
      const err = await rmCheckEnrollBinding(c, user, body.binding);
      if (err) return err;
    } else if (body.purpose === "peer") {
      const parsed = rmParsePeerBinding(c, body.binding);
      if (!parsed) return rmInvalid(c);
      const err = rmCheckRelays(c, parsed.relayUrls);
      if (err) return err;
      if (!(await rmPeerDeviceExists(user, parsed.deviceId))) return rmNotFound(c);
    } else if (body.purpose === "peer-grant") {
      const b = body.binding;
      if (!b || typeof b !== "object" || Array.isArray(b) ||
          Object.keys(b).some((k) => !["hostId", "deviceId", "grantId", "revision"].includes(k)) ||
          typeof b.hostId !== "string" || !UUID_RE2.test(b.hostId) ||
          typeof b.deviceId !== "string" || !UUID_RE2.test(b.deviceId) ||
          typeof b.grantId !== "string" || !UUID_RE2.test(b.grantId) ||
          !Number.isInteger(b.revision) || b.revision <= 0) return rmInvalid(c);
      const found = await deps.client.execute({
        sql: "SELECT g.id FROM cloud_remote_grants g JOIN cloud_remote_hosts h ON h.id=g.host_id JOIN cloud_remote_devices d ON d.host_id=h.id WHERE g.id=? AND h.id=? AND h.owner_user_id=? AND h.status='active' AND d.id=? AND d.owner_user_id=? AND d.kind='host' AND d.status='active' AND g.revision=? AND g.status IN ('pendingHost','active')",
        args: [b.grantId, b.hostId, user, b.deviceId, user, b.revision],
      });
      if (!found.rows[0]) return rmNotFound(c);
    } else if (body.purpose === "ticket") {
      const parsed = rmParseTicketBinding(body.binding);
      if (!parsed) return rmInvalid(c);
      const verdict = await rmCheckTicketBinding(user, parsed.hostId, parsed.deviceId, parsed.role, false);
      if (verdict === "notFound" || verdict === "conflict") return rmNotFound(c);
      if (verdict === "forbidden") return rmForbidden(c);
    } else return rmInvalid(c);
    const nonce = randomBytes(32);
    const digest = rmBindingDigest(body.binding);
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await deps.client.execute({
      sql: "INSERT INTO cloud_remote_challenges(id,owner_user_id,purpose,nonce,binding_sha256,expires_at) VALUES(?,?,?,?,?,?)",
      args: [id, user, body.purpose, nonce, digest, expiresAt],
    });
    return c.json({ id, purpose: body.purpose, nonce: nonce.toString("base64url"),
      bindingSha256: digest, expiresAt }, 201);
  });

  app.post("/api/v3/remote/devices", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["challengeId", "binding", "signature"]);
    if (!body || typeof body.challengeId !== "string" || !UUID_RE2.test(body.challengeId) ||
        typeof body.signature !== "string") return rmInvalid(c);
    const bindingErr = await rmCheckEnrollBinding(c, user, body.binding);
    if (bindingErr) return bindingErr;
    const binding = body.binding;
    const label = rmName(binding.label)!;
    const pubkey = rmDecodePubkey(binding.publicKey)!;
    const kind = binding.kind as string;
    const hostId: string | null = kind === "host" ? binding.hostId : null;
    const digest = rmBindingDigest(binding);
    const tx = await deps.client.transaction("write");
    try {
      const ch = await tx.execute({
        sql: "SELECT nonce,binding_sha256 FROM cloud_remote_challenges WHERE id=? AND owner_user_id=? AND purpose='enroll' AND consumed_at IS NULL AND expires_at>?",
        args: [body.challengeId, user, new Date().toISOString()],
      });
      if (!ch.rows[0]) { await tx.rollback(); return rmExpired(c); }
      const row = ch.rows[0] as any;
      if (row.binding_sha256 !== digest) { await tx.rollback(); return rmInvalid(c); }
      const nonce = Buffer.from(row.nonce instanceof Uint8Array ? row.nonce : new Uint8Array(row.nonce as ArrayBuffer));
      if (!rmVerifyProof(pubkey, rmProofMessage("enroll", nonce, String(row.binding_sha256)), body.signature)) {
        await tx.rollback();
        return rmUnauthorized(c);
      }
      if (hostId) {
        const existing = await tx.execute({
          sql: "SELECT count(*) AS n FROM cloud_remote_devices WHERE host_id=? AND kind='host' AND status='active'",
          args: [hostId],
        });
        if (Number((existing.rows[0] as any)?.n ?? 0) > 0) { await tx.rollback(); return rmConflict(c); }
      }
      const deviceId = crypto.randomUUID();
      const ins = await tx.execute({
        sql: "INSERT INTO cloud_remote_devices(id,owner_user_id,label,kind,host_id,public_key,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(public_key) DO NOTHING",
        args: [deviceId, user, label, kind, hostId, pubkey, new Date().toISOString()],
      });
      if (ins.rowsAffected === 0) { await tx.rollback(); return rmConflict(c); }
      await tx.execute({
        sql: "UPDATE cloud_remote_challenges SET consumed_at=? WHERE id=?",
        args: [new Date().toISOString(), body.challengeId],
      });
      await rmAudit(tx, user, hostId, "device.enrolled", deviceId);
      await tx.commit();
      return c.json({ id: deviceId, label, kind, hostId, status: "active" }, 201);
    } catch (e) {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.get("/api/v3/remote/devices", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "SELECT id,label,kind,host_id,status,created_at FROM cloud_remote_devices WHERE owner_user_id=? ORDER BY id LIMIT 200",
      args: [user],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), label: String(row.label), kind: String(row.kind),
      hostId: (row.host_id as string | null) ?? null, status: String(row.status),
      createdAt: String(row.created_at),
    }));
    return c.json({ items });
  });

  app.delete("/api/v3/remote/devices/:device_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const deviceId = c.req.param("device_id");
    if (!UUID_RE2.test(deviceId)) return rmInvalid(c);
    const tx = await deps.client.transaction("write");
    try {
      const found = await tx.execute({
        sql: "SELECT status,host_id FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
        args: [deviceId, user],
      });
      if (!found.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const hostId = ((found.rows[0] as any).host_id as string | null) ?? null;
      const now = new Date().toISOString();
      await tx.execute({
        sql: "UPDATE cloud_remote_devices SET status='revoked',revoked_at=COALESCE(revoked_at,?) WHERE id=?",
        args: [now, deviceId],
      });
      await tx.execute({
        sql: "UPDATE cloud_remote_grants SET status='revoked',revision=revision+1,confirmed_revision=NULL,updated_at=? WHERE device_id=? AND status<>'revoked'",
        args: [now, deviceId],
      });
      await tx.execute({
        sql: "UPDATE cloud_remote_sessions SET status='revoked',closed_at=? WHERE device_id=? AND status='active'",
        args: [now, deviceId],
      });
      await tx.execute({
        sql: "UPDATE cloud_remote_tickets SET consumed_at=? WHERE device_id=? AND consumed_at IS NULL",
        args: [now, deviceId],
      });
      await rmAudit(tx, user, hostId, "device.revoked", deviceId);
      await tx.commit();
      relayHub?.closeDevice(deviceId, hostId, "deviceRevoked");
      return c.json({ id: deviceId, status: "revoked" });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.post("/api/v3/remote/hosts", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["name", "protocolVersion"]);
    const name = rmName(body?.name);
    if (!body || name === null) return rmInvalid(c);
    if (body.protocolVersion !== 1) return rmUnsupported(c);
    const id = crypto.randomUUID();
    const tx = await deps.client.transaction("write");
    try {
      const now = new Date().toISOString();
      await tx.execute({
        sql: "INSERT INTO cloud_remote_hosts(id,owner_user_id,name,protocol_version,created_at,updated_at) VALUES(?,?,?,?,?,?)",
        args: [id, user, name, 1, now, now],
      });
      await rmAudit(tx, user, id, "host.created", id);
      await tx.commit();
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
    return c.json({ id, name, status: "active", protocolVersion: 1, revision: 1 }, 201);
  });

  app.get("/api/v3/remote/hosts", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const r = await deps.client.execute({
      sql: "SELECT id,name,status,protocol_version,revision FROM cloud_remote_hosts WHERE owner_user_id=? ORDER BY id LIMIT 50",
      args: [user],
    });
    return c.json({ items: (r.rows as any[]).map(rmHostView) });
  });

  app.get("/api/v3/remote/hosts/:host_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    const row = await rmHostRow(user, hostId);
    if (!row) return rmNotFound(c);
    return c.json(rmHostView(row));
  });

  app.patch("/api/v3/remote/hosts/:host_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    const body = await ovBody(c, ["name", "status", "expectedRevision"]);
    if (!body || !Number.isInteger(body.expectedRevision)) return rmInvalid(c);
    let name: string | null = null;
    if (body.name !== undefined) {
      name = rmName(body.name);
      if (name === null) return rmInvalid(c);
    }
    if (body.status !== undefined && body.status !== "active" && body.status !== "disabled") {
      return rmInvalid(c);
    }
    const tx = await deps.client.transaction("write");
    let revision: number;
    try {
      const cur = await tx.execute({
        sql: "SELECT revision,status FROM cloud_remote_hosts WHERE id=? AND owner_user_id=?",
        args: [hostId, user],
      });
      if (!cur.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      if (Number((cur.rows[0] as any).revision) !== body.expectedRevision) {
        await tx.rollback();
        return rmConflict(c);
      }
      const now = new Date().toISOString();
      const upd = await tx.execute({
        sql: "UPDATE cloud_remote_hosts SET name=COALESCE(?,name),status=COALESCE(?,status),revision=revision+1,updated_at=? WHERE id=? RETURNING revision",
        args: [name, body.status ?? null, now, hostId],
      });
      revision = Number((upd.rows[0] as any).revision);
      if (body.status === "disabled") {
        await tx.execute({
          sql: "UPDATE cloud_remote_sessions SET status='closed',closed_at=? WHERE host_id=? AND status='active'",
          args: [now, hostId],
        });
        await tx.execute({
          sql: "UPDATE cloud_remote_tickets SET consumed_at=? WHERE host_id=? AND consumed_at IS NULL",
          args: [now, hostId],
        });
      }
      await rmAudit(tx, user, hostId, "host.updated", hostId);
      await tx.commit();
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
    if (body.status === "disabled") relayHub?.closeHost(hostId, "hostDisabled");
    const row = await rmHostRow(user, hostId);
    return c.json({ ...rmHostView(row), revision });
  });

  app.post("/api/v3/remote/peers", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["challengeId", "binding", "signature", "endpointSignature"]);
    if (!body || typeof body.challengeId !== "string" || !UUID_RE2.test(body.challengeId) ||
        typeof body.signature !== "string" || typeof body.endpointSignature !== "string") {
      return rmInvalid(c);
    }
    const parsed = rmParsePeerBinding(c, body.binding);
    if (!parsed) return rmInvalid(c);
    const relayErr = rmCheckRelays(c, parsed.relayUrls);
    if (relayErr) return relayErr;
    const digest = rmBindingDigest(body.binding);
    const tx = await deps.client.transaction("write");
    try {
      const dev = await tx.execute({
        sql: "SELECT public_key,status FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
        args: [parsed.deviceId, user],
      });
      if (!dev.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      if (String((dev.rows[0] as any).status) !== "active") { await tx.rollback(); return rmForbidden(c); }
      const ch = await tx.execute({
        sql: "SELECT nonce,binding_sha256 FROM cloud_remote_challenges WHERE id=? AND owner_user_id=? AND purpose='peer' AND consumed_at IS NULL AND expires_at>?",
        args: [body.challengeId, user, new Date().toISOString()],
      });
      if (!ch.rows[0]) { await tx.rollback(); return rmExpired(c); }
      const chRow = ch.rows[0] as any;
      if (String(chRow.binding_sha256) !== digest) { await tx.rollback(); return rmInvalid(c); }
      const nonce = Buffer.from(chRow.nonce instanceof Uint8Array ? chRow.nonce : new Uint8Array(chRow.nonce as ArrayBuffer));
      const deviceKey = Buffer.from((dev.rows[0] as any).public_key instanceof Uint8Array
        ? (dev.rows[0] as any).public_key : new Uint8Array((dev.rows[0] as any).public_key as ArrayBuffer));
      const message = rmProofMessage("peer", nonce, digest);
      if (!rmVerifyProof(deviceKey, message, body.signature) ||
          !rmVerifyProof(parsed.endpointKey, message, body.endpointSignature)) {
        await tx.rollback();
        return rmUnauthorized(c);
      }
      const existing = await tx.execute({
        sql: "SELECT endpoint_id,revision FROM cloud_remote_peer_endpoints WHERE device_id=?",
        args: [parsed.deviceId],
      });
      const now = new Date().toISOString();
      const expires = new Date(Date.now() + 300_000).toISOString();
      const relayUntil = new Date(Date.now() + 8 * 3600_000).toISOString();
      let revision: number;
      if (existing.rows[0]) {
        const ex = existing.rows[0] as any;
        if (String(ex.endpoint_id) !== parsed.endpointId || Number(ex.revision) !== parsed.expectedRevision) {
          await tx.rollback();
          return rmConflict(c);
        }
        revision = parsed.expectedRevision + 1;
        await tx.execute({
          sql: "UPDATE cloud_remote_peer_endpoints SET addresses=?,relay_urls=?,revision=?,expires_at=?,relay_authorized_until=?,updated_at=? WHERE device_id=?",
          args: [JSON.stringify(parsed.addresses), JSON.stringify(parsed.relayUrls), revision, expires, relayUntil, now, parsed.deviceId],
        });
      } else {
        if (parsed.expectedRevision !== 0) { await tx.rollback(); return rmConflict(c); }
        revision = 1;
        try {
          await tx.execute({
            sql: "INSERT INTO cloud_remote_peer_endpoints(device_id,endpoint_id,addresses,relay_urls,revision,expires_at,relay_authorized_until,updated_at) VALUES(?,?,?,?,1,?,?,?)",
            args: [parsed.deviceId, parsed.endpointId, JSON.stringify(parsed.addresses),
              JSON.stringify(parsed.relayUrls), expires, relayUntil, now],
          });
        } catch {
          await tx.rollback().catch(() => {});
          return rmConflict(c);
        }
      }
      await tx.execute({
        sql: "UPDATE cloud_remote_challenges SET consumed_at=? WHERE id=?",
        args: [now, body.challengeId],
      });
      await tx.commit();
      return c.json({ deviceId: parsed.deviceId, endpointId: parsed.endpointId, revision, ttlSeconds: 300 });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  const rmEndpointView = (row: any) => ({
    deviceId: String(row.device_id), endpointId: String(row.endpoint_id),
    addresses: JSON.parse(String(row.addresses)), relayUrls: JSON.parse(String(row.relay_urls)),
    revision: Number(row.revision), kind: String(row.kind), expiresAt: String(row.expires_at),
  });

  app.get("/api/v3/remote/peers/:device_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const deviceId = c.req.param("device_id");
    if (!UUID_RE2.test(deviceId)) return rmInvalid(c);
    const r = await deps.client.execute({
      sql: "SELECT p.device_id,p.endpoint_id,p.addresses,p.relay_urls,p.revision,p.expires_at,d.kind FROM cloud_remote_peer_endpoints p JOIN cloud_remote_devices d ON d.id=p.device_id WHERE d.id=? AND d.owner_user_id=? AND d.status='active'",
      args: [deviceId, user],
    });
    if (!r.rows[0]) return rmNotFound(c);
    return c.json(rmEndpointView(r.rows[0]));
  });

  app.get("/api/v3/remote/hosts/:host_id/peers", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    const hostOwnerR = await deps.client.execute({
      sql: "SELECT owner_user_id FROM cloud_remote_hosts WHERE id=? AND status='active'",
      args: [hostId],
    });
    const hostOwner = hostOwnerR.rows[0] ? String((hostOwnerR.rows[0] as any).owner_user_id) : null;
    const isOwner = hostOwner === user;
    let admitted: string | null = isOwner ? hostId : null;
    if (!isOwner) {
      const g = await deps.client.execute({
        sql: "SELECT g.id FROM cloud_remote_grants g JOIN cloud_remote_devices d ON d.id=g.device_id WHERE g.host_id=? AND g.requester_user_id=? AND g.status='active' AND g.confirmed_revision=g.revision AND d.status='active' LIMIT 1",
        args: [hostId, user],
      });
      admitted = g.rows[0] ? String((g.rows[0] as any).id) : null;
    }
    if (!hostOwner || !admitted) return c.json({ hostId, items: [], relayUrls: remoteRelayUrls() ?? [] });
    const now = new Date().toISOString();
    const rows: any[] = [];
    const hostDev = await deps.client.execute({
      sql: `SELECT p.device_id,p.endpoint_id,p.addresses,p.relay_urls,p.revision,p.expires_at,d.kind FROM cloud_remote_peer_endpoints p JOIN cloud_remote_devices d ON d.id=p.device_id WHERE d.host_id=? AND d.kind='host' AND d.status='active' AND p.expires_at>? AND (NOT EXISTS(SELECT 1 FROM cloud_relay_leases l WHERE l.resource_kind='host' AND l.resource_id=? AND l.expires_at>? AND l.device_id IS NOT NULL) OR d.id=(SELECT l.device_id FROM cloud_relay_leases l WHERE l.resource_kind='host' AND l.resource_id=? AND l.expires_at>?)) ORDER BY d.id LIMIT 1`,
      args: [hostId, now, hostId, now, hostId, now],
    });
    rows.push(...(hostDev.rows as any[]));
    const controllers = await deps.client.execute({
      sql: `SELECT p.device_id,p.endpoint_id,p.addresses,p.relay_urls,p.revision,p.expires_at,d.kind FROM cloud_remote_peer_endpoints p JOIN cloud_remote_devices d ON d.id=p.device_id JOIN cloud_remote_grants g ON g.device_id=d.id WHERE g.host_id=? AND d.kind='controller' AND d.status='active' AND g.status='active' AND g.confirmed_revision=g.revision AND p.expires_at>? AND (d.owner_user_id=? OR ?) ORDER BY d.id LIMIT 63`,
      args: [hostId, now, user, isOwner ? 1 : 0],
    });
    rows.push(...(controllers.rows as any[]));
    return c.json({ hostId, items: rows.map(rmEndpointView), relayUrls: remoteRelayUrls() ?? [] });
  });

  // --- Remote access (remote/access.rs, peer_grants.rs, memberships) ---
  const RM_PRESETS = ["observer", "moderator", "automationEditor"];
  const RM_OPERATIONS = ["live.status", "workflow.list", "competition.list", "points.read",
    "automation.list", "command.outcome", "workflow.disable", "workflow.delete",
    "points.adjust", "automation.toggle", "automation.delete", "competition.control",
    "automation.draft.submit"];
  const rmValidPolicy = (role: string, policy: any): boolean => {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) return false;
    if (Buffer.byteLength(JSON.stringify(policy), "utf8") > 16 * 1024) return false;
    if (policy.nativeGrant !== undefined && (role !== "custom" || typeof policy.nativeGrant !== "object")) return false;
    if (policy.nativeClientKind !== undefined &&
        policy.nativeClientKind !== "desktop" && policy.nativeClientKind !== "agent") return false;
    if (role === "custom") {
      if (!("allowedOperations" in policy) && "nativeGrant" in policy) return true;
      const ops = policy.allowedOperations;
      if (!Array.isArray(ops)) return false;
      return ops.length <= RM_OPERATIONS.length &&
        ops.every((op) => typeof op === "string" && RM_OPERATIONS.includes(op));
    }
    if (RM_PRESETS.includes(role)) return !("allowedOperations" in policy);
    return false;
  };
  const rmOwnedHost = async (_c: any, user: string, hostId: string) => {
    return (await rmHostRow(user, hostId)) ?? null;
  };
  const rmGrantView = (row: any) => ({
    id: String(row.id), deviceId: String(row.device_id), deviceLabel: String(row.label),
    role: String(row.role), policy: JSON.parse(String(row.policy)), status: String(row.status),
    revision: Number(row.revision),
    confirmedRevision: row.confirmed_revision === null || row.confirmed_revision === undefined
      ? null : Number(row.confirmed_revision),
  });

  app.post("/api/v3/remote/hosts/:host_id/invitations", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    const body = await ovBody(c, ["requestedRole", "ttlSeconds", "recipientId"]);
    if (!body || !RM_PRESETS.includes(body.requestedRole)) return rmInvalid(c);
    const ttl = body.ttlSeconds === undefined ? 600 : body.ttlSeconds;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 900) return rmInvalid(c);
    const host = await rmOwnedHost(c, user, hostId);
    if (!host) return rmNotFound(c);
    if (String(host.status) !== "active") return rmConflict(c);
    let recipient: string | null = null;
    if (body.recipientId !== undefined) {
      if (typeof body.recipientId !== "string" || body.recipientId === user ||
          [...body.recipientId].length > 256) return rmInvalid(c);
      const exists = await deps.client.execute({
        sql: "SELECT 1 AS ok FROM users WHERE id=?", args: [body.recipientId],
      });
      if (!exists.rows[0]) return rmNotFound(c);
      recipient = body.recipientId;
    }
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    await deps.client.execute({
      sql: "INSERT INTO cloud_remote_invitations(id,host_id,created_by,token_sha256,requested_role,expires_at,recipient_user_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
      args: [id, hostId, user, tokenHash, body.requestedRole, expiresAt, recipient, new Date().toISOString()],
    });
    return c.json({ id, requestedRole: body.requestedRole, status: "open", expiresAt, token }, 201);
  });

  app.get("/api/v3/remote/hosts/:host_id/invitations", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT id,requested_role,status,expires_at,redeemed_at FROM cloud_remote_invitations WHERE host_id=? ORDER BY created_at DESC,id LIMIT 50",
      args: [hostId],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), requestedRole: String(row.requested_role), status: String(row.status),
      expiresAt: String(row.expires_at),
      redeemedAt: (row.redeemed_at as string | null) ?? null,
    }));
    return c.json({ items });
  });

  app.post("/api/v3/remote/hosts/:host_id/invitations/:invitation_id/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const invitationId = c.req.param("invitation_id");
    if (!UUID_RE2.test(hostId) || !UUID_RE2.test(invitationId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const upd = await deps.client.execute({
      sql: "UPDATE cloud_remote_invitations SET status='revoked' WHERE id=? AND host_id=? AND status='open'",
      args: [invitationId, hostId],
    });
    if (upd.rowsAffected === 0) return rmConflict(c);
    return c.json({ id: invitationId, status: "revoked" });
  });

  app.post("/api/v3/remote/invitations/redeem", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["token", "deviceId"]);
    if (!body || typeof body.token !== "string" || typeof body.deviceId !== "string" ||
        !UUID_RE2.test(body.deviceId)) return rmInvalid(c);
    const tokenHash = createHash("sha256").update(body.token, "utf8").digest("hex");
    const requestId = crypto.randomUUID();
    const tx = await deps.client.transaction("write");
    try {
      const dev = await tx.execute({
        sql: "SELECT kind,status FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
        args: [body.deviceId, user],
      });
      if (!dev.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      if (String((dev.rows[0] as any).kind) !== "controller" ||
          String((dev.rows[0] as any).status) !== "active") {
        await tx.rollback();
        return rmForbidden(c);
      }
      const inv = await tx.execute({
        sql: "SELECT id,host_id,requested_role,status,expires_at,recipient_user_id FROM cloud_remote_invitations WHERE token_sha256=?",
        args: [tokenHash],
      });
      if (!inv.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const row = inv.rows[0] as any;
      if (row.recipient_user_id && String(row.recipient_user_id) !== user) {
        await tx.rollback();
        return rmNotFound(c);
      }
      if (String(row.status) !== "open") { await tx.rollback(); return rmConflict(c); }
      if (String(row.expires_at) <= new Date().toISOString()) { await tx.rollback(); return rmExpired(c); }
      const hostId = String(row.host_id);
      const host = await tx.execute({
        sql: "SELECT status FROM cloud_remote_hosts WHERE id=?", args: [hostId],
      });
      if (!host.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      if (String((host.rows[0] as any).status) !== "active") { await tx.rollback(); return rmConflict(c); }
      const live = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_remote_grants WHERE host_id=? AND device_id=? AND status<>'revoked'",
        args: [hostId, body.deviceId],
      });
      if (Number((live.rows[0] as any)?.n ?? 0) > 0) { await tx.rollback(); return rmConflict(c); }
      const now = new Date().toISOString();
      await tx.execute({
        sql: "INSERT INTO cloud_remote_requests(id,host_id,invitation_id,requester_user_id,device_id,requested_role,created_at) VALUES(?,?,?,?,?,?,?)",
        args: [requestId, hostId, String(row.id), user, body.deviceId, String(row.requested_role), now],
      });
      await tx.execute({
        sql: "UPDATE cloud_remote_invitations SET status='redeemed',redeemed_at=? WHERE id=?",
        args: [now, String(row.id)],
      });
      await rmAudit(tx, user, hostId, "request.created", requestId);
      await tx.commit();
      return c.json({ requestId, hostId, status: "pending", requestedRole: String(row.requested_role) }, 201);
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.get("/api/v3/remote/hosts/:host_id/requests", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT r.id,r.requested_role,r.status,r.created_at,d.label FROM cloud_remote_requests r JOIN cloud_remote_devices d ON d.id=r.device_id WHERE r.host_id=? ORDER BY (r.status='pending') DESC,r.created_at DESC,r.id LIMIT 50",
      args: [hostId],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), requestedRole: String(row.requested_role), status: String(row.status),
      deviceLabel: String(row.label), createdAt: String(row.created_at),
    }));
    return c.json({ items });
  });

  app.post("/api/v3/remote/hosts/:host_id/requests/:request_id/decision", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const requestId = c.req.param("request_id");
    if (!UUID_RE2.test(hostId) || !UUID_RE2.test(requestId)) return rmInvalid(c);
    const body = await ovBody(c, ["decision", "role"]);
    if (!body || typeof body.decision !== "string") return rmInvalid(c);
    const grantId = crypto.randomUUID();
    const tx = await deps.client.transaction("write");
    try {
      const found = await tx.execute({
        sql: "SELECT r.status,r.requested_role,r.device_id,r.requester_user_id,h.owner_user_id,h.status AS host_status FROM cloud_remote_requests r JOIN cloud_remote_hosts h ON h.id=r.host_id WHERE r.id=? AND r.host_id=?",
        args: [requestId, hostId],
      });
      if (!found.rows[0] || String((found.rows[0] as any).owner_user_id) !== user) {
        await tx.rollback();
        return rmNotFound(c);
      }
      const row = found.rows[0] as any;
      if (String(row.status) !== "pending") { await tx.rollback(); return rmConflict(c); }
      if (String(row.host_status) !== "active") { await tx.rollback(); return rmConflict(c); }
      const now = new Date().toISOString();
      if (body.decision === "deny") {
        await tx.execute({
          sql: "UPDATE cloud_remote_requests SET status='denied',decided_by=?,decided_at=? WHERE id=?",
          args: [user, now, requestId],
        });
        await rmAudit(tx, user, hostId, "request.denied", requestId);
        await tx.commit();
        return c.json({ requestId, status: "denied" });
      }
      if (body.decision !== "approve") { await tx.rollback(); return rmInvalid(c); }
      const role = typeof body.role === "string" ? body.role : String(row.requested_role);
      if (!RM_PRESETS.includes(role)) { await tx.rollback(); return rmInvalid(c); }
      const ins = await tx.execute({
        sql: "INSERT INTO cloud_remote_grants(id,host_id,device_id,requester_user_id,request_id,role,policy,status,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'pendingHost',1,?,?) ON CONFLICT DO NOTHING",
        args: [grantId, hostId, String(row.device_id), String(row.requester_user_id), requestId, role, "{}", now, now],
      });
      if (ins.rowsAffected === 0) { await tx.rollback(); return rmConflict(c); }
      await tx.execute({
        sql: "UPDATE cloud_remote_requests SET status='approved',decided_by=?,decided_at=? WHERE id=?",
        args: [user, now, requestId],
      });
      await rmAudit(tx, user, hostId, "request.approved", grantId);
      await tx.commit();
      relayHub?.notifyGrantsChanged(hostId);
      return c.json({ requestId, status: "approved",
        grant: { id: grantId, role, status: "pendingHost", revision: 1 } });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.get("/api/v3/remote/hosts/:host_id/grants", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT g.id,g.role,g.policy,g.status,g.revision,g.confirmed_revision,g.device_id,d.label FROM cloud_remote_grants g JOIN cloud_remote_devices d ON d.id=g.device_id WHERE g.host_id=? ORDER BY g.id LIMIT 200",
      args: [hostId],
    });
    return c.json({ items: (r.rows as any[]).map(rmGrantView) });
  });

  app.patch("/api/v3/remote/hosts/:host_id/grants/:grant_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const grantId = c.req.param("grant_id");
    if (!UUID_RE2.test(hostId) || !UUID_RE2.test(grantId)) return rmInvalid(c);
    const body = await ovBody(c, ["role", "policy", "expectedRevision"]);
    if (!body || !Number.isInteger(body.expectedRevision)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const tx = await deps.client.transaction("write");
    try {
      const cur = await tx.execute({
        sql: "SELECT role,policy,status,revision FROM cloud_remote_grants WHERE id=? AND host_id=?",
        args: [grantId, hostId],
      });
      if (!cur.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const row = cur.rows[0] as any;
      if (String(row.status) === "revoked") { await tx.rollback(); return rmConflict(c); }
      if (Number(row.revision) !== body.expectedRevision) { await tx.rollback(); return rmConflict(c); }
      const role = typeof body.role === "string" ? body.role : String(row.role);
      const policy = body.policy !== undefined ? body.policy : JSON.parse(String(row.policy));
      if (!rmValidPolicy(role, policy)) { await tx.rollback(); return rmInvalid(c); }
      const now = new Date().toISOString();
      const upd = await tx.execute({
        sql: "UPDATE cloud_remote_grants SET role=?,policy=?,status='pendingHost',revision=revision+1,confirmed_revision=NULL,updated_at=? WHERE id=? RETURNING revision",
        args: [role, JSON.stringify(policy), now, grantId],
      });
      const revision = Number((upd.rows[0] as any).revision);
      const closedUpd = await tx.execute({
        sql: "UPDATE cloud_remote_sessions SET status='closed',closed_at=? WHERE grant_id=? AND status='active' RETURNING id",
        args: [now, grantId],
      });
      var closedSessionIds: string[] = (closedUpd.rows as any[]).map((r) => String(r.id));
      await tx.execute({
        sql: "UPDATE cloud_remote_tickets SET consumed_at=? WHERE grant_id=? AND consumed_at IS NULL",
        args: [now, grantId],
      });
      await rmAudit(tx, user, hostId, "grant.updated", grantId);
      await tx.commit();
      for (const sid of closedSessionIds) relayHub?.closeSession(sid, "grantChanged");
      relayHub?.notifyGrantsChanged(hostId);
      return c.json({ id: grantId, role, status: "pendingHost", revision });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.post("/api/v3/remote/hosts/:host_id/grants/:grant_id/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const grantId = c.req.param("grant_id");
    if (!UUID_RE2.test(hostId) || !UUID_RE2.test(grantId)) return rmInvalid(c);
    const body = await ovBody(c, ["expectedRevision"]);
    if (!body || !Number.isInteger(body.expectedRevision)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const tx = await deps.client.transaction("write");
    try {
      const cur = await tx.execute({
        sql: "SELECT status,revision FROM cloud_remote_grants WHERE id=? AND host_id=?",
        args: [grantId, hostId],
      });
      if (!cur.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const row = cur.rows[0] as any;
      if (String(row.status) === "revoked") {
        await tx.commit();
        return c.json({ id: grantId, status: "revoked" });
      }
      if (Number(row.revision) !== body.expectedRevision) { await tx.rollback(); return rmConflict(c); }
      const now = new Date().toISOString();
      await tx.execute({
        sql: "UPDATE cloud_remote_grants SET status='revoked',revision=revision+1,confirmed_revision=NULL,updated_at=? WHERE id=?",
        args: [now, grantId],
      });
      const closedRev = await tx.execute({
        sql: "UPDATE cloud_remote_sessions SET status='revoked',closed_at=? WHERE grant_id=? AND status='active' RETURNING id",
        args: [now, grantId],
      });
      var closedOnRevoke: string[] = (closedRev.rows as any[]).map((r) => String(r.id));
      await tx.execute({
        sql: "UPDATE cloud_remote_tickets SET consumed_at=? WHERE grant_id=? AND consumed_at IS NULL",
        args: [now, grantId],
      });
      await rmAudit(tx, user, hostId, "grant.revoked", grantId);
      await tx.commit();
      for (const sid of closedOnRevoke) relayHub?.closeSession(sid, "grantRevoked");
      relayHub?.notifyGrantsChanged(hostId);
      return c.json({ id: grantId, status: "revoked" });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.get("/api/v3/remote/hosts/:host_id/sessions", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT id,grant_id,device_id,grant_revision,opened_at FROM cloud_remote_sessions WHERE host_id=? AND status='active' ORDER BY opened_at DESC,id LIMIT 50",
      args: [hostId],
    });
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), grantId: String(row.grant_id), deviceId: String(row.device_id),
      grantRevision: Number(row.grant_revision), openedAt: String(row.opened_at),
    }));
    return c.json({ items });
  });

  app.post("/api/v3/remote/hosts/:host_id/sessions/:session_id/revoke", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const sessionId = c.req.param("session_id");
    if (!UUID_RE2.test(hostId) || !UUID_RE2.test(sessionId)) return rmInvalid(c);
    if (!(await rmOwnedHost(c, user, hostId))) return rmNotFound(c);
    const upd = await deps.client.execute({
      sql: "UPDATE cloud_remote_sessions SET status='revoked',closed_at=? WHERE id=? AND host_id=? AND status='active'",
      args: [new Date().toISOString(), sessionId, hostId],
    });
    if (upd.rowsAffected === 0) return rmNotFound(c);
    relayHub?.closeSession(sessionId, "sessionRevoked");
    return c.json({ id: sessionId, status: "revoked" });
  });

  app.post("/api/v3/remote/peer-grants/confirm", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["challengeId", "binding", "signature"]);
    if (!body || typeof body.challengeId !== "string" || !UUID_RE2.test(body.challengeId) ||
        typeof body.signature !== "string") return rmInvalid(c);
    const b = body.binding;
    if (!b || typeof b !== "object" || Array.isArray(b) ||
        Object.keys(b).some((k) => !["hostId", "deviceId", "grantId", "revision"].includes(k)) ||
        typeof b.hostId !== "string" || !UUID_RE2.test(b.hostId) ||
        typeof b.deviceId !== "string" || !UUID_RE2.test(b.deviceId) ||
        typeof b.grantId !== "string" || !UUID_RE2.test(b.grantId) ||
        !Number.isInteger(b.revision) || b.revision <= 0) return rmInvalid(c);
    const digest = rmBindingDigest(b);
    const tx = await deps.client.transaction("write");
    try {
      const dev = await tx.execute({
        sql: "SELECT d.public_key FROM cloud_remote_devices d JOIN cloud_remote_hosts h ON h.id=d.host_id WHERE h.id=? AND h.owner_user_id=? AND h.status='active' AND d.id=? AND d.owner_user_id=? AND d.kind='host' AND d.status='active'",
        args: [b.hostId, user, b.deviceId, user],
      });
      if (!dev.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const ch = await tx.execute({
        sql: "SELECT nonce,binding_sha256 FROM cloud_remote_challenges WHERE id=? AND owner_user_id=? AND purpose='peer-grant' AND consumed_at IS NULL AND expires_at>?",
        args: [body.challengeId, user, new Date().toISOString()],
      });
      if (!ch.rows[0]) { await tx.rollback(); return rmExpired(c); }
      const chRow = ch.rows[0] as any;
      if (String(chRow.binding_sha256) !== digest) { await tx.rollback(); return rmInvalid(c); }
      const nonce = Buffer.from(chRow.nonce instanceof Uint8Array ? chRow.nonce : new Uint8Array(chRow.nonce as ArrayBuffer));
      const pub = (dev.rows[0] as any).public_key;
      const pubBuf = Buffer.from(pub instanceof Uint8Array ? pub : new Uint8Array(pub as ArrayBuffer));
      if (!rmVerifyProof(pubBuf, rmProofMessage("peer-grant", nonce, digest), body.signature)) {
        await tx.rollback();
        return rmUnauthorized(c);
      }
      const upd = await tx.execute({
        sql: "UPDATE cloud_remote_grants SET status='active',confirmed_revision=revision,updated_at=? WHERE id=? AND host_id=? AND revision=? AND status IN ('pendingHost','active')",
        args: [new Date().toISOString(), b.grantId, b.hostId, b.revision],
      });
      if (upd.rowsAffected !== 1) { await tx.rollback(); return rmConflict(c); }
      await tx.execute({
        sql: "UPDATE cloud_remote_challenges SET consumed_at=? WHERE id=?",
        args: [new Date().toISOString(), body.challengeId],
      });
      await tx.commit();
      return c.json({ grantId: b.grantId, revision: b.revision, status: "active" });
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  app.get("/api/v3/remote/devices/:device_id/peer-hosts", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const deviceId = c.req.param("device_id");
    if (!UUID_RE2.test(deviceId)) return rmInvalid(c);
    const params = new URL(c.req.url).searchParams;
    if ([...params.keys()].some((k) => k !== "includeNickname")) return rmInvalid(c);
    const includeNickname = params.get("includeNickname") === "true";
    const owned = await deps.client.execute({
      sql: "SELECT id FROM cloud_remote_devices WHERE id=? AND owner_user_id=? AND kind='controller' AND status='active'",
      args: [deviceId, user],
    });
    if (!owned.rows[0]) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT h.id,h.name,g.role,g.policy,substr(substr(u.email,1,instr(u.email,'@')-1),1,128) AS owner_nickname FROM cloud_remote_grants g JOIN cloud_remote_hosts h ON h.id=g.host_id JOIN users u ON u.id=h.owner_user_id WHERE g.device_id=? AND g.status='active' AND g.confirmed_revision=g.revision AND h.status='active' ORDER BY h.id LIMIT 65",
      args: [deviceId],
    });
    if (r.rows.length > 64) return rmInvalid(c);
    const items = (r.rows as any[]).map((row) => {
      const policy = JSON.parse(String(row.policy));
      const item: any = {
        id: String(row.id), name: String(row.name), role: String(row.role),
        clientKind: typeof policy?.nativeClientKind === "string" ? policy.nativeClientKind : "desktop",
      };
      if (includeNickname) item.ownerNickname = String(row.owner_nickname);
      return item;
    });
    return c.json({ items });
  });

  app.get("/api/v3/remote/hosts/:host_id/peer-authorizations", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    const host = await rmHostRow(user, hostId);
    if (!host) return rmNotFound(c);
    const r = await deps.client.execute({
      sql: "SELECT g.id,g.device_id,g.role,g.policy,g.status,g.revision,g.confirmed_revision,d.label,d.status AS device_status,p.endpoint_id FROM cloud_remote_grants g JOIN cloud_remote_devices d ON d.id=g.device_id LEFT JOIN cloud_remote_peer_endpoints p ON p.device_id=d.id WHERE g.host_id=? ORDER BY g.id LIMIT 257",
      args: [hostId],
    });
    if (r.rows.length > 256) return rmInvalid(c);
    const items = (r.rows as any[]).map((row) => ({
      id: String(row.id), deviceId: String(row.device_id), deviceLabel: String(row.label),
      deviceStatus: String(row.device_status), role: String(row.role),
      policy: JSON.parse(String(row.policy)), status: String(row.status),
      revision: Number(row.revision),
      confirmedRevision: row.confirmed_revision === null || row.confirmed_revision === undefined
        ? null : Number(row.confirmed_revision),
      endpointId: (row.endpoint_id as string | null) ?? null,
    }));
    return c.json({ hostId, hostStatus: String(host.status), items });
  });

  // --- Remote tickets (remote/tickets.rs) ---
  const rmParseTicketBinding = (binding: any) => {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
    const keys = Object.keys(binding);
    if (keys.length !== 3 || keys.some((k) => !["hostId", "deviceId", "role"].includes(k))) return null;
    if (typeof binding.hostId !== "string" || !UUID_RE2.test(binding.hostId)) return null;
    if (typeof binding.deviceId !== "string" || !UUID_RE2.test(binding.deviceId)) return null;
    if (binding.role !== "host" && binding.role !== "controller") return null;
    return { hostId: binding.hostId, deviceId: binding.deviceId, role: binding.role as string };
  };
  // Returns "notFound" | "forbidden" | null. `hostInactiveConflict` selects
  // the issue-path mapping (409) over the challenge-binding mapping (404).
  const rmCheckTicketBinding = async (
    user: string, hostId: string, deviceId: string, role: string,
    hostInactiveConflict: boolean,
  ): Promise<string | null> => {
    const client = deps.client!;
    const dev = await client.execute({
      sql: "SELECT kind,host_id,status FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
      args: [deviceId, user],
    });
    if (!dev.rows[0]) return "notFound";
    const drow = dev.rows[0] as any;
    if (String(drow.status) !== "active") return "forbidden";
    const host = await client.execute({
      sql: "SELECT status,owner_user_id FROM cloud_remote_hosts WHERE id=?", args: [hostId],
    });
    if (!host.rows[0]) return "notFound";
    const hrow = host.rows[0] as any;
    if (role === "host" && String(hrow.owner_user_id) !== user) return "notFound";
    if (String(hrow.status) !== "active") return hostInactiveConflict ? "conflict" : "notFound";
    if (role === "host") {
      if (String(drow.kind) !== "host" || String(drow.host_id ?? "") !== hostId) return "forbidden";
      return null;
    }
    if (String(drow.kind) !== "controller") return "forbidden";
    const grant = await client.execute({
      sql: "SELECT id FROM cloud_remote_grants WHERE host_id=? AND device_id=? AND status='active' AND requester_user_id=?",
      args: [hostId, deviceId, user],
    });
    return grant.rows[0] ? null : "forbidden";
  };

  app.post("/api/v3/remote/tickets", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const body = await ovBody(c, ["challengeId", "binding", "signature"]);
    if (!body || typeof body.challengeId !== "string" || !UUID_RE2.test(body.challengeId) ||
        typeof body.signature !== "string") return rmInvalid(c);
    const parsed = rmParseTicketBinding(body.binding);
    if (!parsed) return rmInvalid(c);
    const digest = rmBindingDigest(body.binding);
    const secret = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(secret, "utf8").digest("hex");
    const ticketId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const client = deps.client;
    const tx = await client.transaction("write");
    try {
      const ch = await tx.execute({
        sql: "SELECT nonce,binding_sha256 FROM cloud_remote_challenges WHERE id=? AND owner_user_id=? AND purpose='ticket' AND consumed_at IS NULL AND expires_at>?",
        args: [body.challengeId, user, new Date().toISOString()],
      });
      if (!ch.rows[0]) { await tx.rollback(); return rmExpired(c); }
      const chRow = ch.rows[0] as any;
      if (String(chRow.binding_sha256) !== digest) { await tx.rollback(); return rmInvalid(c); }
      const dev = await tx.execute({
        sql: "SELECT kind,host_id,status,public_key FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
        args: [parsed.deviceId, user],
      });
      if (!dev.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const drow = dev.rows[0] as any;
      if (String(drow.status) !== "active") { await tx.rollback(); return rmForbidden(c); }
      const host = await tx.execute({
        sql: "SELECT status,owner_user_id FROM cloud_remote_hosts WHERE id=?",
        args: [parsed.hostId],
      });
      if (!host.rows[0]) { await tx.rollback(); return rmNotFound(c); }
      const hrow = host.rows[0] as any;
      if (parsed.role === "host" && String(hrow.owner_user_id) !== user) {
        await tx.rollback();
        return rmNotFound(c);
      }
      if (String(hrow.status) !== "active") { await tx.rollback(); return rmConflict(c); }
      const nonce = Buffer.from(chRow.nonce instanceof Uint8Array ? chRow.nonce : new Uint8Array(chRow.nonce as ArrayBuffer));
      const pub = drow.public_key;
      const pubBuf = Buffer.from(pub instanceof Uint8Array ? pub : new Uint8Array(pub as ArrayBuffer));
      if (!rmVerifyProof(pubBuf, rmProofMessage("ticket", nonce, digest), body.signature)) {
        await tx.rollback();
        return rmUnauthorized(c);
      }
      let grantId: string | null = null;
      let grantRevision: number | null = null;
      if (parsed.role === "host") {
        if (String(drow.kind) !== "host" || String(drow.host_id ?? "") !== parsed.hostId) {
          await tx.rollback();
          return rmForbidden(c);
        }
      } else {
        if (String(drow.kind) !== "controller") { await tx.rollback(); return rmForbidden(c); }
        const grant = await tx.execute({
          sql: "SELECT id,revision FROM cloud_remote_grants WHERE host_id=? AND device_id=? AND status='active' AND requester_user_id=?",
          args: [parsed.hostId, parsed.deviceId, user],
        });
        if (!grant.rows[0]) { await tx.rollback(); return rmForbidden(c); }
        grantId = String((grant.rows[0] as any).id);
        grantRevision = Number((grant.rows[0] as any).revision);
      }
      await tx.execute({
        sql: "INSERT INTO cloud_remote_tickets(id,token_sha256,role,owner_user_id,host_id,device_id,grant_id,grant_revision,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",
        args: [ticketId, tokenHash, parsed.role, user, parsed.hostId, parsed.deviceId,
          grantId, grantRevision, expiresAt],
      });
      await tx.execute({
        sql: "UPDATE cloud_remote_challenges SET consumed_at=? WHERE id=?",
        args: [new Date().toISOString(), body.challengeId],
      });
      await tx.commit();
      return c.json({ ticket: secret, role: parsed.role, hostId: parsed.hostId, expiresAt }, 201);
    } catch {
      await tx.rollback().catch(() => {});
      return rmTempFail(c);
    }
  });

  // --- Remote relay socket + command status (remote/relay.rs) ---
  app.get("/api/v3/remote/socket", (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined) {
      const trusted = [process.env.APP_ORIGIN?.trim()].filter(Boolean) as string[];
      if (!trusted.includes(origin)) return v3fail(c, 403, "forbidden", "api.forbidden");
    }
    if (!relayHub) return v3fail(c, 503, "misconfigured", "api.misconfigured");
    const server = (c.env as any)?.server;
    if (!server?.upgrade) return v3fail(c, 503, "misconfigured", "api.misconfigured");
    const upgraded = server.upgrade(c.req.raw, { data: {} });
    if (!upgraded) return v3fail(c, 503, "misconfigured", "api.misconfigured");
    return undefined as any;
  });

  app.get("/api/v3/remote/hosts/:host_id/commands/:command_id", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const hostId = c.req.param("host_id");
    const commandId = c.req.param("command_id");
    if (!UUID_RE2.test(hostId)) return rmInvalid(c);
    if (!/^[A-Za-z0-9\-_.:]{8,128}$/.test(commandId)) return rmInvalid(c);
    const r = await deps.client.execute({
      sql: "SELECT c.status,c.code,c.result,c.operation,h.owner_user_id AS host_owner,d.owner_user_id AS controller_owner FROM cloud_remote_commands c JOIN cloud_remote_hosts h ON h.id=c.host_id JOIN cloud_remote_sessions s ON s.id=c.session_id JOIN cloud_remote_devices d ON d.id=s.device_id WHERE c.host_id=? AND c.command_id=?",
      args: [hostId, commandId],
    });
    const row = r.rows[0] as any | undefined;
    if (!row) return rmNotFound(c);
    if (String(row.host_owner) !== user && String(row.controller_owner) !== user) {
      return rmNotFound(c);
    }
    return c.json({
      commandId, operation: String(row.operation), status: String(row.status),
      code: (row.code as string | null) ?? null,
      result: row.result === null || row.result === undefined ? null : JSON.parse(String(row.result)),
    });
  });

  // --- Google OAuth: social sign-in + step-up (better-auth shapes) ---
  // Configured by GOOGLE_CLIENT_ID/SECRET; endpoint URLs can be overridden
  // (GOOGLE_AUTH_URL/GOOGLE_TOKEN_URL/GOOGLE_USERINFO_URL/GOOGLE_JWKS_URL)
  // so the whole flow runs against a local fixture provider in tests.
  const oauthConfig = () => {
    const id = process.env.GOOGLE_CLIENT_ID?.trim();
    const secret = process.env.GOOGLE_CLIENT_SECRET?.trim();
    if (!id || !secret) return null;
    return {
      id, secret,
      authUrl: process.env.GOOGLE_AUTH_URL?.trim() || "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: process.env.GOOGLE_TOKEN_URL?.trim() || "https://oauth2.googleapis.com/token",
      userinfoUrl: process.env.GOOGLE_USERINFO_URL?.trim() || "https://openidconnect.googleapis.com/v1/userinfo",
      jwksUrl: process.env.GOOGLE_JWKS_URL?.trim() || "https://www.googleapis.com/oauth2/v3/certs",
    };
  };
  const oauthOrigin = (c: any): string => {
    const env = process.env.APP_ORIGIN?.trim();
    if (env) { try { return new URL(env).origin; } catch { return env; } }
    return new URL(c.req.url).origin;
  };
  const oauthPkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    return { verifier, challenge };
  };
  const oauthSafeCallback = (c: any, v: unknown): string => {
    if (typeof v !== "string" || v === "") return "/";
    if (v.startsWith("/") && !v.startsWith("//")) return v;
    try {
      const u = new URL(v);
      if (u.origin === oauthOrigin(c)) return u.pathname + u.search;
    } catch { /* fall through */ }
    return "/";
  };
  const oauthExchange = async (cfg: any, code: string, redirectUri: string, verifier: string) => {
    const body = new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: redirectUri,
      client_id: cfg.id, client_secret: cfg.secret, code_verifier: verifier,
    });
    const res = await fetch(cfg.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }).catch(() => null);
    if (!res || !res.ok) return null;
    return res.json().catch(() => null) as Promise<any>;
  };

  app.post("/api/auth/sign-in/social", async (c) => {
    const input = await c.req.json().catch(() => null) as any;
    if (input?.provider !== "google") {
      return c.json({ message: "Provider not found", code: "PROVIDER_NOT_FOUND" }, 400);
    }
    const cfg = oauthConfig();
    if (!cfg || !deps.client) return c.json({ message: "Provider not configured", code: "PROVIDER_NOT_CONFIGURED" }, 503);
    const callbackURL = oauthSafeCallback(c, input.callbackURL);
    const newUserCallbackURL = typeof input.newUserCallbackURL === "string"
      ? oauthSafeCallback(c, input.newUserCallbackURL) : null;
    const errorCallbackURL = typeof input.errorCallbackURL === "string"
      ? oauthSafeCallback(c, input.errorCallbackURL) : null;
    const redirectUri = `${oauthOrigin(c)}/api/auth/callback/google`;
    const state = crypto.randomUUID().replaceAll("-", "");
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const { verifier, challenge } = oauthPkce();
    const now = new Date();
    await deps.client.execute({
      sql: "INSERT INTO cloud_oauth_states(state,code_verifier,nonce,redirect_uri,callback_url,new_user_callback_url,error_callback_url,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      args: [state, verifier, nonce, redirectUri, callbackURL, newUserCallbackURL, errorCallbackURL,
        new Date(now.getTime() + 600_000).toISOString(), now.toISOString()],
    });
    const url = new URL(cfg.authUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", cfg.id);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return c.json({ url: url.toString(), redirect: true });
  });

  app.get("/api/auth/callback/google", async (c) => {
    const cfg = oauthConfig();
    if (!cfg || !deps.client) return c.json({ message: "Provider not configured" }, 503);
    const params = new URL(c.req.url).searchParams;
    const state = params.get("state") ?? "";
    const code = params.get("code");
    const providerError = params.get("error");
    const row = (await deps.client.execute({
      sql: "SELECT * FROM cloud_oauth_states WHERE state=?", args: [state],
    })).rows[0] as any | undefined;
    const failRedirect = (err: string) => {
      const base = row ? (row.error_callback_url || row.callback_url || "/") : "/";
      const sep = base.includes("?") ? "&" : "?";
      return c.redirect(`${base}${sep}error=${encodeURIComponent(err)}`, 302);
    };
    if (!row) return c.json({ message: "Invalid OAuth state" }, 400);
    const consume = async () => {
      await deps.client!.execute({
        sql: "UPDATE cloud_oauth_states SET consumed_at=? WHERE state=? AND consumed_at IS NULL",
        args: [new Date().toISOString(), state],
      });
    };
    if (providerError) { await consume(); return failRedirect(providerError); }
    if (!code || row.consumed_at || String(row.expires_at) <= new Date().toISOString()) {
      await consume();
      return failRedirect("invalid_callback");
    }
    await consume();
    const tokens = await oauthExchange(cfg, code, String(row.redirect_uri), String(row.code_verifier));
    const accessToken = tokens?.access_token;
    if (!accessToken) return failRedirect("token_exchange_failed");
    const infoRes = await fetch(cfg.userinfoUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
    }).catch(() => null);
    if (!infoRes?.ok) return failRedirect("userinfo_failed");
    const info = await infoRes.json().catch(() => null) as any;
    const sub = typeof info?.sub === "string" ? info.sub : null;
    const email = typeof info?.email === "string" ? info.email : null;
    if (!sub || !email) return failRedirect("invalid_userinfo");

    const existingAccount = (await deps.client.execute({
      sql: "SELECT user_id FROM account WHERE provider_id='google' AND account_id=?", args: [sub],
    })).rows[0] as any | undefined;
    let userRow = (await deps.client.execute({
      sql: "SELECT id FROM users WHERE lower(email)=lower(?)", args: [email],
    })).rows[0] as any | undefined;
    let isNewUser = false;
    if (existingAccount && userRow && String(existingAccount.user_id) !== String(userRow.id)) {
      return failRedirect("account_linking_failed");
    }
    if (!existingAccount && userRow) {
      await deps.client.execute({
        sql: "INSERT INTO account(id,user_id,provider_id,account_id,created_at,updated_at) VALUES(?,?,?,?,?,?)",
        args: [crypto.randomUUID(), String(userRow.id), "google", sub,
          new Date().toISOString(), new Date().toISOString()],
      });
    }
    if (!userRow) {
      isNewUser = true;
      const userId = crypto.randomUUID();
      const name = typeof info?.name === "string" && info.name ? info.name : email.split("@")[0];
      await deps.client.execute({
        sql: "INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,NULL)",
        args: [userId, email, name],
      });
      userRow = { id: userId };
      await deps.client.execute({
        sql: "INSERT INTO account(id,user_id,provider_id,account_id,created_at,updated_at) VALUES(?,?,?,?,?,?)",
        args: [crypto.randomUUID(), userId, "google", sub,
          new Date().toISOString(), new Date().toISOString()],
      });
    }
    const token = newSessionToken();
    await deps.client.execute({
      sql: "INSERT INTO sessions(token,user_id) VALUES(?,?)", args: [token, String(userRow.id)],
    });
    c.header("Set-Cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`);
    const target = isNewUser && row.new_user_callback_url
      ? String(row.new_user_callback_url) : String(row.callback_url || "/");
    return c.redirect(target, 302);
  });

  // Step-up OAuth (step_up.rs oauth_start/oauth_callback).
  const STEPUP_ACTIONS = ["publisher.key.enroll", "publisher.key.approve"];
  const oauthDeny = (c: any, status: number, code: string) => c.json({ error: code }, status);
  let jwksCache: { keys: any[]; at: number } | null = null;
  const oauthVerifyIdToken = async (cfg: any, idToken: string, nonce: string): Promise<any | null> => {
    const parts = idToken.split(".");
    if (parts.length !== 3) return null;
    let header: any, claims: any;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    } catch { return null; }
    if (header.alg !== "RS256") return null;
    const fetchKeys = async () => {
      const res = await fetch(cfg.jwksUrl).catch(() => null);
      if (!res?.ok) return null;
      const jwks = await res.json().catch(() => null) as any;
      return Array.isArray(jwks?.keys) ? jwks.keys : null;
    };
    if (!jwksCache || Date.now() - jwksCache.at > 3_600_000) {
      const keys = await fetchKeys();
      if (keys) jwksCache = { keys, at: Date.now() };
    }
    let keys = jwksCache?.keys ?? [];
    let jwk = keys.find((k: any) => k.kid === header.kid && k.kty === "RSA");
    if (!jwk) {
      const fresh = await fetchKeys();
      if (fresh) { jwksCache = { keys: fresh, at: Date.now() }; keys = fresh; }
      jwk = keys.find((k: any) => k.kid === header.kid && k.kty === "RSA");
    }
    if (!jwk) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (claims.iss !== "https://accounts.google.com" ||
        !(claims.aud === cfg.id || (Array.isArray(claims.aud) && claims.aud.includes(cfg.id))) ||
        typeof claims.exp !== "number" || claims.exp <= nowSec ||
        claims.nonce !== nonce || typeof claims.sub !== "string") {
      return null;
    }
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" });
      const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key,
        Buffer.from(parts[2]!, "base64url"));
      return ok ? claims : null;
    } catch { return null; }
  };

  app.post("/api/v1/step-up/oauth/start", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const input = await c.req.json().catch(() => null) as any;
    const actionOk = STEPUP_ACTIONS.includes(input?.action);
    const keyOk = input?.action === "publisher.key.enroll"
      ? input?.keyId === undefined || input?.keyId === null
      : typeof input?.keyId === "string" && UUID_RE2.test(input.keyId);
    if (!input || !actionOk || !keyOk || typeof input?.publisherId !== "string" ||
        !UUID_RE2.test(input.publisherId) || typeof input?.returnTo !== "string") {
      return oauthDeny(c, 400, "invalid_target");
    }
    const returnTo = input.returnTo as string;
    if (!(returnTo === "/app" || returnTo.startsWith("/app/") || returnTo.startsWith("/app?")) ||
        returnTo.includes("://") || returnTo.startsWith("//") ||
        /[#\\\r\n]/.test(returnTo)) {
      return oauthDeny(c, 400, "invalid_return_to");
    }
    const pub = await deps.client.execute({
      sql: "SELECT id FROM cloud_publishers WHERE id=?", args: [input.publisherId],
    });
    if (!pub.rows[0]) return oauthDeny(c, 404, "unknown_publisher");
    const cfg = oauthConfig();
    if (!cfg) return oauthDeny(c, 503, "oauth_unavailable");
    const redirectUri = `${oauthOrigin(c)}/api/v1/step-up/oauth/callback`;
    const flowState = crypto.randomUUID().replaceAll("-", "");
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const { verifier, challenge } = oauthPkce();
    const now = new Date();
    await deps.client.execute({
      sql: "INSERT INTO cloud_step_up_oauth_states(state,user_id,session_id,action,publisher_id,key_id,nonce,code_verifier,redirect_uri,return_to,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [flowState, user, authSession(c), input.action, input.publisherId,
        input.keyId ?? null, nonce, verifier, redirectUri, returnTo,
        new Date(now.getTime() + 600_000).toISOString(), now.toISOString()],
    });
    const url = new URL(cfg.authUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", cfg.id);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", "openid email");
    url.searchParams.set("state", flowState);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("max_age", "300");
    return c.json({ authorizationUrl: url.toString(), expiresIn: 600 });
  });

  app.get("/api/v1/step-up/oauth/callback", async (c) => {
    const user = await requireUser(c);
    if (!user || !deps.client) return fail(c, user ? 503 : 401);
    const cfg = oauthConfig();
    if (!cfg) return oauthDeny(c, 503, "oauth_unavailable");
    const params = new URL(c.req.url).searchParams;
    const flowState = params.get("state");
    if (!flowState) return oauthDeny(c, 400, "invalid_callback");
    const providerError = params.get("error");
    const code = params.get("code");
    const row = (await deps.client.execute({
      sql: "SELECT * FROM cloud_step_up_oauth_states WHERE state=?", args: [flowState],
    })).rows[0] as any | undefined;
    if (!row) return oauthDeny(c, 400, "invalid_callback");
    const redirect = (param: string, value: string) => {
      const sep = String(row.return_to).includes("?") ? "&" : "?";
      c.header("cache-control", "no-store");
      return c.redirect(`${row.return_to}${sep}${param}=${encodeURIComponent(value)}`, 303);
    };
    const consume = async () => {
      await deps.client!.execute({
        sql: "UPDATE cloud_step_up_oauth_states SET consumed_at=? WHERE state=? AND consumed_at IS NULL",
        args: [new Date().toISOString(), flowState],
      }).catch(() => {});
    };
    if (providerError) { await consume(); return redirect("stepUpError", "provider_denied"); }
    if (!code) return redirect("stepUpError", "invalid_callback");
    const expired = String(row.expires_at) <= new Date().toISOString();
    const consumed = row.consumed_at !== null && row.consumed_at !== undefined;
    if (String(row.user_id) !== user || String(row.session_id) !== authSession(c)) {
      return redirect("stepUpError", "invalid_callback");
    }
    if (expired || consumed) { await consume(); return redirect("stepUpError", "step_up_expired"); }
    await consume();
    if (code.length === 0 || code.length > 4096) return redirect("stepUpError", "invalid_callback");
    const tokens = await oauthExchange(cfg, code, String(row.redirect_uri), String(row.code_verifier));
    const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : null;
    if (!idToken) return redirect("stepUpError", "invalid_token");
    const claims = await oauthVerifyIdToken(cfg, idToken, String(row.nonce));
    if (!claims) return redirect("stepUpError", "invalid_token");
    const nowSec = Math.floor(Date.now() / 1000);
    const authTime = typeof claims.auth_time === "number" ? claims.auth_time : null;
    const fresh = authTime !== null && authTime <= nowSec + 60 && nowSec - authTime <= 300;
    if (!fresh) return redirect("stepUpError", "stale_authentication");
    const linked = await deps.client.execute({
      sql: "SELECT account_id FROM account WHERE user_id=? AND provider_id='google'",
      args: [user],
    });
    if (!(linked.rows as any[]).some((r) => String((r as any).account_id) === claims.sub)) {
      return redirect("stepUpError", "account_mismatch");
    }
    const grantId = crypto.randomUUID();
    const now = new Date();
    await deps.client.execute({
      sql: "INSERT INTO cloud_step_up_grants(id,user_id,session_id,action,publisher_id,key_id,method,expires_at,created_at) VALUES(?,?,?,?,?,?, 'oauth',?,?)",
      args: [grantId, user, authSession(c), String(row.action), String(row.publisher_id),
        (row.key_id as string | null) ?? null,
        new Date(now.getTime() + 300_000).toISOString(), now.toISOString()],
    });
    return redirect("stepUpGrant", grantId);
  });

  app.notFound((c) =>
    c.json(
      {
        code: NOT_FOUND.code,
        requestId: c.get("requestId"),
        messageKey: NOT_FOUND.messageKey,
        retryable: NOT_FOUND.retryable,
      },
      NOT_FOUND.status,
    ),
  );

  app.onError((_err, c) =>
    c.json(
      {
        code: TEMPORARY_FAILURE.code,
        requestId: c.get("requestId"),
        messageKey: TEMPORARY_FAILURE.messageKey,
        retryable: TEMPORARY_FAILURE.retryable,
      },
      TEMPORARY_FAILURE.status,
    ),
  );

  return app;
}

export type App = ReturnType<typeof createApp>;
