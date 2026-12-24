import type { Pool, PoolClient } from "pg";
import { pgPlan, transaction } from "./postgres";
import { HttpError } from "./workspace";
import { valid, collection, keyOk, canonical } from "./portable";
import { reject, fits } from "./wire";
type Row = {
  collection: string;
  key: string;
  revision: string;
  value: unknown;
  deleted: boolean;
};
function number(s: string) {
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(503);
  return n;
}
function check(r: Row, head: number) {
  const revision = number(r.revision);
  if (
    !revision ||
    revision > head ||
    !keyOk(r.collection, r.key) ||
    (r.deleted ? r.value !== null : !valid(r.collection, r.key, r.value))
  )
    throw Error("Invalid workspace data");
  return {
    collection: r.collection,
    key: r.key,
    revision,
    deleted: r.deleted,
    value: r.value,
  };
}
export class PgWorkspace {
  constructor(
    readonly db: Pool,
    readonly user: string,
  ) {}
  async state(c: PoolClient | Pool = this.db, lock = false) {
    const { rows } = await c.query(
      "SELECT cursor,write_epoch,write_epoch_required FROM cloud_workspace_cursors WHERE user_id=$1" +
        (lock ? " FOR UPDATE" : ""),
      [this.user],
    );
    const r = rows[0];
    return {
      cursor: number(r?.cursor ?? "0"),
      writeEpoch: String(r?.write_epoch ?? 0),
      epochRequired: r?.write_epoch_required ?? false,
    };
  }
  async advance(required: boolean) {
    const { rows } = await this.db.query(
      `INSERT INTO cloud_workspace_cursors(user_id,write_epoch,write_epoch_required) VALUES($1,1,$2)
 ON CONFLICT(user_id) DO UPDATE SET write_epoch=cloud_workspace_cursors.write_epoch+1,write_epoch_required=cloud_workspace_cursors.write_epoch_required OR $2 WHERE cloud_workspace_cursors.write_epoch<9223372036854775807 RETURNING write_epoch`,
      [this.user, required],
    );
    if (!rows.length) throw new HttpError(503);
    return String(rows[0].write_epoch);
  }
  async get(c: string, k: string) {
    if (!keyOk(c, k)) reject();
    const r = (
      await this.db.query(
        "SELECT r.*,w.cursor FROM cloud_workspace_records r JOIN cloud_workspace_cursors w USING(user_id) WHERE user_id=$1 AND collection=$2 AND key=$3",
        [this.user, c, k],
      )
    ).rows[0];
    if (r) return check(r, number(r.cursor));
  }
  async mutate(
    c: string,
    k: string,
    v: unknown,
    expected: bigint | null,
    fence: bigint | null,
  ) {
    if (!keyOk(c, k) || (v === null ? expected === null : !valid(c, k, v)))
      reject();
    const value = v === null ? null : canonical(v);
    return transaction(this.db, async (tx) => {
      const key = [this.user, c, k];
      await tx.query(
        "INSERT INTO cloud_workspace_cursors(user_id) VALUES($1) ON CONFLICT DO NOTHING",
        [this.user],
      );
      const state = await this.state(tx, true);
      if (state.epochRequired && fence === null) throw new HttpError(428);
      if (fence !== null && String(fence) !== state.writeEpoch)
        throw new HttpError(412);
      const old = (
        await tx.query(
          "SELECT *,coalesce(octet_length(value::text),0) bytes FROM cloud_workspace_records WHERE user_id=$1 AND collection=$2 AND key=$3",
          key,
        )
      ).rows[0];
      if (old) check(old, state.cursor);
      if (expected !== (old ? BigInt(old.revision) : null)) reject("conflict");
      if (old && (old.deleted ? null : canonical(old.value)) === value)
        return { created: false, record: check(old, state.cursor) };
      const { limits: q, usage: u } = await pgPlan(tx, this.user);
      const bytes = (
        await tx.query("SELECT coalesce(octet_length($1::jsonb::text),0) n", [
          value,
        ])
      ).rows[0].n;
      if (
        (!old && u.records >= q.maxRecords) ||
        !fits(u.recordBytes - (old?.bytes ?? 0), bytes, q.maxBytes)
      )
        reject("quotaExceeded");
      const rev = state.cursor + 1;
      if (!Number.isSafeInteger(rev)) throw new HttpError(503);
      await tx.query(
        "UPDATE cloud_workspace_cursors SET cursor=$2 WHERE user_id=$1",
        [this.user, rev],
      );
      const values = [...key, rev, value, value === null];
      const row = (
        await tx.query(
          `INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=$4,value=$5,deleted=$6 RETURNING *`,
          values,
        )
      ).rows[0];
      await tx.query(
        "INSERT INTO cloud_workspace_changes(user_id,collection,key,cursor,value,deleted) VALUES($1,$2,$3,$4,$5,$6)",
        values,
      );
      await tx.query(
        `DELETE FROM cloud_workspace_changes WHERE user_id=$1 AND cursor IN
 (SELECT cursor FROM (SELECT cursor,row_number() OVER (ORDER BY cursor DESC) n,sum(coalesce(octet_length(value::text),0)+256) OVER (ORDER BY cursor DESC) bytes FROM cloud_workspace_changes WHERE user_id=$1) retained WHERE n>$2 OR bytes>$3)`,
        [this.user, q.maxChanges, q.maxChangeBytes],
      );
      return { created: !old, record: check(row, rev) };
    });
  }
  async list(c: string, after?: string) {
    if (!collection(c) || (after !== undefined && !keyOk(c, after))) reject();
    const { rows } = await this.db.query(
      `SELECT r.*,w.cursor FROM cloud_workspace_records r JOIN cloud_workspace_cursors w USING(user_id) WHERE user_id=$1 AND collection=$2 AND key COLLATE "C">$3 ORDER BY key COLLATE "C" LIMIT 51`,
      [this.user, c, after ?? ""],
    );
    return {
      records: rows.map((r) => check(r, number(r.cursor))).slice(0, 50),
      nextAfter: rows.length > 50 ? rows[49].key : null,
    };
  }
  async snapshot() {
    return transaction(this.db, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const { cursor } = await this.state(tx);
      const { limits } = await pgPlan(tx, this.user);
      const { rows } = await tx.query(
        'SELECT * FROM cloud_workspace_records WHERE user_id=$1 ORDER BY collection COLLATE "C",key COLLATE "C" LIMIT $2',
        [this.user, limits.maxRecords + 1],
      );
      if (rows.length > limits.maxRecords) throw Error("Oversized workspace");
      return {
        schemaVersion: 2,
        cursor,
        records: rows.map((r) => check(r, cursor)),
      };
    });
  }
  async changes(after: number) {
    return transaction(this.db, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const { cursor } = await this.state(tx);
      if (after < 0 || after > cursor) reject();
      const { rows } = await tx.query(
        "SELECT *,cursor revision FROM cloud_workspace_changes WHERE user_id=$1 AND cursor>$2 ORDER BY cursor LIMIT 51",
        [this.user, after],
      );
      if (
        after < cursor &&
        Number(rows[0]?.revision) !== after + 1 &&
        !(
          await tx.query(
            "SELECT 1 FROM cloud_workspace_changes WHERE user_id=$1 AND cursor<=$2 LIMIT 1",
            [this.user, after],
          )
        ).rowCount
      )
        reject("expired");
      if (
        rows.length !== Math.min(51, cursor - after) ||
        rows.some((r, i) => number(r.revision) !== after + i + 1)
      )
        throw Error("Incomplete feed");
      const changes = rows.map((r) => check(r, cursor)).slice(0, 50);
      return {
        changes,
        cursor: after + changes.length,
        has_more: rows.length > 50,
      };
    });
  }
}
