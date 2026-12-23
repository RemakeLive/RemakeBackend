import type { Client } from "@libsql/client";
import { randomUUID } from "node:crypto";

export type ModerationErrorKind = "notFound" | "forbidden" | "conflict" | "badRequest" | "quotaExceeded" | "database";
export class ModerationError extends Error {
  constructor(public kind: ModerationErrorKind) { super(kind); }
}

export interface Candidate {
  id: string; publisherId: string; namespace: string; pluginId: string;
  version: string; target: string; sha256: string; size: number;
  keyId: string; keyFingerprint: string;
  yanked: boolean; yankReason: string | null;
  advisory: { severity: string; message: string; url: string | null } | null;
}

export interface AssetView {
  id: string; sha256: string; mime: string; width: number; height: number;
  size: number; createdAt: string; label?: string;
}

type Row = { [key: string]: unknown };
type Tx = Awaited<ReturnType<Client["transaction"]>>;
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
const str = (v: unknown): string => String(v ?? "");
const nowIso = () => new Date().toISOString();
const MAX_ASSETS = 200;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;

export class ModerationStore {
  constructor(private client: Client) {}

  private async audit(tx: Tx, actor: string, publisherId: string, subject: string, action: string): Promise<void> {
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
    if (!r.rows[0]) throw new ModerationError("forbidden");
  }

  /** Independent-review guards shared by decide/yank/advisory/inspection. */
  private async reviewContext(tx: Tx, actor: string, releaseId: string) {
    const rel = await tx.execute({
      sql: "SELECT publisher_id,publisher_key_id,upload_id,requested_by,status FROM cloud_releases WHERE id=?",
      args: [releaseId],
    });
    if (!rel.rows[0]) throw new ModerationError("notFound");
    const row = rel.rows[0] as Row;
    const publisherId = str(row.publisher_id);
    const member = await tx.execute({
      sql: "SELECT 1 FROM cloud_publisher_memberships WHERE publisher_id=? AND user_id=?",
      args: [publisherId, actor],
    });
    if (member.rows[0]) throw new ModerationError("forbidden");
    const key = await tx.execute({
      sql: "SELECT requested_by,status FROM cloud_publisher_keys WHERE id=? AND publisher_id=?",
      args: [str(row.publisher_key_id), publisherId],
    });
    const upload = await tx.execute({
      sql: "SELECT requested_by,status,object_key FROM cloud_upload_sessions WHERE id=? AND publisher_id=?",
      args: [str(row.upload_id), publisherId],
    });
    if (row.requested_by === actor || key.rows[0]?.requested_by === actor || upload.rows[0]?.requested_by === actor) {
      throw new ModerationError("forbidden");
    }
    const pub = await tx.execute({ sql: "SELECT status FROM cloud_publishers WHERE id=?", args: [publisherId] });
    return { row, publisherId, keyStatus: str(key.rows[0]?.status), keyRequester: str(key.rows[0]?.requested_by), upload, publisherStatus: str(pub.rows[0]?.status) };
  }

  private candidateOf(row: Row): Candidate {
    return {
      id: str(row.id), publisherId: str(row.publisher_id), namespace: str(row.namespace),
      pluginId: str(row.plugin_id), version: str(row.version), target: str(row.target),
      sha256: str(row.expected_sha256), size: num(row.expected_size),
      keyId: str(row.key_id), keyFingerprint: str(row.fingerprint),
      yanked: num(row.yanked) === 1, yankReason: (row.yank_reason as string | null) ?? null,
      advisory: row.advisory_severity
        ? { severity: str(row.advisory_severity), message: str(row.advisory_message), url: (row.advisory_url as string | null) ?? null }
        : null,
    };
  }

  async queue(actor: string, after: string | null): Promise<{ items: Candidate[]; nextCursor: string | null }> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, actor);
      const sql = `SELECT r.id,r.publisher_id,p.namespace,r.plugin_id,r.version,r.target,u.expected_sha256,u.expected_size,k.key_id,k.fingerprint,r.yanked,r.yank_reason,r.advisory_severity,r.advisory_message,r.advisory_url
        FROM cloud_releases r
        JOIN cloud_publishers p ON p.id=r.publisher_id
        JOIN cloud_upload_sessions u ON u.id=r.upload_id AND u.publisher_id=r.publisher_id
        JOIN cloud_publisher_keys k ON k.id=r.publisher_key_id AND k.publisher_id=r.publisher_id
        JOIN cloud_verification_jobs j ON j.upload_id=u.id AND j.release_id=r.id
        WHERE r.status='antivirus_passed' AND j.status='antivirus_passed' AND j.result_class='antivirus_passed'
          AND p.status='approved' AND k.status='approved'
          AND r.requested_by<>? AND u.requested_by<>? AND k.requested_by<>?
          AND NOT EXISTS (SELECT 1 FROM cloud_publisher_memberships m WHERE m.publisher_id=r.publisher_id AND m.user_id=?)
        ${after ? "AND r.id>?" : ""}
        ORDER BY r.id LIMIT 51`;
      const r = await tx.execute({ sql, args: after ? [actor, actor, actor, actor, after] : [actor, actor, actor, actor] });
      await tx.commit();
      const items = (r.rows as Row[]).map((row) => this.candidateOf(row));
      const more = items.length > 50;
      return { items: items.slice(0, 50), nextCursor: more && items[49] ? items[49]!.id : null };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async decide(actor: string, releaseId: string, decision: string, reasonCode: string, approve: boolean): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, actor);
      const ctx = await this.reviewContext(tx, actor, releaseId);
      const yanked = await tx.execute({ sql: "SELECT yanked FROM cloud_releases WHERE id=?", args: [releaseId] });
      if (num(yanked.rows[0]?.yanked) === 1) throw new ModerationError("conflict");
      const prev = await tx.execute({
        sql: "SELECT actor_user_id,decision,reason_code FROM cloud_moderation_events WHERE release_id=?",
        args: [releaseId],
      });
      if (prev.rows[0]) {
        const p = prev.rows[0] as Row;
        if (p.actor_user_id === actor && p.decision === decision && p.reason_code === reasonCode) {
          await tx.commit();
          return;
        }
        throw new ModerationError("conflict");
      }
      const job = await tx.execute({
        sql: "SELECT status,result_class FROM cloud_verification_jobs WHERE upload_id=? AND release_id=?",
        args: [str(ctx.row.upload_id), releaseId],
      });
      if (ctx.row.status !== "antivirus_passed" || !job.rows[0] ||
          job.rows[0].status !== "antivirus_passed" || job.rows[0].result_class !== "antivirus_passed") {
        throw new ModerationError("conflict");
      }
      if (approve && (ctx.publisherStatus !== "approved" || ctx.keyStatus !== "approved")) {
        throw new ModerationError("conflict");
      }
      const status = approve ? "review_approved" : "review_rejected";
      await tx.execute({ sql: "UPDATE cloud_releases SET status=? WHERE id=?", args: [status, releaseId] });
      await tx.execute({
        sql: "INSERT INTO cloud_moderation_events(id,release_id,actor_user_id,decision,reason_code,created_at) VALUES(?,?,?,?,?,?)",
        args: [randomUUID(), releaseId, actor, decision, reasonCode, nowIso()],
      });
      await this.audit(tx, actor, ctx.publisherId, releaseId, approve ? "release.review_approved" : "release.review_rejected");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async yank(actor: string, releaseId: string, reason: string): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, actor);
      const ctx = await this.reviewContext(tx, actor, releaseId);
      const cur = await tx.execute({ sql: "SELECT yanked FROM cloud_releases WHERE id=?", args: [releaseId] });
      if (num(cur.rows[0]?.yanked) === 1) throw new ModerationError("conflict");
      await tx.execute({
        sql: "UPDATE cloud_releases SET yanked=1,yank_reason=? WHERE id=?",
        args: [reason, releaseId],
      });
      await this.audit(tx, actor, ctx.publisherId, releaseId, "release.yanked");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async advisory(actor: string, releaseId: string, severity: string, message: string, url: string | null): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, actor);
      const ctx = await this.reviewContext(tx, actor, releaseId);
      await tx.execute({
        sql: "UPDATE cloud_releases SET advisory_severity=?,advisory_message=?,advisory_url=? WHERE id=?",
        args: [severity, message, url, releaseId],
      });
      await this.audit(tx, actor, ctx.publisherId, releaseId, "release.advisory_recorded");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async inspection(actor: string, releaseId: string): Promise<{ objectKey: string; uploadId: string }> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, actor);
      const ctx = await this.reviewContext(tx, actor, releaseId);
      const job = await tx.execute({
        sql: "SELECT status FROM cloud_verification_jobs WHERE upload_id=? AND release_id=?",
        args: [str(ctx.row.upload_id), releaseId],
      });
      if (ctx.row.status !== "antivirus_passed" || job.rows[0]?.status !== "antivirus_passed") {
        throw new ModerationError("conflict");
      }
      const objectKey = str(ctx.upload.rows[0]?.object_key);
      await this.audit(tx, actor, ctx.publisherId, releaseId, "release.inspection_granted");
      await tx.commit();
      return { objectKey, uploadId: str(ctx.row.upload_id) };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  // --- Assets ---
  private assetView(row: Row): AssetView {
    const view: AssetView = {
      id: str(row.id), sha256: str(row.sha256), mime: str(row.mime),
      width: num(row.width), height: num(row.height), size: num(row.size),
      createdAt: str(row.created_at),
    };
    if (row.label !== null && row.label !== undefined) view.label = str(row.label);
    return view;
  }

  async uploadAsset(
    owner: string, sha256: string, mime: string, width: number, height: number,
    content: Uint8Array, label: string | null,
  ): Promise<{ created: boolean; asset: AssetView }> {
    const tx = await this.client.transaction("write");
    try {
      const existing = await tx.execute({
        sql: "SELECT * FROM cloud_assets WHERE owner_user_id=? AND sha256=?",
        args: [owner, sha256],
      });
      if (existing.rows[0]) {
        await tx.commit();
        return { created: false, asset: this.assetView(existing.rows[0] as Row) };
      }
      const totals = await tx.execute({
        sql: "SELECT count(*) AS n, COALESCE(sum(size),0) AS bytes FROM cloud_assets WHERE owner_user_id=?",
        args: [owner],
      });
      if (num(totals.rows[0]?.n) >= MAX_ASSETS || num(totals.rows[0]?.bytes) + content.length > MAX_ASSET_BYTES) {
        throw new ModerationError("quotaExceeded");
      }
      const id = randomUUID();
      await tx.execute({
        sql: "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,label,content,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        args: [id, owner, sha256, mime, width, height, content.length, label, content, nowIso()],
      });
      const row = await tx.execute({ sql: "SELECT * FROM cloud_assets WHERE id=?", args: [id] });
      await tx.commit();
      return { created: true, asset: this.assetView(row.rows[0] as Row) };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async listAssets(owner: string, afterAt: string | null, afterId: string | null, limit: number): Promise<AssetView[]> {
    const sql = afterAt
      ? "SELECT * FROM cloud_assets WHERE owner_user_id=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?"
      : "SELECT * FROM cloud_assets WHERE owner_user_id=? ORDER BY created_at DESC,id DESC LIMIT ?";
    const args = afterAt ? [owner, afterAt, afterAt, afterId, limit] : [owner, limit];
    const r = await this.client.execute({ sql, args });
    return (r.rows as Row[]).map((row) => this.assetView(row));
  }

  async readAsset(owner: string, id: string): Promise<{ mime: string; content: Uint8Array } | null> {
    const r = await this.client.execute({
      sql: "SELECT mime,content FROM cloud_assets WHERE id=? AND owner_user_id=?",
      args: [id, owner],
    });
    if (!r.rows[0]) return null;
    const v = r.rows[0].content;
    const content = v instanceof Uint8Array ? v
      : v instanceof ArrayBuffer ? new Uint8Array(v)
      : new Uint8Array(Buffer.from(String(v)));
    return { mime: str(r.rows[0].mime), content };
  }

  async renameAsset(owner: string, id: string, label: string | null): Promise<AssetView> {
    const tx = await this.client.transaction("write");
    try {
      const r = await tx.execute({ sql: "SELECT * FROM cloud_assets WHERE id=? AND owner_user_id=?", args: [id, owner] });
      if (!r.rows[0]) throw new ModerationError("notFound");
      await tx.execute({ sql: "UPDATE cloud_assets SET label=? WHERE id=?", args: [label, id] });
      await tx.commit();
      return this.assetView({ ...(r.rows[0] as Row), label });
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }

  async deleteAsset(owner: string, id: string): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      const r = await tx.execute({ sql: "SELECT id FROM cloud_assets WHERE id=? AND owner_user_id=?", args: [id, owner] });
      if (!r.rows[0]) throw new ModerationError("notFound");
      const refs = await tx.execute({
        sql: "SELECT 1 FROM cloud_library_versions v JOIN cloud_library_documents d ON d.id=v.document_id WHERE d.owner_user_id=? AND instr(v.document,?)>0 LIMIT 1",
        args: [owner, id],
      });
      if (refs.rows[0]) throw new ModerationError("conflict");
      await tx.execute({ sql: "DELETE FROM cloud_assets WHERE id=?", args: [id] });
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof ModerationError ? e : new ModerationError("database");
    }
  }
}
