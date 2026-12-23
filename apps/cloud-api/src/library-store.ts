import type { Client } from "@libsql/client";
import { createHash, randomUUID } from "node:crypto";
import { canonical, safe, validate } from "./portable";

const MAX_DOCUMENTS = 100;
const MAX_VERSIONS = 100;
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE = 50;

export type LibraryErrorKind =
  | "notFound" | "unauthorized" | "forbidden" | "conflict" | "badRequest"
  | "insufficientStorage" | "corruptIdentity" | "payloadTooLarge" | "database";

export class LibraryError extends Error {
  constructor(public kind: LibraryErrorKind) { super(kind); }
}

export interface LibraryRecord {
  id: string;
  kind: string;
  slug: string;
  revision: number;
  title: string;
  sha256: string;
  status: string;
  document: unknown;
  forkOfDocument?: string | null;
  forkOfRevision?: number | null;
}

export interface LibraryPage { after?: string | null; kind?: string | null; q?: string | null }

type Row = { [key: string]: unknown };
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
const str = (v: unknown): string => String(v ?? "");

export function portableDigest(document: unknown): string {
  return createHash("sha256").update(canonical(document)).digest("hex");
}
export function validIdentity(kind: string, sha256: string, document: unknown): boolean {
  return portableDigest(document) === sha256 && documentValid(kind, document);
}
export function documentValid(kind: string, doc: unknown): boolean {
  // cloud_contracts::portable::document = safe + template/profile shape.
  // Overlay/package substrate validation lives in Rust overlay entities;
  // the replica accepts structurally safe documents with a string id.
  if (kind === "template") return validate("rule-templates", (doc as { id?: string })?.id ?? "", doc);
  if (kind === "profile") return validate("profiles", (doc as { id?: string })?.id ?? "", doc);
  if (kind === "overlay" || kind === "package") {
    if (typeof doc !== "object" || doc === null || Array.isArray(doc) || !safe(doc)) return false;
    const d = doc as Record<string, unknown>;
    // Generic library document (id-addressed) or v3 overlay widget backup
    // ({title, behavior, template}, validated structurally by overlays.ts).
    return typeof d.id === "string" ||
      (typeof d.title === "string" && typeof d.template === "string" &&
        typeof d.behavior === "object" && d.behavior !== null) ||
      (kind === "package" && d.packageVersion === 1 &&
        typeof d.title === "string" && Array.isArray(d.items));
  }
  return false;
}
export const LIBRARY_KINDS = ["template", "profile", "overlay", "package"] as const;
function titleOf(kind: string, doc: Record<string, unknown>): string {
  const v: unknown = kind === "profile" ? doc.name : doc.title;
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { default?: unknown }).default === "string") {
    return (v as { default: string }).default;
  }
  return "";
}

const SELECT_PRIVATE =
  "SELECT d.id,d.kind,d.slug,v.revision,v.title,v.sha256,v.status,v.document,d.fork_of_document,d.fork_of_revision FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id";
const SELECT_PUBLIC =
  "SELECT d.id,d.kind,d.slug,v.revision,v.title,v.sha256,v.status,v.document FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id";

function recordOf(r: Row, provenance: boolean): LibraryRecord {
  return {
    id: str(r.id), kind: str(r.kind), slug: str(r.slug), revision: num(r.revision),
    title: str(r.title), sha256: str(r.sha256), status: str(r.status),
    document: JSON.parse(str(r.document)),
    forkOfDocument: provenance ? (r.fork_of_document as string | null) ?? null : null,
    forkOfRevision: provenance ? (r.fork_of_revision === null || r.fork_of_revision === undefined ? null : num(r.fork_of_revision)) : null,
  };
}

type Tx = Awaited<ReturnType<Client["transaction"]>>;

export class LibraryStore {
  constructor(private client: Client) {}

  private async audit(tx: Tx, actor: string, id: string, action: string): Promise<void> {
    await tx.execute({
      sql: "INSERT INTO cloud_audit_events(id,actor_user_id,subject_id,action,created_at) VALUES(?,?,?,?,?)",
      args: [randomUUID(), actor, id, action, new Date().toISOString()],
    });
  }

  private async requireUser(tx: Tx, user: string): Promise<void> {
    const r = await tx.execute({ sql: "SELECT EXISTS(SELECT 1 FROM users WHERE id=?) AS ok", args: [user] });
    if (r.rows[0]?.ok !== 1) throw new LibraryError("unauthorized");
  }

  private async requireReviewer(tx: Tx, user: string): Promise<void> {
    const r = await tx.execute({
      sql: "SELECT 1 FROM cloud_account_roles WHERE user_id=? AND role IN ('admin','moderator') LIMIT 1",
      args: [user],
    });
    if (!r.rows[0]) throw new LibraryError("forbidden");
  }

  private async quota(tx: Tx, user: string, extraBytes: number): Promise<void> {
    const r = await tx.execute({
      sql: "SELECT COALESCE(sum(length(v.document)),0) AS bytes FROM cloud_library_versions v JOIN cloud_library_documents d ON d.id=v.document_id WHERE d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package')",
      args: [user],
    });
    if (num(r.rows[0]?.bytes) + extraBytes > MAX_BYTES) throw new LibraryError("insufficientStorage");
  }

  private async insertVersion(tx: Tx, id: string, revision: number, kind: string, document: unknown): Promise<void> {
    const stored = JSON.parse(canonical(document)) as unknown;
    if (!documentValid(kind, stored)) throw new LibraryError("badRequest");
    await tx.execute({
      sql: "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,?,?,?,?,'draft',?)",
      args: [id, revision, titleOf(kind, stored as Record<string, unknown>), canonical(stored), portableDigest(stored), new Date().toISOString()],
    });
  }

  private pageWhere(page: LibraryPage): { sql: string; args: (string | number)[] } {
    const parts: string[] = [];
    const args: (string | number)[] = [];
    if (page.after) { parts.push("d.id>?"); args.push(page.after); }
    if (page.kind) { parts.push("d.kind=?"); args.push(page.kind); }
    if (page.q) { parts.push("instr(lower(v.title),lower(?))>0"); args.push(page.q); }
    return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", args };
  }

  async create(user: string, kind: string, document: unknown, opts?: { slug?: string }): Promise<{ id: string }> {
    if (!documentValid(kind, document)) throw new LibraryError("badRequest");
    const tx = await this.client.transaction("write");
    try {
      await this.requireUser(tx, user);
      const count = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_library_documents WHERE owner_user_id=? AND kind IN ('template','profile','overlay','package')",
        args: [user],
      });
      if (num(count.rows[0]?.n) >= MAX_DOCUMENTS) throw new LibraryError("insufficientStorage");
      await this.quota(tx, user, new TextEncoder().encode(canonical(document)).length);
      const slug = opts?.slug ?? (document as { id?: unknown }).id;
      if (typeof slug !== "string" || !slug) throw new LibraryError("badRequest");
      const id = randomUUID();
      const ins = await tx.execute({
        sql: "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,created_at) VALUES(?,?,?,?,1,?) ON CONFLICT(owner_user_id,kind,slug) DO NOTHING",
        args: [id, user, kind, slug, new Date().toISOString()],
      });
      if (ins.rowsAffected === 0) throw new LibraryError("conflict");
      await this.insertVersion(tx, id, 1, kind, document);
      await this.audit(tx, user, id, "library.created");
      await tx.commit();
      return { id };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async listOwned(user: string, page: LibraryPage): Promise<LibraryRecord[]> {
    const w = this.pageWhere(page);
    const r = await this.client.execute({
      sql: `${SELECT_PRIVATE} AND v.revision=d.revision WHERE d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package')${w.sql} ORDER BY d.id LIMIT ${PAGE + 1}`,
      args: [user, ...w.args],
    });
    return (r.rows as Row[]).map((row) => recordOf(row, true));
  }

  async getOwned(user: string, id: string): Promise<LibraryRecord> {
    const r = await this.client.execute({
      sql: `${SELECT_PRIVATE} AND v.revision=d.revision WHERE d.id=? AND d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package')`,
      args: [id, user],
    });
    if (!r.rows[0]) throw new LibraryError("notFound");
    return recordOf(r.rows[0] as Row, true);
  }

  async update(user: string, id: string, expected: number, document: unknown): Promise<{ revision: number }> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireUser(tx, user);
      const cur = await tx.execute({
        sql: "SELECT kind,slug,revision FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind IN ('template','profile','overlay','package')",
        args: [id, user],
      });
      if (!cur.rows[0]) throw new LibraryError("notFound");
      const row = cur.rows[0] as Row;
      const revision = num(row.revision);
      if (revision !== expected) throw new LibraryError("conflict");
      if (!documentValid(str(row.kind), document) ||
          ((document as { id?: unknown }).id !== undefined &&
           (document as { id?: unknown }).id !== row.slug)) {
        throw new LibraryError("badRequest");
      }
      if (revision >= MAX_VERSIONS) throw new LibraryError("insufficientStorage");
      await this.quota(tx, user, new TextEncoder().encode(canonical(document)).length);
      const next = revision + 1;
      await this.insertVersion(tx, id, next, str(row.kind), document);
      await tx.execute({ sql: "UPDATE cloud_library_documents SET revision=? WHERE id=?", args: [next, id] });
      await this.audit(tx, user, id, "library.updated");
      await tx.commit();
      return { revision: next };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async delete(user: string, id: string, expected: number): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireUser(tx, user);
      const cur = await tx.execute({
        sql: "SELECT revision FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind IN ('template','profile','overlay','package')",
        args: [id, user],
      });
      if (!cur.rows[0]) throw new LibraryError("notFound");
      if (num(cur.rows[0].revision) !== expected) throw new LibraryError("conflict");
      await tx.execute({ sql: "DELETE FROM cloud_library_versions WHERE document_id=?", args: [id] });
      await tx.execute({ sql: "DELETE FROM cloud_library_documents WHERE id=?", args: [id] });
      await this.audit(tx, user, id, "library.deleted");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async owned(user: string, id: string): Promise<boolean> {
    const r = await this.client.execute({
      sql: "SELECT EXISTS(SELECT 1 FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind IN ('template','profile','overlay','package')) AS ok",
      args: [id, user],
    });
    return r.rows[0]?.ok === 1;
  }

  async versions(user: string, id: string, after: number): Promise<LibraryRecord[]> {
    const r = await this.client.execute({
      sql: `${SELECT_PRIVATE} WHERE d.id=? AND d.owner_user_id=? AND v.revision>? ORDER BY v.revision LIMIT ${PAGE + 1}`,
      args: [id, user, after],
    });
    return (r.rows as Row[]).map((row) => recordOf(row, true));
  }

  async version(user: string, id: string, revision: number): Promise<LibraryRecord> {
    const r = await this.client.execute({
      sql: `${SELECT_PRIVATE} WHERE d.id=? AND d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package') AND v.revision=?`,
      args: [id, user, revision],
    });
    if (!r.rows[0]) throw new LibraryError("notFound");
    return recordOf(r.rows[0] as Row, true);
  }

  /** Owner delete without a revision precondition (v3 overlay remove). */
  async deleteAny(user: string, id: string, kind: string): Promise<void> {
    const r = await this.client.execute({
      sql: "DELETE FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind=?",
      args: [id, user, kind],
    });
    if (r.rowsAffected === 0) throw new LibraryError("notFound");
    await this.client.execute({
      sql: "DELETE FROM cloud_library_versions WHERE document_id=?",
      args: [id],
    }).catch(() => {});
  }

  /** Deletes old draft/rejected/withdrawn revisions beyond the newest `keep`. */
  async prune(user: string, id: string, keep: number): Promise<number> {
    const doc = await this.client.execute({
      sql: "SELECT revision,published_revision FROM cloud_library_documents WHERE id=? AND owner_user_id=? AND kind='overlay'",
      args: [id, user],
    });
    if (!doc.rows[0]) throw new LibraryError("notFound");
    const current = Number((doc.rows[0] as Row).revision);
    const publishedRaw = (doc.rows[0] as Row).published_revision;
    const published: string | null = publishedRaw === null || publishedRaw === undefined ? null : String(publishedRaw);
    const del = await this.client.execute({
      sql: `DELETE FROM cloud_library_versions WHERE document_id=? AND status IN ('draft','rejected','withdrawn')
        AND revision NOT IN (SELECT revision FROM cloud_library_versions WHERE document_id=? ORDER BY revision DESC LIMIT ?)
        AND revision<>? AND (? IS NULL OR revision<>?)`,
      args: [id, id, keep, current, published, published],
    });
    return del.rowsAffected;
  }

  async submit(user: string, id: string, revision: number): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      const r = await tx.execute({
        sql: `${SELECT_PRIVATE} WHERE d.id=? AND d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package') AND v.revision=?`,
        args: [id, user, revision],
      });
      if (!r.rows[0]) throw new LibraryError("notFound");
      const row = r.rows[0] as Row;
      if (!validIdentity(str(row.kind), str(row.sha256), JSON.parse(str(row.document)))) {
        throw new LibraryError("corruptIdentity");
      }
      if (row.status === "pending") { await tx.commit(); return; }
      if (row.status !== "draft") throw new LibraryError("conflict");
      await tx.execute({ sql: "UPDATE cloud_library_versions SET status='pending' WHERE document_id=? AND revision=?", args: [id, revision] });
      await this.audit(tx, user, id, "library.submitted");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async catalog(page: LibraryPage): Promise<LibraryRecord[]> {
    const w = this.pageWhere(page);
    const r = await this.client.execute({
      sql: `${SELECT_PUBLIC} AND v.revision=d.published_revision WHERE v.status='published'${w.sql} ORDER BY d.id LIMIT ${PAGE + 1}`,
      args: [...w.args],
    });
    return (r.rows as Row[]).map((row) => recordOf(row, false));
  }

  async published(id: string): Promise<LibraryRecord> {
    const r = await this.client.execute({
      sql: `${SELECT_PUBLIC} AND v.revision=d.published_revision WHERE d.id=? AND v.status='published'`,
      args: [id],
    });
    if (!r.rows[0]) throw new LibraryError("notFound");
    return recordOf(r.rows[0] as Row, false);
  }

  async publishedVersion(id: string, revision: number): Promise<LibraryRecord> {
    const r = await this.client.execute({
      sql: `${SELECT_PUBLIC} WHERE d.id=? AND v.revision=? AND v.status='published'`,
      args: [id, revision],
    });
    if (!r.rows[0]) throw new LibraryError("notFound");
    return recordOf(r.rows[0] as Row, false);
  }

  async fork(user: string, sourceId: string, revision: number | null): Promise<{ id: string; forkOfRevision: number }> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireUser(tx, user);
      const r = await tx.execute({
        sql: `${SELECT_PUBLIC} AND v.revision=COALESCE(?,d.published_revision) WHERE d.id=? AND d.kind IN ('template','profile','overlay','package') AND v.status='published'`,
        args: [revision, sourceId],
      });
      if (!r.rows[0]) throw new LibraryError("notFound");
      const src = recordOf(r.rows[0] as Row, false);
      if (!validIdentity(src.kind, src.sha256, src.document)) throw new LibraryError("corruptIdentity");
      const count = await tx.execute({
        sql: "SELECT count(*) AS n FROM cloud_library_documents WHERE owner_user_id=? AND kind IN ('template','profile','overlay','package')",
        args: [user],
      });
      if (num(count.rows[0]?.n) >= MAX_DOCUMENTS) throw new LibraryError("insufficientStorage");
      await this.quota(tx, user, new TextEncoder().encode(canonical(src.document)).length);
      const id = randomUUID();
      const ins = await tx.execute({
        sql: "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,fork_of_document,fork_of_revision,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_user_id,kind,slug) DO NOTHING",
        args: [id, user, src.kind, src.slug, sourceId, src.revision, new Date().toISOString()],
      });
      if (ins.rowsAffected === 0) throw new LibraryError("conflict");
      await this.insertVersion(tx, id, 1, src.kind, src.document);
      await this.audit(tx, user, id, "library.forked");
      await tx.commit();
      return { id, forkOfRevision: src.revision };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async queue(reviewer: string, page: LibraryPage): Promise<LibraryRecord[]> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, reviewer);
      const w = this.pageWhere(page);
      const r = await tx.execute({
        sql: `${SELECT_PUBLIC} WHERE v.status='pending' AND d.owner_user_id<>?${w.sql} ORDER BY d.id, v.revision LIMIT ${PAGE + 1}`,
        args: [reviewer, ...w.args],
      });
      // DISTINCT ON (d.id) keeping the earliest pending revision per document.
      const seen = new Set<string>();
      const out: LibraryRecord[] = [];
      for (const row of r.rows as Row[]) {
        const rec = recordOf(row, false);
        if (!seen.has(rec.id)) { seen.add(rec.id); out.push(rec); }
      }
      await tx.commit();
      return out;
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async decide(reviewer: string, id: string, revision: number, approve: boolean, reason: string): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      await this.requireReviewer(tx, reviewer);
      const r = await tx.execute({
        sql: "SELECT d.owner_user_id,d.published_revision,v.status,v.document,v.sha256,d.kind FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.id=? AND v.revision=?",
        args: [id, revision],
      });
      if (!r.rows[0]) throw new LibraryError("notFound");
      const row = r.rows[0] as Row;
      if (row.owner_user_id === reviewer) throw new LibraryError("forbidden");
      if (row.status !== "pending") throw new LibraryError("conflict");
      if (!validIdentity(str(row.kind), str(row.sha256), JSON.parse(str(row.document)))) {
        throw new LibraryError("corruptIdentity");
      }
      await tx.execute({
        sql: "UPDATE cloud_library_versions SET status=?,reviewed_by=?,reason=? WHERE document_id=? AND revision=?",
        args: [approve ? "published" : "rejected", reviewer, reason, id, revision],
      });
      if (approve && (row.published_revision === null || revision > num(row.published_revision))) {
        await tx.execute({ sql: "UPDATE cloud_library_documents SET published_revision=? WHERE id=?", args: [revision, id] });
      }
      await this.audit(tx, reviewer, id, approve ? "library.approved" : "library.rejected");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async withdraw(user: string, id: string, revision: number, reason: string, moderator: boolean): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      if (moderator) await this.requireReviewer(tx, user);
      const r = await tx.execute({
        sql: "SELECT d.owner_user_id,v.status FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.id=? AND d.kind IN ('template','profile','overlay','package') AND v.revision=?",
        args: [id, revision],
      });
      if (!r.rows[0]) throw new LibraryError("notFound");
      const row = r.rows[0] as Row;
      if (!moderator && row.owner_user_id !== user) throw new LibraryError("notFound");
      if (row.status !== "withdrawn") {
        await tx.execute({ sql: "UPDATE cloud_library_versions SET status='withdrawn',reason=? WHERE document_id=? AND revision=?", args: [reason, id, revision] });
        await tx.execute({ sql: "UPDATE cloud_library_documents SET published_revision=NULL WHERE id=? AND published_revision=?", args: [id, revision] });
        await this.audit(tx, user, id, "library.withdrawn");
      }
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LibraryError ? e : new LibraryError("database");
    }
  }

  async exportAll(user: string): Promise<LibraryRecord[]> {
    const r = await this.client.execute({
      sql: `${SELECT_PRIVATE} WHERE d.owner_user_id=? AND d.kind IN ('template','profile','overlay','package') ORDER BY d.id,v.revision LIMIT 10001`,
      args: [user],
    });
    if (r.rows.length > 10000) throw new LibraryError("payloadTooLarge");
    return (r.rows as Row[]).map((row) => recordOf(row, true));
  }
}
