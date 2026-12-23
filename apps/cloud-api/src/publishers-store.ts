import type { Client } from "@libsql/client";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";

export type PublisherErrorKind =
  | "unauthorized" | "notFound" | "forbidden" | "conflict" | "tooManyRequests"
  | "insufficientStorage" | "badRequest" | "gone" | "stepUpRequired" | "stepUpExpired" | "database";

export class PublisherError extends Error {
  constructor(public kind: PublisherErrorKind) { super(kind); }
}

export interface PublisherRecord { id: string; namespace: string; status: string; role: string }
export interface KeyRecordOut { id: string; keyId: string; publicKey: string; fingerprint: string; status: string }
export interface ReleaseRecord {
  id: string; publisherId: string; uploadId: string; publisherKeyId: string;
  pluginId: string; version: string; target: string; status: string;
  yanked: boolean; yankReason: string | null;
  advisory: { severity: string; message: string; url: string | null } | null;
}

type Row = { [key: string]: unknown };
type Tx = Awaited<ReturnType<Client["transaction"]>>;
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
const str = (v: unknown): string => String(v ?? "");
const nowIso = () => new Date().toISOString();

export function validNamespace(s: string): boolean {
  return s.length >= 2 && s.length <= 63 && /^[a-z]/.test(s) &&
    !s.endsWith("-") && /^[a-z0-9-]+$/.test(s);
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function verifyEd25519(publicKeyB64: string, signatureB64: string, message: string): boolean {
  try {
    const raw = Buffer.from(publicKeyB64, "base64");
    const sig = Buffer.from(signatureB64, "base64");
    if (raw.length !== 32 || sig.length !== 64) return false;
    if (raw.toString("base64") !== publicKeyB64 || sig.toString("base64") !== signatureB64) return false;
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der", type: "spki",
    });
    return verify(null, Buffer.from(message), key, sig);
  } catch {
    return false;
  }
}

export const fingerprintOf = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex");

export class PublishersStore {
  constructor(private client: Client) {}

  private async audit(tx: Tx | Client, actor: string, publisherId: string | null, subject: string | null, action: string): Promise<void> {
    await tx.execute({
      sql: "INSERT INTO cloud_audit_events(id,actor_user_id,publisher_id,subject_id,action,created_at) VALUES(?,?,?,?,?,?)",
      args: [randomUUID(), actor, publisherId, subject, action, nowIso()],
    });
  }

  private async requireReviewer(tx: Tx, user: string): Promise<void> {
    const r = await tx.execute({
      sql: "SELECT 1 FROM cloud_account_roles WHERE user_id=? AND role IN ('admin','moderator') LIMIT 1",
      args: [user],
    });
    if (!r.rows[0]) throw new PublisherError("forbidden");
  }

  private async membership(tx: Tx, publisherId: string, user: string): Promise<string | null> {
    const r = await tx.execute({
      sql: "SELECT role FROM cloud_publisher_memberships WHERE publisher_id=? AND user_id=?",
      args: [publisherId, user],
    });
    return r.rows[0] ? str(r.rows[0].role) : null;
  }

  private async lockPublisher(tx: Tx, publisherId: string, actor: string, ownerOnly: boolean): Promise<string> {
    const p = await tx.execute({ sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [publisherId] });
    if (!p.rows[0]) throw new PublisherError("notFound");
    const role = await this.membership(tx, publisherId, actor);
    if (!role) throw new PublisherError("notFound");
    if (ownerOnly && role !== "owner") throw new PublisherError("forbidden");
    return str(p.rows[0].status);
  }

  private async userExists(tx: Tx, user: string): Promise<boolean> {
    const r = await tx.execute({ sql: "SELECT EXISTS(SELECT 1 FROM users WHERE id=?) AS ok", args: [user] });
    return r.rows[0]?.ok === 1;
  }

  private async withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = await this.client.transaction("write");
    try {
      const out = await fn(tx);
      await tx.commit();
      return out;
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof PublisherError ? e : new PublisherError("database");
    }
  }

  async createPending(user: string, namespace: string): Promise<PublisherRecord> {
    return this.withTx(async (tx) => {
      if (!(await this.userExists(tx, user))) throw new PublisherError("unauthorized");
      const pending = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_publisher_memberships m JOIN cloud_publishers p ON p.id=m.publisher_id WHERE m.user_id=? AND m.role='owner' AND p.status='pending'",
        args: [user],
      });
      if (num(pending.rows[0]?.n) >= 10) throw new PublisherError("tooManyRequests");
      const dup = await tx.execute({ sql: "SELECT 1 FROM cloud_publishers WHERE namespace=?", args: [namespace] });
      if (dup.rows[0]) throw new PublisherError("conflict");
      const id = randomUUID();
      await tx.execute({
        sql: "INSERT INTO cloud_publishers(id,namespace,status,created_at) VALUES(?,?, 'pending',?)",
        args: [id, namespace, nowIso()],
      });
      await tx.execute({
        sql: "INSERT INTO cloud_publisher_memberships(publisher_id,user_id,role) VALUES(?,?, 'owner')",
        args: [id, user],
      });
      await this.audit(tx, user, id, null, "publisher.requested");
      return { id, namespace, status: "pending", role: "owner" };
    });
  }

  async listForUser(user: string): Promise<PublisherRecord[]> {
    const r = await this.client.execute({
      sql: "SELECT p.id,p.namespace,p.status,m.role FROM cloud_publishers p JOIN cloud_publisher_memberships m ON m.publisher_id=p.id WHERE m.user_id=? ORDER BY p.created_at,p.id",
      args: [user],
    });
    return (r.rows as Row[]).map((row) => ({
      id: str(row.id), namespace: str(row.namespace), status: str(row.status), role: str(row.role),
    }));
  }

  async adminList(user: string): Promise<{ id: string; namespace: string; status: string }[]> {
    return this.withTx(async (tx) => {
      await this.requireReviewer(tx, user);
      const r = await tx.execute({ sql: "SELECT id,namespace,status FROM cloud_publishers ORDER BY created_at,id" });
      return (r.rows as Row[]).map((row) => ({ id: str(row.id), namespace: str(row.namespace), status: str(row.status) }));
    });
  }

  async approvePublisher(user: string, id: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.requireReviewer(tx, user);
      const r = await tx.execute({ sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [id] });
      if (!r.rows[0]) throw new PublisherError("notFound");
      if (r.rows[0].status !== "pending") throw new PublisherError("conflict");
      await tx.execute({ sql: "UPDATE cloud_publishers SET status='approved' WHERE id=?", args: [id] });
      await this.audit(tx, user, id, null, "publisher.approved");
    });
  }

  async members(actor: string, id: string): Promise<{ userId: string; role: string }[]> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, false);
      const r = await tx.execute({
        sql: "SELECT user_id,role FROM cloud_publisher_memberships WHERE publisher_id=? ORDER BY user_id",
        args: [id],
      });
      return (r.rows as Row[]).map((row) => ({ userId: str(row.user_id), role: str(row.role) }));
    });
  }

  async setMember(actor: string, id: string, target: string, role: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, true);
      const old = await this.membership(tx, id, target);
      if (old === "owner") throw new PublisherError("conflict");
      if (old === null) {
        const c = await tx.execute({ sql: "SELECT count(*) AS n FROM cloud_publisher_memberships WHERE publisher_id=?", args: [id] });
        if (num(c.rows[0]?.n) >= 1000) throw new PublisherError("insufficientStorage");
      }
      if (!(await this.userExists(tx, target))) throw new PublisherError("notFound");
      if (old !== role) {
        await tx.execute({
          sql: "INSERT INTO cloud_publisher_memberships(publisher_id,user_id,role) VALUES(?,?,?) ON CONFLICT(publisher_id,user_id) DO UPDATE SET role=excluded.role",
          args: [id, target, role],
        });
        await this.audit(tx, actor, id, target, "publisher.member_changed");
      }
    });
  }

  async removeMember(actor: string, id: string, target: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, true);
      const role = await this.membership(tx, id, target);
      if (!role) throw new PublisherError("notFound");
      if (role === "owner") throw new PublisherError("conflict");
      await tx.execute({ sql: "DELETE FROM cloud_publisher_memberships WHERE publisher_id=? AND user_id=?", args: [id, target] });
      await this.audit(tx, actor, id, target, "publisher.member_removed");
    });
  }

  async leave(actor: string, id: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, false);
      const role = await this.membership(tx, id, actor);
      if (!role) throw new PublisherError("notFound");
      if (role === "owner") throw new PublisherError("conflict");
      await tx.execute({ sql: "DELETE FROM cloud_publisher_memberships WHERE publisher_id=? AND user_id=?", args: [id, actor] });
      await this.audit(tx, actor, id, actor, "publisher.member_left");
    });
  }

  async deleteUnused(actor: string, id: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, true);
      const checks: [string, boolean][] = [
        ["cloud_publisher_memberships", true], ["cloud_publisher_keys", false],
        ["cloud_publisher_key_challenges", false], ["cloud_upload_sessions", false],
        ["cloud_releases", false], ["cloud_publisher_transfers", false], ["cloud_step_up_grants", false],
      ];
      for (const [table, compareUser] of checks) {
        const sql = compareUser
          ? `SELECT EXISTS(SELECT 1 FROM ${table} WHERE publisher_id=? AND user_id<>?) AS ok`
          : `SELECT EXISTS(SELECT 1 FROM ${table} WHERE publisher_id=?) AS ok`;
        const r = await tx.execute({ sql, args: compareUser ? [id, actor] : [id] });
        if (r.rows[0]?.ok === 1) throw new PublisherError("conflict");
      }
      await tx.execute({ sql: "DELETE FROM cloud_publisher_memberships WHERE publisher_id=?", args: [id] });
      await tx.execute({ sql: "DELETE FROM cloud_publishers WHERE id=?", args: [id] });
      await this.audit(tx, actor, id, null, "publisher.deleted");
    });
  }

  async offerTransfer(actor: string, id: string, recipient: string): Promise<{ id: string; offeredBy: string; recipientUserId: string }> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, true);
      if (!(await this.userExists(tx, recipient))) throw new PublisherError("notFound");
      const transferId = randomUUID();
      const ins = await tx.execute({
        sql: "INSERT INTO cloud_publisher_transfers(publisher_id,id,offered_by,recipient,created_at,expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(publisher_id) DO NOTHING",
        args: [id, transferId, actor, recipient, nowIso(), new Date(Date.now() + 24 * 3600_000).toISOString()],
      });
      if (ins.rowsAffected === 0) throw new PublisherError("conflict");
      await this.audit(tx, actor, id, recipient, "publisher.transfer_offered");
      return { id: transferId, offeredBy: actor, recipientUserId: recipient };
    });
  }

  async currentTransfer(actor: string, id: string): Promise<{ id: string; offeredBy: string; recipientUserId: string }> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, false);
      const r = await tx.execute({
        sql: "SELECT id,offered_by,recipient FROM cloud_publisher_transfers WHERE publisher_id=? AND expires_at>? AND (offered_by=? OR recipient=?)",
        args: [id, nowIso(), actor, actor],
      });
      if (!r.rows[0]) throw new PublisherError("notFound");
      return { id: str(r.rows[0].id), offeredBy: str(r.rows[0].offered_by), recipientUserId: str(r.rows[0].recipient) };
    });
  }

  async cancelTransfer(actor: string, id: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, true);
      await tx.execute({ sql: "DELETE FROM cloud_publisher_transfers WHERE publisher_id=?", args: [id] });
    });
  }

  async acceptTransfer(actor: string, id: string, transferId: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, id, actor, false);
      const r = await tx.execute({
        sql: "SELECT offered_by,recipient FROM cloud_publisher_transfers WHERE publisher_id=? AND id=? AND recipient=? AND expires_at>?",
        args: [id, transferId, actor, nowIso()],
      });
      if (!r.rows[0]) throw new PublisherError("notFound");
      const offeredBy = str(r.rows[0].offered_by);
      const issuerRole = await this.membership(tx, id, offeredBy);
      const recipientRole = await this.membership(tx, id, actor);
      if (issuerRole !== "owner" || recipientRole === null || recipientRole === "owner") {
        throw new PublisherError("conflict");
      }
      await tx.execute({ sql: "UPDATE cloud_publisher_memberships SET role='admin' WHERE publisher_id=? AND user_id=?", args: [id, offeredBy] });
      await tx.execute({ sql: "UPDATE cloud_publisher_memberships SET role='owner' WHERE publisher_id=? AND user_id=?", args: [id, actor] });
      await tx.execute({ sql: "DELETE FROM cloud_publisher_transfers WHERE publisher_id=? AND id=?", args: [id, transferId] });
      await this.audit(tx, actor, id, offeredBy, "publisher.transfer_accepted");
    });
  }

  // --- Step-up grants (password method) ---
  async mintGrant(user: string, sessionToken: string, action: string, publisherId: string, keyId: string | null): Promise<string> {
    const id = randomUUID();
    await this.client.execute({
      sql: "INSERT INTO cloud_step_up_grants(id,user_id,session_id,action,publisher_id,key_id,method,expires_at,created_at) VALUES(?,?,?,?,?,?, 'password',?,?)",
      args: [id, user, sessionToken, action, publisherId, keyId, new Date(Date.now() + 300_000).toISOString(), nowIso()],
    });
    return id;
  }

  private async grantState(tx: Tx, grantId: string, user: string, sessionToken: string, action: string, publisherId: string, keyId: string | null): Promise<void> {
    const r = await tx.execute({ sql: "SELECT * FROM cloud_step_up_grants WHERE id=?", args: [grantId] });
    const row = r.rows[0] as Row | undefined;
    if (!row) throw new PublisherError("stepUpRequired");
    const matches = row.user_id === user && row.session_id === sessionToken && row.action === action &&
      row.publisher_id === publisherId && (row.key_id ?? null) === keyId;
    if (!matches || row.consumed_at !== null) throw new PublisherError("stepUpRequired");
    if (str(row.expires_at) <= nowIso()) throw new PublisherError("stepUpExpired");
  }

  private async consumeGrant(tx: Tx, grantId: string, user: string, sessionToken: string, action: string, publisherId: string, keyId: string | null): Promise<void> {
    await this.grantState(tx, grantId, user, sessionToken, action, publisherId, keyId);
    await tx.execute({ sql: "UPDATE cloud_step_up_grants SET consumed_at=? WHERE id=?", args: [nowIso(), grantId] });
  }

  async validateGrant(user: string, sessionToken: string, grantId: string, action: string, publisherId: string, keyId: string | null): Promise<void> {
    return this.withTx(async (tx) => { await this.grantState(tx, grantId, user, sessionToken, action, publisherId, keyId); });
  }

  // --- Publisher keys ---
  private async publisherForKeys(tx: Tx, publisherId: string, actor: string, requireApproved: boolean): Promise<string> {
    const p = await tx.execute({ sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [publisherId] });
    if (!p.rows[0]) throw new PublisherError("notFound");
    const role = await this.membership(tx, publisherId, actor);
    if (!role) throw new PublisherError("notFound");
    if (requireApproved && p.rows[0].status !== "approved") throw new PublisherError("forbidden");
    if (role === "viewer") throw new PublisherError("forbidden");
    return str(p.rows[0].status);
  }

  async createChallenge(user: string, sessionToken: string, publisherId: string, grantId: string): Promise<{ challengeId: string; nonce: string; expiresIn: number }> {
    return this.withTx(async (tx) => {
      await this.grantState(tx, grantId, user, sessionToken, "publisher.key.enroll", publisherId, null);
      await this.publisherForKeys(tx, publisherId, user, false);
      const challengeId = randomUUID();
      const nonce = randomBytes(32).toString("hex");
      const expires = new Date(Date.now() + 300_000).toISOString();
      await tx.execute({
        sql: "INSERT INTO cloud_publisher_key_challenges(id,publisher_id,actor_user_id,nonce,expires_at,created_at) VALUES(?,?,?,?,?,?)",
        args: [challengeId, publisherId, user, nonce, expires, nowIso()],
      });
      return { challengeId, nonce, expiresIn: 300 };
    });
  }

  async registerKey(
    user: string, sessionToken: string, publisherId: string,
    input: { challengeId: string; keyId: string; publicKey: string; signature: string; stepUpGrant: string },
  ): Promise<KeyRecordOut> {
    return this.withTx(async (tx) => {
      await this.publisherForKeys(tx, publisherId, user, true);
      const ch = await tx.execute({
        sql: "SELECT nonce FROM cloud_publisher_key_challenges WHERE id=? AND publisher_id=? AND actor_user_id=? AND consumed_at IS NULL AND expires_at>?",
        args: [input.challengeId, publisherId, user, nowIso()],
      });
      if (!ch.rows[0]) throw new PublisherError("conflict");
      const nonce = str(ch.rows[0].nonce);
      const message = `tiktools-cloud-publisher-key-v1\n${publisherId}\n${input.challengeId}\n${nonce}\n${input.keyId}\n${input.publicKey}`;
      if (!verifyEd25519(input.publicKey, input.signature, message)) throw new PublisherError("badRequest");
      const count = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_publisher_keys WHERE publisher_id=? AND status<>'revoked'",
        args: [publisherId],
      });
      if (num(count.rows[0]?.n) >= 10) throw new PublisherError("tooManyRequests");
      await this.consumeGrant(tx, input.stepUpGrant, user, sessionToken, "publisher.key.enroll", publisherId, null);
      await tx.execute({ sql: "UPDATE cloud_publisher_key_challenges SET consumed_at=? WHERE id=?", args: [nowIso(), input.challengeId] });
      const raw = Buffer.from(input.publicKey, "base64");
      const fingerprint = fingerprintOf(raw);
      const dup = await tx.execute({
        sql: "SELECT 1 FROM cloud_publisher_keys WHERE key_id=? OR fingerprint=? LIMIT 1",
        args: [input.keyId, fingerprint],
      });
      if (dup.rows[0]) throw new PublisherError("conflict");
      const id = randomUUID();
      await tx.execute({
        sql: "INSERT INTO cloud_publisher_keys(id,publisher_id,key_id,public_key,fingerprint,status,requested_by,created_at) VALUES(?,?,?,?,?,'pending',?,?)",
        args: [id, publisherId, input.keyId, input.publicKey, fingerprint, user, nowIso()],
      });
      await this.audit(tx, user, publisherId, id, "publisher_key.requested");
      return { id, keyId: input.keyId, publicKey: input.publicKey, fingerprint, status: "pending" };
    });
  }

  async listKeys(actor: string, publisherId: string, admin: boolean): Promise<KeyRecordOut[]> {
    return this.withTx(async (tx) => {
      if (admin) await this.requireReviewer(tx, actor);
      else await this.publisherForKeys(tx, publisherId, actor, false);
      const r = await tx.execute({
        sql: "SELECT id,key_id,public_key,fingerprint,status FROM cloud_publisher_keys WHERE publisher_id=? ORDER BY created_at,id",
        args: [publisherId],
      });
      return (r.rows as Row[]).map((row) => ({
        id: str(row.id), keyId: str(row.key_id), publicKey: str(row.public_key),
        fingerprint: str(row.fingerprint), status: str(row.status),
      }));
    });
  }

  private async keyRow(tx: Tx, publisherId: string, keyUuid: string): Promise<Row> {
    const r = await tx.execute({
      sql: "SELECT * FROM cloud_publisher_keys WHERE id=? AND publisher_id=?",
      args: [keyUuid, publisherId],
    });
    if (!r.rows[0]) throw new PublisherError("notFound");
    return r.rows[0] as Row;
  }

  async revokeKey(actor: string, publisherId: string, keyUuid: string): Promise<void> {
    return this.withTx(async (tx) => {
      const role = await this.membership(tx, publisherId, actor);
      if (!role || (role !== "owner" && role !== "admin")) throw new PublisherError("forbidden");
      const row = await this.keyRow(tx, publisherId, keyUuid);
      if (row.status === "revoked") throw new PublisherError("conflict");
      await tx.execute({ sql: "UPDATE cloud_publisher_keys SET status='revoked' WHERE id=?", args: [keyUuid] });
      await this.audit(tx, actor, publisherId, keyUuid, "publisher_key.revoked");
    });
  }

  async approveKey(user: string, sessionToken: string, publisherId: string, keyUuid: string, grantId: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.requireReviewer(tx, user);
      const row = await this.keyRow(tx, publisherId, keyUuid);
      if (row.status !== "pending") throw new PublisherError("conflict");
      await this.consumeGrant(tx, grantId, user, sessionToken, "publisher.key.approve", publisherId, keyUuid);
      await tx.execute({ sql: "UPDATE cloud_publisher_keys SET status='approved',approved_by=? WHERE id=?", args: [user, keyUuid] });
      await this.audit(tx, user, publisherId, keyUuid, "publisher_key.approved");
    });
  }

  async adminRevokeKey(user: string, publisherId: string, keyUuid: string): Promise<void> {
    return this.withTx(async (tx) => {
      await this.requireReviewer(tx, user);
      const row = await this.keyRow(tx, publisherId, keyUuid);
      if (row.status === "revoked") throw new PublisherError("conflict");
      if (row.status !== "approved") throw new PublisherError("conflict");
      await tx.execute({ sql: "UPDATE cloud_publisher_keys SET status='revoked' WHERE id=?", args: [keyUuid] });
      await this.audit(tx, user, publisherId, keyUuid, "publisher_key.revoked");
    });
  }

  // --- Uploads (local quarantine; content PUT handled by the route) ---
  private async authorizeUpload(tx: Tx, publisherId: string, actor: string): Promise<void> {
    const p = await tx.execute({ sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [publisherId] });
    if (!p.rows[0]) throw new PublisherError("notFound");
    const role = await this.membership(tx, publisherId, actor);
    if (!role) throw new PublisherError("notFound");
    if (p.rows[0].status !== "approved" || role === "viewer") throw new PublisherError("forbidden");
  }

  async reserveUpload(
    user: string, publisherId: string, idemKey: string, size: number, sha256: string,
  ): Promise<{ id: string; objectKey: string; remainingSeconds: number }> {
    return this.withTx(async (tx) => {
      await this.authorizeUpload(tx, publisherId, user);
      const existing = await tx.execute({
        sql: "SELECT * FROM cloud_upload_sessions WHERE publisher_id=? AND idempotency_key=?",
        args: [publisherId, idemKey],
      });
      if (existing.rows[0]) {
        const row = existing.rows[0] as Row;
        if (row.requested_by !== user || num(row.expected_size) !== size ||
            row.expected_sha256 !== sha256 || row.status !== "pending") {
          throw new PublisherError("conflict");
        }
        const remaining = Math.floor((new Date(str(row.expires_at)).getTime() - Date.now()) / 1000);
        if (remaining < 1) throw new PublisherError("gone");
        return { id: str(row.id), objectKey: str(row.object_key), remainingSeconds: remaining };
      }
      const count = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_upload_sessions WHERE publisher_id=? AND status='pending' AND expires_at>?",
        args: [publisherId, nowIso()],
      });
      if (num(count.rows[0]?.n) >= 10) throw new PublisherError("tooManyRequests");
      const id = randomUUID();
      const objectKey = `quarantine/${publisherId}/${id}`;
      const expires = new Date(Date.now() + 300_000).toISOString();
      await tx.execute({
        sql: "INSERT INTO cloud_upload_sessions(id,publisher_id,requested_by,idempotency_key,expected_size,expected_sha256,object_key,status,expires_at,created_at) VALUES(?,?,?,?,?,?,?,'pending',?,?)",
        args: [id, publisherId, user, idemKey, size, sha256, objectKey, expires, nowIso()],
      });
      await this.audit(tx, user, publisherId, id, "upload.requested");
      return { id, objectKey, remainingSeconds: 300 };
    });
  }

  async uploadRow(id: string): Promise<Row | null> {
    const r = await this.client.execute({ sql: "SELECT * FROM cloud_upload_sessions WHERE id=?", args: [id] });
    return (r.rows[0] as Row | undefined) ?? null;
  }

  async finishUpload(user: string, id: string, versionId: string): Promise<void> {
    return this.withTx(async (tx) => {
      const r = await tx.execute({
        sql: "SELECT * FROM cloud_upload_sessions WHERE id=? AND requested_by=?",
        args: [id, user],
      });
      if (!r.rows[0]) throw new PublisherError("notFound");
      const row = r.rows[0] as Row;
      if (row.status === "quarantined") return;
      if (row.status !== "pending") throw new PublisherError("conflict");
      if (str(row.expires_at) <= nowIso()) throw new PublisherError("gone");
      await tx.execute({
        sql: "UPDATE cloud_upload_sessions SET status='quarantined',version_id=? WHERE id=?",
        args: [versionId, id],
      });
      await this.audit(tx, user, str(row.publisher_id), id, "upload.quarantined");
    });
  }

  // --- Releases ---
  async submitRelease(
    user: string,
    input: { uploadId: string; publisherKeyId: string; pluginId: string; version: string; target: string },
  ): Promise<{ created: boolean; release: ReleaseRecord }> {
    return this.withTx(async (tx) => {
      const up = await tx.execute({
        sql: "SELECT * FROM cloud_upload_sessions WHERE id=? AND requested_by=?",
        args: [input.uploadId, user],
      });
      if (!up.rows[0]) throw new PublisherError("notFound");
      const upload = up.rows[0] as Row;
      if (upload.status !== "quarantined") throw new PublisherError("conflict");
      const publisherId = str(upload.publisher_id);
      const pub = await tx.execute({ sql: "SELECT namespace,status FROM cloud_publishers WHERE id=?", args: [publisherId] });
      if (!pub.rows[0] || pub.rows[0].status !== "approved") throw new PublisherError("forbidden");
      const namespace = str(pub.rows[0].namespace);
      const validPlugin = (id: string) =>
        id.length <= 256 && id.includes(".") && id.split(".").every((p) => p.length > 0 && /^[a-z0-9_-]+$/.test(p)) &&
        (id.startsWith(`${namespace}.`) && id.length > namespace.length + 1);
      const semverOk = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/.test(input.version);
      const targetOk = input.target === "any" || /^[a-z][a-z0-9_-]{1,127}$/.test(input.target);
      if (!validPlugin(input.pluginId) || !semverOk || !targetOk) throw new PublisherError("badRequest");
      const key = await tx.execute({
        sql: "SELECT status FROM cloud_publisher_keys WHERE id=? AND publisher_id=?",
        args: [input.publisherKeyId, publisherId],
      });
      if (!key.rows[0] || key.rows[0].status !== "approved") throw new PublisherError("forbidden");
      const existing = await tx.execute({
        sql: "SELECT * FROM cloud_releases WHERE upload_id=? AND publisher_key_id=? AND plugin_id=? AND version=? AND target=?",
        args: [input.uploadId, input.publisherKeyId, input.pluginId, input.version, input.target],
      });
      if (existing.rows[0]) return { created: false, release: this.releaseOf(existing.rows[0] as Row) };
      const dup = await tx.execute({
        sql: "SELECT 1 FROM cloud_releases WHERE publisher_id=? AND plugin_id=? AND version=? AND target=? LIMIT 1",
        args: [publisherId, input.pluginId, input.version, input.target],
      });
      if (dup.rows[0]) throw new PublisherError("conflict");
      const id = randomUUID();
      await tx.execute({
        sql: "INSERT INTO cloud_releases(id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by,created_at) VALUES(?,?,?,?,?,?,?,'antivirus_passed',?,?)",
        args: [id, publisherId, input.uploadId, input.publisherKeyId, input.pluginId, input.version, input.target, user, nowIso()],
      });
      // Replica deviation: the Rust scanner worker (run-workers) produces the
      // antivirus_passed job asynchronously; here the job is recorded passed
      // at submission so the moderation queue is reachable in tests.
      await tx.execute({
        sql: "INSERT INTO cloud_verification_jobs(id,upload_id,release_id,status,result_class,created_at) VALUES(?,?,?, 'antivirus_passed','antivirus_passed',?)",
        args: [randomUUID(), input.uploadId, id, nowIso()],
      });
      await this.audit(tx, user, publisherId, id, "release.submitted");
      const row = await tx.execute({ sql: "SELECT * FROM cloud_releases WHERE id=?", args: [id] });
      return { created: true, release: this.releaseOf(row.rows[0] as Row) };
    });
  }

  private releaseOf(row: Row): ReleaseRecord {
    return {
      id: str(row.id), publisherId: str(row.publisher_id), uploadId: str(row.upload_id),
      publisherKeyId: str(row.publisher_key_id), pluginId: str(row.plugin_id),
      version: str(row.version), target: str(row.target), status: str(row.status),
      yanked: num(row.yanked) === 1, yankReason: (row.yank_reason as string | null) ?? null,
      advisory: row.advisory_severity
        ? { severity: str(row.advisory_severity), message: str(row.advisory_message), url: (row.advisory_url as string | null) ?? null }
        : null,
    };
  }

  async getRelease(actor: string, id: string): Promise<ReleaseRecord> {
    const r = await this.client.execute({ sql: "SELECT * FROM cloud_releases WHERE id=?", args: [id] });
    if (!r.rows[0]) throw new PublisherError("notFound");
    const rec = this.releaseOf(r.rows[0] as Row);
    if (!(await this.membershipView(rec.publisherId, actor)) && !(await this.isReviewer(actor))) {
      throw new PublisherError("notFound");
    }
    return rec;
  }

  private async membershipView(publisherId: string, user: string): Promise<boolean> {
    const r = await this.client.execute({
      sql: "SELECT EXISTS(SELECT 1 FROM cloud_publisher_memberships WHERE publisher_id=? AND user_id=?) AS ok",
      args: [publisherId, user],
    });
    return r.rows[0]?.ok === 1;
  }

  private async isReviewer(user: string): Promise<boolean> {
    const r = await this.client.execute({
      sql: "SELECT 1 FROM cloud_account_roles WHERE user_id=? AND role IN ('admin','moderator') LIMIT 1",
      args: [user],
    });
    return !!r.rows[0];
  }

  async listPublisherReleases(actor: string, publisherId: string): Promise<ReleaseRecord[]> {
    return this.withTx(async (tx) => {
      await this.lockPublisher(tx, publisherId, actor, false);
      const r = await tx.execute({ sql: "SELECT * FROM cloud_releases WHERE publisher_id=? ORDER BY created_at,id", args: [publisherId] });
      return (r.rows as Row[]).map((row) => this.releaseOf(row));
    });
  }

  // --- Registry generations (seeded fixtures served verbatim) ---
  async seedGeneration(input: {
    generation: number; inventorySha256: string; manifestSha256: string;
    rootFingerprint: string; indexKeyId: string; files: Record<string, string | Uint8Array>;
  }): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await tx.execute({
        sql: "INSERT INTO cloud_registry_generations(generation,inventory_sha256,manifest_sha256,root_fingerprint,index_key_id,release_count,file_count,activated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(generation) DO UPDATE SET inventory_sha256=excluded.inventory_sha256,manifest_sha256=excluded.manifest_sha256,root_fingerprint=excluded.root_fingerprint,index_key_id=excluded.index_key_id,file_count=excluded.file_count,activated_at=excluded.activated_at",
        args: [input.generation, input.inventorySha256, input.manifestSha256, input.rootFingerprint, input.indexKeyId, 0, Object.keys(input.files).length, nowIso()],
      });
      await tx.execute({ sql: "DELETE FROM cloud_registry_files WHERE generation=?", args: [input.generation] });
      for (const [path, content] of Object.entries(input.files)) {
        await tx.execute({
          sql: "INSERT INTO cloud_registry_files(generation,path,content) VALUES(?,?,?)",
          args: [input.generation, path, Buffer.from(content)],
        });
      }
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof PublisherError ? e : new PublisherError("database");
    }
  }

  async currentGeneration(): Promise<Row | null> {
    const r = await this.client.execute({
      sql: "SELECT * FROM cloud_registry_generations ORDER BY generation DESC LIMIT 1",
    });
    return (r.rows[0] as Row | undefined) ?? null;
  }

  async generationFile(generation: number, path: string): Promise<Uint8Array | null> {
    const r = await this.client.execute({
      sql: "SELECT content FROM cloud_registry_files WHERE generation=? AND path=?",
      args: [generation, path],
    });
    const v = r.rows[0]?.content;
    if (v === null || v === undefined) return null;
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength);
    return new Uint8Array(Buffer.from(String(v)));
  }

  async generationManifest(generation: number): Promise<unknown> {
    const bytes = await this.generationFile(generation, "manifest.json");
    if (!bytes) {
      // Deterministic fallback location used by the Rust registry layout.
      const alt = await this.generationFile(generation, "metadata/manifest.json");
      if (!alt) return null;
      return JSON.parse(new TextDecoder().decode(alt)) as unknown;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  }
}
