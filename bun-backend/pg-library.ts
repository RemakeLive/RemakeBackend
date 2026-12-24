import type { Pool, PoolClient } from "pg";
import { transaction } from "./postgres";
import { checked, project, guid, kinds, type Row, type Kind } from "./library";
import { reject, query, digest } from "./wire";
import { HttpError } from "./workspace";
const select = `SELECT d.id,d.owner_user_id owner,d.kind,d.slug,d.fork_of_document source,d.fork_of_revision::float8 "sourceRev",v.revision::float8 revision,v.title,v.document::text document,v.status,v.sha256 FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.kind IN ('template','profile') AND `;
type Reader = Pool | PoolClient;
export async function draftExport(db: Reader, actor: string) {
  const { rows } = await db.query<Row>(
    select + "d.owner_user_id=$1 ORDER BY d.id,v.revision LIMIT 10001",
    [actor],
  );
  if (rows.length > 10000) throw new HttpError(413);
  return rows.map((r) => {
    if (r.status !== "draft" || r.source) reject("unsupported");
    return project(r, true);
  });
}
export async function totals(db: Reader, actor: string) {
  return (
    await db.query(
      `SELECT count(distinct d.id)::int n,coalesce(sum(octet_length(v.document::text)),0)::float8 size FROM cloud_library_documents d LEFT JOIN cloud_library_versions v ON v.document_id=d.id WHERE d.owner_user_id=$1 AND d.kind IN ('template','profile')`,
      [actor],
    )
  ).rows[0];
}
export class PgLibrary {
  constructor(
    readonly db: Pool,
    readonly actor: string,
  ) {}
  private write<T>(fn: (tx: PoolClient) => Promise<T>) {
    return transaction(this.db, async (tx) => {
      if (
        !(
          await tx.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [
            this.actor,
          ])
        ).rowCount
      )
        reject("unauthorized");
      return fn(tx);
    });
  }
  private async audit(tx: PoolClient, id: string, action: string) {
    await tx.query(
      "INSERT INTO cloud_audit_events(id,actor_user_id,subject_id,action) VALUES($1,$2,$3,$4)",
      [crypto.randomUUID(), this.actor, id, "library." + action],
    );
  }
  private async reviewer(tx: PoolClient) {
    if (
      !(
        await tx.query(
          "SELECT 1 FROM cloud_account_roles WHERE user_id=$1 AND role IN ('moderator','admin') FOR SHARE",
          [this.actor],
        )
      ).rowCount
    )
      reject("forbidden");
  }
  private async row(
    db: Reader,
    id: string,
    revision?: number,
    scope: "owner" | "public" | "review" = "owner",
    lock = false,
  ) {
    const args: (string | number | null)[] = [guid(id), revision ?? null];
    let filter = "";
    if (scope === "owner") {
      filter = " AND d.owner_user_id=$3";
      args.push(this.actor);
    }
    if (scope === "public") filter = " AND v.status='published'";
    const head = scope === "public" ? "d.published_revision" : "d.revision";
    return (
      (
        await db.query<Row>(
          select +
            "d.id=$1 AND v.revision=coalesce($2::bigint," +
            head +
            ")" +
            filter +
            (lock ? " FOR UPDATE OF d,v" : ""),
          args,
        )
      ).rows[0] ?? reject("notFound")
    );
  }
  async get(id: string, revision?: number, published = false) {
    return project(
      await this.row(this.db, id, revision, published ? "public" : "owner"),
      !published,
    );
  }
  async list(mode: "owner" | "public" | "queue", search = "") {
    const { after, kind, q } = query(search, ["after", "kind", "q"]);
    if (kind !== undefined) kinds.parse(kind);
    if (q && Buffer.byteLength(q) > 100) reject();
    return transaction(this.db, async (tx) => {
      if (mode === "queue") await this.reviewer(tx);
      const filter =
        mode === "public"
          ? "v.status='published' AND v.revision=d.published_revision"
          : mode === "owner"
            ? "d.owner_user_id=$4 AND v.revision=d.revision"
            : `d.owner_user_id<>$4 AND v.status='pending' AND v.revision=(SELECT min(r.revision) FROM cloud_library_versions r WHERE r.document_id=d.id AND r.status='pending' AND strpos(lower(r.title),lower($3))>0)`;
      const { rows } = await tx.query<Row>(
        select +
          `($1::uuid IS NULL OR d.id>$1) AND ($2::text IS NULL OR d.kind=$2) AND strpos(lower(v.title),lower($3))>0 AND ${filter} ORDER BY d.id LIMIT 51`,
        [
          after === undefined ? null : guid(after),
          kind ?? null,
          q ?? "",
          ...(mode === "public" ? [] : [this.actor]),
        ],
      );
      return {
        items: rows
          .slice(0, 50)
          .map((r) => project(r, mode === "owner", mode === "queue")),
        nextCursor: rows.length > 50 ? rows[49].id : null,
      };
    });
  }
  async versions(id: string, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) reject();
    await this.row(this.db, id);
    const { rows } = await this.db.query<Row>(
      select +
        "d.owner_user_id=$1 AND d.id=$2 AND v.revision>$3 ORDER BY v.revision LIMIT 51",
      [this.actor, guid(id), after],
    );
    return {
      items: rows.slice(0, 50).map((r) => project(r, true, false)),
      nextCursor: rows.length > 50 ? rows[49].revision : null,
    };
  }
  private async save(
    tx: PoolClient,
    kind: Kind,
    doc: unknown,
    old?: Row,
    source?: Row,
  ) {
    const { slug, title, data } = checked(kind, doc);
    if (old && old.slug !== slug) reject();
    const id = old?.id ?? crypto.randomUUID(),
      revision = (old?.revision ?? 0) + 1;
    const usage = await totals(tx, this.actor);
    const { stored, size } = (
      await tx.query(
        "SELECT $1::jsonb AS stored,octet_length($1::jsonb::text) AS size",
        [data],
      )
    ).rows[0];
    const canonical = checked(kind, stored).data;
    if (canonical !== data) reject();
    if (
      revision > 100 ||
      (!old && usage.n >= 100) ||
      usage.size + size > 8388608
    )
      reject("quotaExceeded");
    if (old)
      await tx.query(
        "UPDATE cloud_library_documents SET revision=$1 WHERE id=$2",
        [revision, id],
      );
    else if (
      !(
        await tx.query(
          "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,fork_of_document,fork_of_revision) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
          [
            id,
            this.actor,
            kind,
            slug,
            source?.id ?? null,
            source?.revision ?? null,
          ],
        )
      ).rowCount
    )
      reject("conflict");
    await tx.query(
      "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256) VALUES($1,$2,$3,$4,$5)",
      [id, revision, title, data, digest(canonical)],
    );
    await this.audit(tx, id, old ? "updated" : source ? "forked" : "created");
    return {
      id,
      revision,
      status: "draft",
      ...(source
        ? { forkOf: { documentId: source.id, revision: source.revision } }
        : {}),
    };
  }
  create(kind: Kind, doc: unknown) {
    return this.write((tx) => this.save(tx, kind, doc));
  }
  fork(id: string, revision?: number) {
    return this.write(async (tx) => {
      const row = await this.row(tx, id, revision, "public", true);
      return this.save(
        tx,
        row.kind,
        project(row, false).document,
        undefined,
        row,
      );
    });
  }
  update(id: string, expected: bigint, doc: unknown) {
    return this.write(async (tx) => {
      const old = await this.row(tx, id, undefined, "owner", true);
      if (BigInt(old.revision) !== expected) reject("conflict");
      return this.save(tx, old.kind, doc, old);
    });
  }
  delete(id: string, expected: bigint) {
    return this.write(async (tx) => {
      const old = await this.row(tx, id, undefined, "owner", true);
      if (BigInt(old.revision) !== expected) reject("conflict");
      await tx.query(
        "DELETE FROM cloud_library_documents WHERE id=$1 AND owner_user_id=$2",
        [old.id, this.actor],
      );
      await this.audit(tx, old.id, "deleted");
    });
  }
  transition(
    id: string,
    revision: number,
    action: "submit" | "approve" | "reject" | "withdraw" | "moderate",
    reason = "",
  ) {
    return this.write(async (tx) => {
      const review = !["submit", "withdraw"].includes(action);
      if (review) await this.reviewer(tx);
      const row = await this.row(
        tx,
        id,
        revision,
        review ? "review" : "owner",
        true,
      );
      const args = [row.id, revision];
      if (action === "submit") {
        project(row, true);
        if (row.status === "pending") return true;
        if (row.status !== "draft") reject("conflict");
        await tx.query(
          "UPDATE cloud_library_versions SET status='pending' WHERE document_id=$1 AND revision=$2",
          args,
        );
        await this.audit(tx, row.id, "submitted");
      } else if (action === "withdraw" || action === "moderate") {
        if (row.status === "withdrawn") return true;
        await tx.query(
          "UPDATE cloud_library_versions SET status='withdrawn',reason=$3 WHERE document_id=$1 AND revision=$2",
          [...args, reason],
        );
        await tx.query(
          "UPDATE cloud_library_documents SET published_revision=NULL WHERE id=$1 AND published_revision=$2",
          args,
        );
        await this.audit(tx, row.id, "withdrawn");
      } else {
        if (row.owner === this.actor) reject("forbidden");
        if (row.status !== "pending") reject("conflict");
        project(row, false);
        await tx.query(
          "UPDATE cloud_library_versions SET status=$3,reviewed_by=$4,reason=$5 WHERE document_id=$1 AND revision=$2",
          [
            ...args,
            action === "approve" ? "published" : "rejected",
            this.actor,
            reason,
          ],
        );
        if (action === "approve")
          await tx.query(
            "UPDATE cloud_library_documents SET published_revision=$2 WHERE id=$1 AND coalesce(published_revision,0)<$2",
            args,
          );
        await this.audit(
          tx,
          row.id,
          action === "approve" ? "approved" : "rejected",
        );
      }
      return false;
    });
  }
}
