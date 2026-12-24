// Internal repositories only. No public operator or webhook surface.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { valid, canonical } from "./portable";
import { digest } from "./wire";
const cursor = z.strictObject({
  documentId: z.guid(),
  revision: z.int().positive(),
});
type Cursor = z.infer<typeof cursor>;
const select =
  "SELECT d.id documentId,d.kind,d.slug,v.revision,v.status,v.document,v.sha256 stored FROM cloud_library_documents d JOIN cloud_library_versions v ON v.document_id=d.id WHERE ";
type Row = Cursor & {
  kind: string;
  slug: string;
  document: string;
  stored: string;
  status: string;
};
function inspectRow(row: Row) {
  const document = JSON.parse(row.document);
  const collection =
    row.kind === "template"
      ? "rule-templates"
      : row.kind === "profile"
        ? "profiles"
        : null;
  return {
    documentId: row.documentId,
    revision: row.revision,
    status: row.status,
    stored: row.stored,
    normalized: digest(canonical(document)),
    portable: !!collection && valid(collection, row.slug, document),
  };
}
export function audit(db: Database, limit: number, after?: Cursor) {
  z.int().min(1).max(100).parse(limit);
  cursor.optional().parse(after);
  const rows = db
    .query<Row, [string, number, number]>(
      select + "(d.id,v.revision)>(?,?) ORDER BY d.id,v.revision LIMIT ?",
    )
    .all(after?.documentId ?? "", after?.revision ?? 0, limit + 1);
  const last = rows[limit - 1];
  return {
    items: rows
      .slice(0, limit)
      .map(inspectRow)
      .filter((r) => !r.portable || r.stored !== r.normalized),
    next:
      rows.length > limit
        ? { documentId: last.documentId, revision: last.revision }
        : null,
  };
}
export function repair(
  db: Database,
  position: Cursor,
  old: string,
  normalized: string,
  operator: string,
) {
  const { documentId: id, revision } = cursor.parse(position);
  if (
    ![old, normalized].every((x) => /^[a-f0-9]{64}$/.test(x)) ||
    old === normalized ||
    !operator ||
    operator.trim() !== operator ||
    Buffer.byteLength(operator) > 200 ||
    /\p{Cc}/u.test(operator)
  )
    throw Error("InvalidInput");
  return db
    .transaction(() => {
      const row = db
        .query<Row, [string, number]>(select + "d.id=? AND v.revision=?")
        .get(id, revision);
      if (!row) throw Error("NotFound");
      const checked = inspectRow(row);
      if (row.stored !== old || checked.normalized !== normalized)
        throw Error("Conflict");
      if (
        !checked.portable ||
        canonical(JSON.parse(row.document)) !== row.document
      )
        throw Error("InvalidPortable");
      if (
        db.run(
          "UPDATE cloud_library_versions SET sha256=? WHERE document_id=? AND revision=? AND sha256=?",
          [normalized, id, revision, old],
        ).changes !== 1
      )
        throw Error("Conflict");
      db.run(
        "INSERT INTO cloud_library_digest_repairs(id,document_id,revision,old_sha256,normalized_sha256,operator,repaired_at) VALUES(?,?,?,?,?,?,?)",
        [
          crypto.randomUUID(),
          id,
          revision,
          old,
          normalized,
          operator,
          new Date().toISOString(),
        ],
      );
      return { documentId: id, revision, old, normalized };
    })
    .immediate();
}
export class Integrations {
  constructor(
    private db: Database,
    private owner: string,
  ) {}
  create(id: string, provider: string, label: string, sealed: Uint8Array) {
    z.guid().parse(id);
    if (!sealed.length) throw Error("Missing sealed payload");
    this.db.run(
      "INSERT INTO cloud_integration_connections(id,owner_user_id,provider,label,secret_sealed,status,created_at) VALUES(?,?,?,?,?,'active',?)",
      [id, this.owner, provider, label, sealed, new Date().toISOString()],
    );
  }
  list(limit: number) {
    return this.db
      .query(
        "SELECT id,provider,label,status,created_at FROM cloud_integration_connections WHERE owner_user_id=? ORDER BY created_at DESC,id LIMIT ?",
      )
      .all(this.owner, z.int().positive().parse(limit));
  }
  active(id: string) {
    return (
      this.db
        .query<{ sealed: Uint8Array }, [string, string]>(
          "SELECT secret_sealed sealed FROM cloud_integration_connections WHERE owner_user_id=? AND id=? AND status='active'",
        )
        .get(this.owner, id)?.sealed ?? null
    );
  }
  revoke(id: string) {
    return this.db
      .transaction(() => {
        if (
          this.db.run(
            "UPDATE cloud_integration_connections SET status='revoked',secret_sealed=NULL,revoked_at=? WHERE owner_user_id=? AND id=? AND status='active'",
            [new Date().toISOString(), this.owner, id],
          ).changes
        )
          return "Revoked";
        return this.db
          .query(
            "SELECT 1 FROM cloud_integration_connections WHERE owner_user_id=? AND id=?",
          )
          .get(this.owner, id)
          ? "AlreadyRevoked"
          : "NotFound";
      })
      .immediate();
  }
  record(id: string, delivery: string, payload: unknown, retain: number) {
    z.int().positive().parse(retain);
    return this.db
      .transaction(() => {
        if (!this.active(id)) throw Error("Inactive");
        if (
          !this.db.run(
            "INSERT INTO cloud_integration_events(connection_id,delivery_id,payload,received_at) VALUES(?,?,?,?) ON CONFLICT(connection_id,delivery_id) DO NOTHING",
            [
              id,
              delivery,
              JSON.stringify(z.json().parse(payload)),
              new Date().toISOString(),
            ],
          ).changes
        )
          return "Duplicate";
        this.db.run(
          "DELETE FROM cloud_integration_events WHERE connection_id=? AND rowid IN (SELECT rowid FROM cloud_integration_events WHERE connection_id=? ORDER BY received_at DESC,rowid DESC LIMIT -1 OFFSET ?)",
          [id, id, retain],
        );
        return "Inserted";
      })
      .immediate();
  }
  events(id: string, limit: number) {
    return this.db
      .query<
        { delivery: string; payload: string; receivedAt: string },
        [string, string, number]
      >(
        "SELECT e.delivery_id delivery,e.payload,e.received_at receivedAt FROM cloud_integration_events e JOIN cloud_integration_connections c ON e.connection_id=c.id WHERE c.owner_user_id=? AND c.id=? ORDER BY e.received_at DESC,e.rowid DESC LIMIT ?",
      )
      .all(this.owner, id, z.int().positive().parse(limit))
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }
}
