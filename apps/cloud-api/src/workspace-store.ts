import type { Client } from "@libsql/client";
import { canonical, validate, valuesEquivalent } from "./portable";

// Same defaults as the free plan in crates/cloud-api/src/plans.rs.
export const QUOTA = {
  maxRecords: 1000,
  maxBytes: 8 * 1024 * 1024,
  maxChanges: 10000,
  maxChangeBytes: 16 * 1024 * 1024,
} as const;
const PAGE = 50;
const I64_MAX = 9223372036854775807n;

export type StoreErrorKind =
  | "badRequest" | "conflict" | "preconditionRequired" | "preconditionFailed"
  | "insufficientStorage" | "gone" | "invalidData" | "unavailable";

export class StoreError extends Error {
  constructor(public kind: StoreErrorKind) { super(kind); }
}

export interface Record {
  collection: string;
  key: string;
  revision: number;
  deleted: boolean;
  value: unknown;
}

type RowObj = { [key: string]: unknown };
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
const recordOf = (r: RowObj): Record => ({
  collection: String(r.collection),
  key: String(r.key),
  revision: num(r.revision),
  deleted: num(r.deleted) === 1,
  value: r.value === null || r.value === undefined ? null : JSON.parse(String(r.value)),
});
const validRecord = (r: Record, cursor: number): boolean =>
  r.revision > 0 && r.revision <= cursor && r.deleted === (r.value === null);

const jsonBytes = (v: unknown): number =>
  v === null || v === undefined ? 0 : new TextEncoder().encode(canonical(v)).length;

export class WorkspaceStore {
  constructor(private client: Client) {}

  async writeEpoch(user: string): Promise<{ epoch: number; required: boolean }> {
    const r = await this.client.execute({
      sql: "SELECT COALESCE((SELECT write_epoch FROM cloud_workspace_cursors WHERE user_id=?),0) AS w, COALESCE((SELECT write_epoch_required FROM cloud_workspace_cursors WHERE user_id=?),0) AS req",
      args: [user, user],
    });
    return { epoch: num(r.rows[0]?.w), required: num(r.rows[0]?.req) === 1 };
  }

  async advanceEpoch(user: string, requireEpoch: boolean): Promise<number> {
    const tx = await this.client.transaction("write");
    try {
      await tx.execute({ sql: "INSERT INTO cloud_workspace_cursors(user_id) VALUES(?) ON CONFLICT DO NOTHING", args: [user] });
      const sql = requireEpoch
        ? "UPDATE cloud_workspace_cursors SET write_epoch=write_epoch+1,write_epoch_required=1 WHERE user_id=? AND write_epoch<9223372036854775807 RETURNING write_epoch"
        : "UPDATE cloud_workspace_cursors SET write_epoch=write_epoch+1 WHERE user_id=? AND write_epoch<9223372036854775807 RETURNING write_epoch";
      const r = await tx.execute({ sql, args: [user] });
      if (!r.rows[0]) throw new StoreError("unavailable");
      const next = num(r.rows[0].write_epoch);
      await tx.commit();
      return next;
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof StoreError ? e : new StoreError("unavailable");
    }
  }

  async head(user: string): Promise<number> {
    const r = await this.client.execute({
      sql: "SELECT COALESCE((SELECT cursor FROM cloud_workspace_cursors WHERE user_id=?),0) AS c",
      args: [user],
    });
    return num(r.rows[0]?.c);
  }

  async get(user: string, collection: string, key: string): Promise<Record | null> {
    const r = await this.client.execute({
      sql: "SELECT collection,key,revision,value,deleted FROM cloud_workspace_records WHERE user_id=? AND collection=? AND key=?",
      args: [user, collection, key],
    });
    return r.rows[0] ? recordOf(r.rows[0] as RowObj) : null;
  }

  async list(user: string, collection: string, after: string | null): Promise<{ records: Record[]; nextAfter: string | null }> {
    const r = await this.client.execute({
      sql: "SELECT r.collection,r.key,r.revision,r.deleted,r.value,COALESCE(c.cursor,0) AS observed FROM cloud_workspace_records r LEFT JOIN cloud_workspace_cursors c ON c.user_id=r.user_id WHERE r.user_id=? AND r.collection=? AND r.key>? ORDER BY r.key LIMIT ?",
      args: [user, collection, after ?? "", PAGE + 1],
    });
    const cursor = r.rows[0] ? num((r.rows[0] as RowObj).observed) : 0;
    const records = (r.rows as RowObj[]).map(recordOf);
    for (const rec of records) if (!validRecord(rec, cursor)) throw new StoreError("invalidData");
    const more = records.length > PAGE;
    records.length = Math.min(records.length, PAGE);
    return { records, nextAfter: more ? (records[records.length - 1]?.key ?? null) : null };
  }

  async changes(user: string, after: number): Promise<{ changes: Record[]; cursor: number; hasMore: boolean }> {
    const current = await this.head(user);
    const r = await this.client.execute({
      sql: "SELECT collection,key,cursor AS revision,value,deleted FROM cloud_workspace_changes WHERE user_id=? AND cursor>? ORDER BY cursor LIMIT ?",
      args: [user, after, PAGE + 1],
    });
    const rows = (r.rows as RowObj[]).map((row) => recordOf({ ...row, revision: (row as RowObj).cursor }));
    const hasMore = rows.length > PAGE;
    rows.length = Math.min(rows.length, PAGE);
    // complete_feed_page: revisions must be contiguous from `after`.
    let last = after;
    let complete = after >= 0 && after <= current;
    if (complete) {
      for (const rec of rows) {
        if (last + 1 !== rec.revision || rec.revision > current) { complete = false; break; }
        last = rec.revision;
      }
    }
    if (complete && !(hasMore ? last > after : last === current)) complete = false;
    if (!complete) throw new StoreError("gone");
    return { changes: rows, cursor: last, hasMore };
  }

  async snapshot(user: string): Promise<{ cursor: number; records: Record[] }> {
    const cursor = await this.head(user);
    const r = await this.client.execute({
      sql: "SELECT collection,key,revision,value,deleted FROM cloud_workspace_records WHERE user_id=? ORDER BY collection,key LIMIT ?",
      args: [user, QUOTA.maxRecords],
    });
    const records = (r.rows as RowObj[]).map(recordOf);
    for (const rec of records) if (!validRecord(rec, cursor)) throw new StoreError("invalidData");
    return { cursor, records };
  }

  async ensureUserCursor(tx: { execute: Client["execute"] }, user: string): Promise<void> {
    await tx.execute({ sql: "INSERT INTO cloud_workspace_cursors(user_id) VALUES(?) ON CONFLICT DO NOTHING", args: [user] });
  }

  /**
   * Port of SqliteWorkspaceRepository::mutate. `value === null` means delete.
   * Epoch fencing is checked before the revision precondition, exactly like
   * the Rust store: required-but-missing is 428, mismatched epoch is 412,
   * then a stale revision is 409.
   */
  async mutate(
    user: string, collection: string, key: string,
    value: unknown, expected: number | null, epoch: number | null,
  ): Promise<{ created: boolean; record: Record }> {
    const tx = await this.client.transaction("write");
    try {
      const stored = value === null ? null : (JSON.parse(canonical(value)) as unknown);
      if (stored !== null && !validate(collection, key, stored)) throw new StoreError("badRequest");
      await this.ensureUserCursor(tx, user);
      const cur = await tx.execute({
        sql: "SELECT cursor,write_epoch,write_epoch_required FROM cloud_workspace_cursors WHERE user_id=?",
        args: [user],
      });
      const row = cur.rows[0] as RowObj;
      const currentCursor = num(row.cursor);
      const currentEpoch = num(row.write_epoch);
      const epochRequired = num(row.write_epoch_required) === 1;
      if (epochRequired && epoch === null) throw new StoreError("preconditionRequired");
      if (epoch !== null && epoch !== currentEpoch) throw new StoreError("preconditionFailed");

      const prevR = await tx.execute({
        sql: "SELECT collection,key,revision,value,deleted FROM cloud_workspace_records WHERE user_id=? AND collection=? AND key=?",
        args: [user, collection, key],
      });
      const previous = prevR.rows[0] ? recordOf(prevR.rows[0] as RowObj) : null;
      if (previous && !validRecord(previous, currentCursor)) throw new StoreError("invalidData");
      if (expected !== (previous?.revision ?? null)) throw new StoreError("conflict");

      if (previous) {
        const sameValue = previous.value !== null && stored !== null
          ? valuesEquivalent(previous.value, stored)
          : previous.value === null && stored === null;
        if (sameValue && previous.deleted === (stored === null)) {
          await tx.commit();
          return { created: false, record: previous };
        }
      }

      const totals = await tx.execute({
        sql: "SELECT count(*) AS records FROM cloud_workspace_records WHERE user_id=?",
        args: [user],
      });
      const all = await tx.execute({
        sql: "SELECT value FROM cloud_workspace_records WHERE user_id=?",
        args: [user],
      });
      const totalBytes = (all.rows as RowObj[]).reduce(
        (sum, r) => sum + jsonBytes(r.value === null ? null : JSON.parse(String(r.value))), 0);
      const previousBytes = previous ? jsonBytes(previous.value) : 0;
      if ((!previous && num(totals.rows[0]?.records) >= QUOTA.maxRecords) ||
          totalBytes - previousBytes + jsonBytes(stored) > QUOTA.maxBytes) {
        throw new StoreError("insufficientStorage");
      }

      const rev = await tx.execute({
        sql: "UPDATE cloud_workspace_cursors SET cursor=cursor+1 WHERE user_id=? RETURNING cursor",
        args: [user],
      });
      const revision = num(rev.rows[0]?.cursor);
      const valueText = stored === null ? null : canonical(stored);
      await tx.execute({
        sql: "INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
        args: [user, collection, key, revision, valueText, stored === null ? 1 : 0],
      });
      await tx.execute({
        sql: "INSERT INTO cloud_workspace_changes(user_id,cursor,collection,key,value,deleted) VALUES(?,?,?,?,?,?)",
        args: [user, revision, collection, key, valueText, stored === null ? 1 : 0],
      });
      await tx.execute({
        sql: "DELETE FROM cloud_workspace_changes WHERE user_id=? AND cursor IN (SELECT cursor FROM (SELECT cursor, row_number() OVER (ORDER BY cursor DESC) AS n, sum(COALESCE(length(CAST(value AS BLOB)),0)+256) OVER (ORDER BY cursor DESC) AS bytes FROM cloud_workspace_changes WHERE user_id=?) retained WHERE n>? OR bytes>?)",
        args: [user, user, QUOTA.maxChanges, QUOTA.maxChangeBytes],
      });
      await tx.commit();
      return {
        created: previous === null,
        record: { collection, key, revision, deleted: stored === null, value: stored },
      };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof StoreError ? e : new StoreError("unavailable");
    }
  }
}

export { I64_MAX };
