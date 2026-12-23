import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";

/**
 * Ed25519 JWT bridge for scoped sync credentials, mirroring
 * crates/cloud-api/src/sync_credentials.rs. The key is derived
 * deterministically from AUTH_SECRET (sha256 seed), stable across restarts;
 * revocation cutoffs are in-process, like the Rust RevocationList.
 */
export const ISSUER = "remake-backend";
export const AUDIENCE = "remake-sync-v1";
export const LIFETIME_SECONDS = 300;
export const SCOPE_READ = "sync.read";
export const SCOPE_WRITE = "sync.write";
export const ALLOWED_SCOPES = [SCOPE_READ, SCOPE_WRITE, "remote.control", "signer.use"] as const;
const KEY_ID = "sync-v1";

const b64url = (b: Uint8Array | string): string =>
  Buffer.from(b as string).toString("base64url");
const unb64url = (s: string): Buffer => Buffer.from(s, "base64url");

export interface SyncClaims {
  sub: string; origin: string; iss: string; aud: string;
  iat: number; exp: number; iat_ms: number; jti: string; scopes: string[];
}

export class CredentialBridge {
  private priv: KeyObject;
  private pub: KeyObject;
  private pubRaw: Buffer;
  private cutoffs = new Map<string, number>();

  constructor(private origin: string) {
    const secret = process.env.AUTH_SECRET ?? "dev-only-change-me-secret-32b!!";
    const seed = createHash("sha256").update("remake-sync-signing-v1").update(secret).digest();
    const pkcs8 = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]);
    this.priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    this.pub = createPublicKey(this.priv);
    const spki = this.pub.export({ format: "der", type: "spki" }) as Buffer;
    this.pubRaw = spki.subarray(spki.length - 32);
  }

  mint(subject: string, scopes: string[], lifetime = LIFETIME_SECONDS): { token: string; ttl: number } {
    const granted = [...new Set(scopes)].sort();
    if (!subject || lifetime <= 0 || granted.length === 0 || granted.length > ALLOWED_SCOPES.length ||
        granted.some((s) => !(ALLOWED_SCOPES as readonly string[]).includes(s))) {
      throw new Error("invalid sync scopes");
    }
    const iat = Math.floor(Date.now() / 1000);
    const claims: SyncClaims = {
      sub: subject, origin: this.origin, iss: ISSUER, aud: AUDIENCE,
      iat, exp: iat + lifetime, iat_ms: Date.now(),
      jti: randomBytes(16).toString("hex"), scopes: granted,
    };
    const header = { alg: "EdDSA", typ: "JWT", kid: KEY_ID };
    const head = b64url(JSON.stringify(header));
    const body = b64url(JSON.stringify(claims));
    const sig = sign(null, Buffer.from(`${head}.${body}`), this.priv);
    return { token: `${head}.${body}.${b64url(sig)}`, ttl: lifetime };
  }

  verify(token: string): SyncClaims {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("malformed");
    const [head, body, sig] = parts as [string, string, string];
    const header = JSON.parse(unb64url(head).toString()) as any;
    if (header.alg !== "EdDSA" || header.kid !== KEY_ID) throw new Error("bad header");
    if (!verify(null, Buffer.from(`${head}.${body}`), this.pub, unb64url(sig))) throw new Error("bad signature");
    const claims = JSON.parse(unb64url(body).toString()) as SyncClaims;
    if (claims.iss !== ISSUER || claims.aud !== AUDIENCE || claims.origin !== this.origin) throw new Error("bad claims");
    if (claims.exp <= Math.floor(Date.now() / 1000)) throw new Error("expired");
    return claims;
  }

  revokeBefore(subject: string, atMs: number): void {
    this.cutoffs.set(subject, Math.max(this.cutoffs.get(subject) ?? 0, atMs));
  }

  isRevoked(subject: string, iatMs?: number): boolean {
    const cutoff = this.cutoffs.get(subject);
    return cutoff !== undefined && iatMs !== undefined && iatMs < cutoff;
  }

  jwksJson(): string {
    return JSON.stringify({
      keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: KEY_ID, x: b64url(this.pubRaw) }],
    });
  }
}

export const looksLikeJwt = (t: string): boolean => (t.match(/\./g) ?? []).length === 2;
