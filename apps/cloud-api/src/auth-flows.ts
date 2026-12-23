import type { Client } from "@libsql/client";
import { createHash, randomBytes } from "node:crypto";
import { newSessionToken } from "./auth";

/**
 * Native login-code and desktop PKCE handoff replicas
 * (crates/cloud-api/src/login_code.rs and desktop.rs).
 *
 * Deviation, documented: the Rust relay delivers the code over the
 * remote-control WebSocket to already-connected devices. This replica has
 * no remote-control transport yet, so delivery only happens behind
 * ALLOW_TEST_SEED=1 (the code is then readable via the seed-gated outbox
 * endpoint, like a connected device receiving the frame). Without seed
 * mode relay reports 409 "no devices", matching the Rust no-session path.
 * Digest binding, TTLs, attempt limits and generation invalidation are
 * identical.
 */

const CODE_TTL = 300;
const RESERVATION_TTL = 300;
const MAX_ATTEMPTS = 5;
const HANDOFF_TTL = 60;
const SESSION_TTL = 7 * 24 * 3600;

const secret = () => process.env.AUTH_SECRET ?? "dev-only-change-me-secret-32b!!";
const origin = () => process.env.APP_ORIGIN ?? "http://127.0.0.1:3000";
const now = () => Math.floor(Date.now() / 1000);
const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

function codeDigest(reservationId: string, nonce: string, code: string): string {
  const h = createHash("sha256");
  h.update("tiktools-login-code-v1\0");
  h.update(secret());
  h.update(reservationId);
  h.update("\0");
  h.update(nonce);
  h.update("\0");
  h.update(code);
  return h.digest("hex");
}

export async function getGeneration(client: Client, userId: string): Promise<number> {
  const r = await client.execute({
    sql: "SELECT generation FROM cloud_handoff_generations WHERE user_id=?",
    args: [userId],
  });
  return r.rows[0] ? Number(r.rows[0].generation) : 0;
}

export async function bumpGeneration(client: Client, userId: string): Promise<void> {
  await client.execute({
    sql: "INSERT INTO cloud_handoff_generations(user_id,generation) VALUES(?,1) ON CONFLICT(user_id) DO UPDATE SET generation=generation+1",
    args: [userId],
  });
}

export async function createSession(client: Client, userId: string): Promise<{ token: string; expiresAt: number }> {
  const token = newSessionToken();
  await client.execute({
    sql: "INSERT INTO sessions(token,user_id) VALUES(?,?)",
    args: [token, userId],
  });
  return { token, expiresAt: now() + SESSION_TTL };
}

export async function reserveLoginCode(
  client: Client,
  input: { email?: unknown; deviceNonce?: unknown },
): Promise<{ status: number; body?: Record<string, unknown> }> {
  const email = typeof input.email === "string" ? input.email : "";
  const nonce = typeof input.deviceNonce === "string" ? input.deviceNonce : "";
  if (!email || email.length > 256 || !email.includes("@") || !nonce || nonce.length > 128) {
    return { status: 400 };
  }
  const u = await client.execute({
    sql: "SELECT id FROM users WHERE lower(email)=lower(?)",
    args: [email],
  });
  const userId = u.rows[0] ? String(u.rows[0].id) : null;
  const reservationId = randomBytes(16).toString("hex");
  const generation = userId ? await getGeneration(client, userId) : 0;
  const expiresAt = now() + RESERVATION_TTL;
  await client.execute({
    sql: "INSERT INTO cloud_login_reservations(hash,user_id,email,device_nonce,origin,generation,expires_at) VALUES(?,?,?,?,?,?,?)",
    args: [sha256hex(reservationId), userId, email, nonce, origin(), generation, expiresAt],
  });
  return {
    status: 200,
    body: { reservationId, deviceNonce: nonce, requiresOAuth: userId === null, expiresAt },
  };
}

async function loadReservation(client: Client, reservationId: string) {
  const r = await client.execute({
    sql: "SELECT * FROM cloud_login_reservations WHERE hash=?",
    args: [sha256hex(reservationId)],
  });
  return r.rows[0] ?? null;
}

export async function relayLoginCode(
  client: Client,
  input: { reservationId?: unknown; deviceNonce?: unknown },
  allowSeed: boolean,
): Promise<{ status: number; body?: Record<string, unknown> }> {
  const reservationId = typeof input.reservationId === "string" ? input.reservationId : "";
  const nonce = typeof input.deviceNonce === "string" ? input.deviceNonce : "";
  const res = await loadReservation(client, reservationId);
  if (!res || res.device_nonce !== nonce || Number(res.expires_at) <= now()) return { status: 401 };
  if (!res.user_id) return { status: 403 };
  if (!allowSeed) return { status: 409 };
  const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0");
  const expiresAt = now() + CODE_TTL;
  await client.execute({
    sql: "INSERT INTO cloud_login_codes(reservation_hash,digest,attempts,expires_at,origin,code_plain) VALUES(?,?,?,?,?,?) ON CONFLICT(reservation_hash) DO UPDATE SET digest=excluded.digest,attempts=0,expires_at=excluded.expires_at,code_plain=excluded.code_plain",
    args: [sha256hex(reservationId), codeDigest(reservationId, nonce, code), 0, expiresAt, String(res.origin), code],
  });
  return { status: 200, body: { delivered: 1, expiresAt } };
}

export async function redeemLoginCode(
  client: Client,
  input: { reservationId?: unknown; deviceNonce?: unknown; code?: unknown },
): Promise<{ status: number; body?: Record<string, unknown> }> {
  const reservationId = typeof input.reservationId === "string" ? input.reservationId : "";
  const nonce = typeof input.deviceNonce === "string" ? input.deviceNonce : "";
  const code = typeof input.code === "string" ? input.code : "";
  if (!/^\d{6}$/.test(code)) return { status: 400 };
  const res = await loadReservation(client, reservationId);
  if (!res || res.device_nonce !== nonce || Number(res.expires_at) <= now() || res.origin !== origin()) {
    return { status: 401 };
  }
  if (!res.user_id) return { status: 403 };
  const userId = String(res.user_id);
  if ((await getGeneration(client, userId)) !== Number(res.generation)) return { status: 401 };
  const hash = sha256hex(reservationId);
  const rec = await client.execute({
    sql: "SELECT * FROM cloud_login_codes WHERE reservation_hash=?",
    args: [hash],
  });
  const row = rec.rows[0];
  if (!row || Number(row.expires_at) <= now() || row.origin !== res.origin) return { status: 401 };
  if (codeDigest(reservationId, nonce, code) !== row.digest) {
    const attempts = Number(row.attempts) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await client.execute({ sql: "DELETE FROM cloud_login_codes WHERE reservation_hash=?", args: [hash] });
    } else {
      await client.execute({
        sql: "UPDATE cloud_login_codes SET attempts=? WHERE reservation_hash=?",
        args: [attempts, hash],
      });
    }
    return { status: 401 };
  }
  await client.execute({ sql: "DELETE FROM cloud_login_codes WHERE reservation_hash=?", args: [hash] });
  const session = await createSession(client, userId);
  await bumpGeneration(client, userId);
  return { status: 200, body: { sessionToken: session.token, expiresAt: session.expiresAt } };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function loopbackCallback(redirectUri: string, code: string, state: string): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  return url.toString();
}

export async function issueHandoff(
  client: Client,
  userId: string,
  input: { redirectUri?: unknown; codeChallenge?: unknown; state?: unknown },
): Promise<{ status: number; body?: Record<string, unknown> }> {
  const redirectUri = typeof input.redirectUri === "string" ? input.redirectUri : "";
  const codeChallenge = typeof input.codeChallenge === "string" ? input.codeChallenge : "";
  const state = typeof input.state === "string" ? input.state : "";
  if (state.length < 16 || state.length > 256 || !/^[A-Za-z0-9\-_.~]+$/.test(state)) {
    return { status: 400 };
  }
  if (!redirectUri || !codeChallenge) return { status: 400 };
  const code = randomBytes(32).toString("hex");
  const generation = await getGeneration(client, userId);
  await client.execute({
    sql: "INSERT INTO cloud_handoffs(code_hash,user_id,redirect_uri,code_challenge,generation,expires_at,used) VALUES(?,?,?,?,?,?,0)",
    args: [sha256hex(code), userId, redirectUri, codeChallenge, generation, now() + HANDOFF_TTL],
  });
  const callbackUrl = loopbackCallback(redirectUri, code, state);
  if (!callbackUrl) return { status: 400 };
  return { status: 200, body: { callbackUrl } };
}

export async function redeemHandoff(
  client: Client,
  input: { code?: unknown; redirectUri?: unknown; codeVerifier?: unknown },
): Promise<{ status: number; body?: Record<string, unknown> }> {
  const code = typeof input.code === "string" ? input.code : "";
  const redirectUri = typeof input.redirectUri === "string" ? input.redirectUri : "";
  const verifier = typeof input.codeVerifier === "string" ? input.codeVerifier : "";
  if (code.length > 128 || redirectUri.length > 2048 || verifier.length > 128) return { status: 400 };
  const hash = sha256hex(code);
  const r = await client.execute({
    sql: "SELECT * FROM cloud_handoffs WHERE code_hash=?",
    args: [hash],
  });
  const row = r.rows[0];
  if (!row || Number(row.used) === 1 || Number(row.expires_at) <= now()) return { status: 401 };
  const userId = String(row.user_id);
  if ((await getGeneration(client, userId)) !== Number(row.generation)) return { status: 401 };
  if (row.redirect_uri !== redirectUri) return { status: 401 };
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  if (challenge !== row.code_challenge) return { status: 401 };
  await client.execute({ sql: "UPDATE cloud_handoffs SET used=1 WHERE code_hash=?", args: [hash] });
  const session = await createSession(client, userId);
  return { status: 200, body: { sessionToken: session.token, expiresAt: session.expiresAt } };
}

export async function seedOutboxCode(client: Client, reservationId: string): Promise<string | null> {
  const r = await client.execute({
    sql: "SELECT code_plain FROM cloud_login_codes WHERE reservation_hash=?",
    args: [sha256hex(reservationId)],
  });
  const v = r.rows[0]?.code_plain;
  return typeof v === "string" && v ? v : null;
}
