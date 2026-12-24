import type { Pool, PoolClient } from "pg";
import { transaction } from "./postgres";
import {
  allowed,
  validate,
  project,
  profiles,
  keyOk,
  complete,
} from "./legacy";
import { reject } from "./wire";
import { HttpError } from "./workspace";
const fields = "collection,key,revision,deleted,value::text AS value";
export class PgLegacy {
  constructor(
    readonly db: Pool,
    readonly user: string,
  ) {}
  async head(tx: PoolClient | Pool = this.db, lock = false) {
    const { rows } = await tx.query(
      "SELECT cursor FROM cloud_sync_cursors WHERE user_id=$1" +
        (lock ? " FOR UPDATE" : ""),
      [this.user],
    );
    const value = Number(rows[0]?.cursor ?? 0);
    if (!Number.isSafeInteger(value)) throw new HttpError(503);
    return value;
  }
  private async read<T>(fn: (tx: PoolClient, head: number) => Promise<T>) {
    return transaction(this.db, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      return fn(tx, await this.head(tx));
    });
  }
  async snapshot() {
    return this.read(async (tx, cursor) => {
      const { rows } = await tx.query(
        "SELECT " +
          fields +
          " FROM cloud_sync_records WHERE user_id=$1 ORDER BY collection,key LIMIT 1001",
        [this.user],
      );
      if (rows.length > 1000) throw new HttpError(503);
      return {
        schemaVersion: 1,
        cursor,
        records: rows.map((r) =>
          project({ ...r, revision: Number(r.revision) }, cursor),
        ),
      };
    });
  }
  async list(c: string, after?: string) {
    if (!allowed(c) || (after !== undefined && !keyOk(c, after))) reject();
    return this.read(async (tx, head) => {
      const { rows } = await tx.query(
        "SELECT " +
          fields +
          ' FROM cloud_sync_records WHERE user_id=$1 AND collection=$2 AND key COLLATE "C">$3 ORDER BY key COLLATE "C" LIMIT 101',
        [this.user, c, after ?? ""],
      );
      return {
        records: rows
          .map((r) => project({ ...r, revision: Number(r.revision) }, head))
          .slice(0, 100),
        nextAfter: rows.length > 100 ? rows[99].key : null,
      };
    });
  }
  async changes(after: number) {
    return this.read(async (tx, head) => {
      if (!Number.isSafeInteger(after) || after < 0 || after > head) reject();
      if (after < head - 10000) reject("expired");
      const { rows } = await tx.query(
        "SELECT collection,key,cursor revision,deleted,value::text AS value FROM cloud_sync_changes WHERE user_id=$1 AND cursor>$2 ORDER BY cursor LIMIT 101",
        [this.user, after],
      );
      if (
        after < head &&
        Number(rows[0]?.revision) !== after + 1 &&
        !(
          await tx.query(
            "SELECT 1 FROM cloud_sync_changes WHERE user_id=$1 AND cursor<=$2 LIMIT 1",
            [this.user, after],
          )
        ).rowCount
      )
        reject("expired");
      const changes = rows
        .map((r) => project({ ...r, revision: Number(r.revision) }, head))
        .slice(0, 100);
      if (
        !complete(
          BigInt(after),
          BigInt(head),
          changes.map((r) => BigInt(r.revision)),
          rows.length > 100,
        )
      )
        throw Error("Incomplete legacy feed");
      return {
        changes,
        cursor: after + changes.length,
        has_more: rows.length > 100,
      };
    });
  }
  async mutate(c: string, k: string, v: unknown, expected: bigint | null) {
    if (!keyOk(c, k) || (v === null ? expected === null : !validate(c, k, v)))
      reject();
    return transaction(this.db, async (tx) => {
      const user = this.user;
      await tx.query(
        "INSERT INTO cloud_sync_cursors(user_id) VALUES($1) ON CONFLICT DO NOTHING",
        [user],
      );
      const head = await this.head(tx, true),
        revision = head + 1;
      if (!Number.isSafeInteger(revision)) throw new HttpError(503);
      const { rows } = await tx.query(
        "SELECT " +
          fields +
          " FROM cloud_sync_records WHERE user_id=$1 AND collection=$2 AND key=$3",
        [user, c, k],
      );
      const prior = rows.length
        ? project({ ...rows[0], revision: Number(rows[0].revision) }, head)
        : null;
      if (
        expected !== (prior ? BigInt(prior.revision) : null) ||
        (c === profiles &&
          (prior?.value as any)?.schemaVersion === 2 &&
          (v as any)?.schemaVersion === 1)
      )
        reject("conflict");
      if (
        !prior &&
        (
          await tx.query(
            "SELECT 1 FROM cloud_sync_records WHERE user_id=$1 LIMIT 1 OFFSET 999",
            [user],
          )
        ).rowCount
      )
        reject("quotaExceeded");
      const data = v === null ? null : JSON.stringify(v),
        deleted = v === null;
      await tx.query(
        "UPDATE cloud_sync_cursors SET cursor=$2 WHERE user_id=$1",
        [user, revision],
      );
      await tx.query(
        "INSERT INTO cloud_sync_records VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
        [user, c, k, revision, data, deleted],
      );
      await tx.query(
        "INSERT INTO cloud_sync_changes VALUES($1,$2,$3,$4,$5,$6)",
        [user, revision, c, k, data, deleted],
      );
      await tx.query(
        "DELETE FROM cloud_sync_changes WHERE user_id=$1 AND cursor<=$2",
        [user, revision - 10000],
      );
      return {
        created: !prior,
        record: { collection: c, key: k, revision, deleted, value: v },
      };
    });
  }
}
