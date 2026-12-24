import { draftExport, totals } from "./pg-library";
import { canonical } from "./portable";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction, pgPlan } from "./postgres";
import { cursor, position, page, reject, fits } from "./wire";
import type { inspect } from "./media";
import { normalize, options } from "./restore";
import { HttpError } from "./workspace";
const guid = (s: string) => z.guid().parse(s).toLowerCase();
const date =
  'to_char(created_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"\') AS "createdAt"';
const fields = "id,sha256,mime,width,height,size,label," + date;
const meta =
  'id,name,size_bytes::float8 AS "sizeBytes",workspace_records AS "workspaceSync",library_documents AS library,media_documents AS "mediaLibrary",assets,' +
  date;
const project = (row: any) => ({ ...row, label: row.label ?? undefined });
async function lock(tx: PoolClient, user: string) {
  if (
    !(await tx.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [user]))
      .rowCount
  )
    reject("unauthorized");
}
export function uuidKey(expression: "x" | "e->>'assetId'") {
  return `replace(replace(replace(replace(lower(${expression}),'urn:uuid:',''),'{',''),'}',''),'-','')`;
}
export class PgAssets {
  constructor(
    readonly db: Pool,
    readonly user: string,
  ) {}
  async upload(
    bytes: Buffer,
    hash: string,
    image: ReturnType<typeof inspect>,
    name: string | null,
  ) {
    const { user } = this;
    return transaction(this.db, async (tx) => {
      await lock(tx, user);
      const old = await tx.query(
        "SELECT " +
          fields +
          " FROM cloud_assets WHERE owner_user_id=$1 AND sha256=$2",
        [user, hash],
      );
      if (old.rowCount) return { created: false, item: project(old.rows[0]) };
      const { usage, limits } = await pgPlan(tx, user);
      if (
        usage.assets >= limits.maxAssets ||
        !fits(usage.assetBytes, bytes.length, limits.maxAssetsBytes)
      )
        reject("quotaExceeded");
      const { rows } = await tx.query(
        "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,content,label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING " +
          fields,
        [
          crypto.randomUUID(),
          user,
          hash,
          image.mime,
          image.width,
          image.height,
          bytes.length,
          bytes,
          name,
        ],
      );
      return { created: true, item: project(rows[0]) };
    });
  }
  async list(raw: string) {
    const { limit, cursor: after } = page(raw);
    const p =
      after === undefined ? undefined : position(after, "assets", this.user);
    if (p && !("t" in p)) reject();
    const { rows } = await this.db.query(
      "SELECT " +
        fields +
        " FROM cloud_assets WHERE owner_user_id=$1 AND ($2::timestamptz IS NULL OR (created_at,id)<($2,$3::uuid)) ORDER BY created_at DESC,id DESC LIMIT $4",
      [this.user, p?.t ?? null, p?.id ?? null, limit + 1],
    );
    const last = rows[limit - 1];
    return {
      items: rows.slice(0, limit).map(project),
      nextCursor:
        rows.length > limit
          ? cursor("assets", this.user, { id: last.id, t: last.createdAt })
          : null,
    };
  }
  async read(id: string) {
    return (
      (
        await this.db.query(
          "SELECT mime,content FROM cloud_assets WHERE owner_user_id=$1 AND id=$2",
          [this.user, guid(id)],
        )
      ).rows[0] ?? reject("notFound")
    );
  }
  async rename(id: string, name: string | null) {
    return project(
      (
        await this.db.query(
          "UPDATE cloud_assets SET label=$3 WHERE owner_user_id=$1 AND id=$2 RETURNING " +
            fields,
          [this.user, guid(id), name],
        )
      ).rows[0] ?? reject("notFound"),
    );
  }
  async remove(raw: string) {
    const id = guid(raw);
    return transaction(this.db, async (tx) => {
      await lock(tx, this.user);
      if (
        (
          await tx.query(
            `SELECT 1 FROM cloud_library_documents d
 JOIN cloud_library_versions v ON v.document_id=d.id
 WHERE d.owner_user_id=$1 AND d.kind='overlay' AND
 (jsonb_typeof(v.document->'elements') IS DISTINCT FROM 'array' OR EXISTS (
 SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.document->'elements')='array' THEN v.document->'elements' ELSE '[]'::jsonb END) e
 WHERE ${uuidKey("e->>'assetId'")}=$2)) LIMIT 1`,
            [this.user, id.replaceAll("-", "")],
          )
        ).rowCount
      )
        reject("conflict");
      if (
        !(
          await tx.query(
            "DELETE FROM cloud_assets WHERE owner_user_id=$1 AND id=$2",
            [this.user, id],
          )
        ).rowCount
      )
        reject("notFound");
      return { id, deleted: true };
    });
  }
}
const bound = 64 * 1024 * 1024;
export class PgBackups {
  constructor(
    readonly db: Pool,
    readonly user: string,
  ) {}
  async build() {
    const { user } = this;
    return transaction(this.db, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      if (
        (
          await tx.query(
            "SELECT 1 FROM cloud_library_documents WHERE owner_user_id=$1 AND kind NOT IN ('template','profile') LIMIT 1",
            [user],
          )
        ).rowCount
      )
        reject("unsupported");
      const { usage } = await pgPlan(tx, user);
      if (usage.assetBytes + usage.recordBytes > bound)
        throw new HttpError(413);
      if (
        Number(
          (
            await tx.query(
              "SELECT sum(octet_length(value::text)) AS n FROM cloud_sync_records WHERE user_id=$1",
              [user],
            )
          ).rows[0].n,
        ) > bound
      )
        throw new HttpError(413);
      const records = async (
        table: "cloud_workspace_records" | "cloud_sync_records",
      ) =>
        (
          await tx.query(
            "SELECT collection,key,revision::float8 revision,value,deleted FROM " +
              table +
              " WHERE user_id=$1 ORDER BY collection,key",
            [user],
          )
        ).rows;
      const cursor = Number(
        (
          await tx.query(
            "SELECT cursor FROM cloud_workspace_cursors WHERE user_id=$1",
            [user],
          )
        ).rows[0]?.cursor ?? 0,
      );
      const items = (
        await tx.query(
          "SELECT " +
            fields +
            ",content FROM cloud_assets WHERE owner_user_id=$1 ORDER BY created_at,id",
          [user],
        )
      ).rows.map(({ content, ...a }) => ({
        ...a,
        contentBase64: content.toString("base64"),
      }));
      const m = normalize({
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        legacySync: { records: await records("cloud_sync_records") },
        workspaceSync: {
          schemaVersion: 2,
          cursor,
          records: await records("cloud_workspace_records"),
        },
        library: { items: await draftExport(tx, user) },
        mediaLibrary: { documents: [] },
        assets: { items },
      });
      if (Buffer.byteLength(JSON.stringify(m)) > bound)
        throw new HttpError(413);
      return m;
    });
  }
  async list() {
    return (
      await this.db.query(
        "SELECT " +
          meta +
          " FROM cloud_backups WHERE owner_user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100",
        [this.user],
      )
    ).rows;
  }
  async save(name: string, input?: unknown) {
    const m = input == null ? await this.build() : normalize(input);

    const data = JSON.stringify(m),
      size = Buffer.byteLength(data);
    return transaction(this.db, async (tx) => {
      await lock(tx, this.user);
      const { limits, usage } = await pgPlan(tx, this.user);
      if (
        size > bound ||
        usage.backups >= limits.maxBackups ||
        !fits(usage.backupBytes, size, limits.maxBackupBytes)
      )
        throw new HttpError(413);
      return (
        await tx.query(
          "INSERT INTO cloud_backups(id,owner_user_id,name,manifest,size_bytes,workspace_records,assets,library_documents) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING " +
            meta,
          [
            crypto.randomUUID(),
            this.user,
            name,
            data,
            size,
            m.workspaceSync.records.length,
            m.assets.items.length,
            m.library.items.length,
          ],
        )
      ).rows[0];
    });
  }
  async get(id: string) {
    return (
      (
        await this.db.query(
          "SELECT manifest FROM cloud_backups WHERE owner_user_id=$1 AND id=$2",
          [this.user, guid(id)],
        )
      ).rows[0]?.manifest ?? reject("notFound")
    );
  }
  async delete(id: string) {
    if (
      !(
        await this.db.query(
          "DELETE FROM cloud_backups WHERE owner_user_id=$1 AND id=$2",
          [this.user, guid(id)],
        )
      ).rowCount
    )
      reject("notFound");
    return { deleted: true };
  }
  async restore(input: unknown, { mode, dryRun }: z.infer<typeof options>) {
    const { user } = this,
      m = normalize(input);

    const summary = {
      mode,
      dryRun,
      applied: !dryRun,
      legacySync: m.legacySync.records.length,
      workspaceSync: m.workspaceSync.records.length,
      library: m.library.items.length,
      mediaLibrary: 0,
      assets: m.assets.items.length,
    };
    try {
      await transaction(this.db, async (tx) => {
        await lock(tx, user);
        for (const prefix of ["cloud_sync", "cloud_workspace"]) {
          const legacy = prefix === "cloud_sync";
          const records = legacy
            ? m.legacySync.records
            : m.workspaceSync.records;
          await tx.query(
            "INSERT INTO " +
              prefix +
              "_cursors(user_id) VALUES($1) ON CONFLICT DO NOTHING",
            [user],
          );
          const prev = Number(
            (
              await tx.query(
                "SELECT cursor FROM " +
                  prefix +
                  "_cursors WHERE user_id=$1 FOR UPDATE",
                [user],
              )
            ).rows[0].cursor,
          );
          if (legacy && !prev && !records.length) continue;
          const head = records.reduce(
            (h, r) => Math.max(h, r.revision),
            Math.max(prev + 1, legacy ? 0 : m.workspaceSync.cursor),
          );
          if (!Number.isSafeInteger(head)) reject();
          if (
            legacy &&
            records.some(
              (r) =>
                r.collection === "automation-profiles" &&
                (r.value as any)?.schemaVersion === 1,
            ) &&
            (
              await tx.query(
                "SELECT 1 FROM cloud_sync_records WHERE user_id=$1 AND collection='automation-profiles' AND value->>'schemaVersion'='2'",
                [user],
              )
            ).rowCount
          )
            reject("conflict");
          if (mode === "replace")
            await tx.query(
              "DELETE FROM " + prefix + "_records WHERE user_id=$1",
              [user],
            );
          await tx.query(
            "DELETE FROM " + prefix + "_changes WHERE user_id=$1",
            [user],
          );
          await tx.query(
            "UPDATE " + prefix + "_cursors SET cursor=$2 WHERE user_id=$1",
            [user, head],
          );
          for (const r of records)
            await tx.query(
              "INSERT INTO " +
                prefix +
                "_records(user_id,collection,key,revision,value,deleted) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
              [
                user,
                r.collection,
                r.key,
                r.revision,
                r.deleted ? null : JSON.stringify(r.value),
                r.deleted,
              ],
            );
        }
        for (const i of m.library.items) {
          if (i.revision === 1)
            await tx.query(
              "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
              [i.id, user, i.kind, i.slug],
            );
          if (
            !(
              await tx.query(
                "SELECT 1 FROM cloud_library_documents WHERE id=$1 AND owner_user_id=$2 AND kind=$3 AND slug=$4 FOR UPDATE",
                [i.id, user, i.kind, i.slug],
              )
            ).rowCount
          )
            reject("conflict");
          if (
            (
              await tx.query(
                "SELECT 1 FROM cloud_library_versions WHERE document_id=$1 AND revision=$2 AND sha256=$3",
                [i.id, i.revision, i.sha256],
              )
            ).rowCount
          )
            continue;
          if (
            !(
              await tx.query(
                "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
                [i.id, i.revision, i.title, canonical(i.document), i.sha256],
              )
            ).rowCount
          )
            reject("conflict");
          await tx.query(
            "UPDATE cloud_library_documents SET revision=greatest(revision,$1) WHERE id=$2 AND owner_user_id=$3",
            [i.revision, i.id, user],
          );
        }
        const library = await totals(tx, user);
        if (library.n > 100 || library.size > 8388608) reject("quotaExceeded");
        for (const a of m.assets.items) {
          const created = await tx.query(
            "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,content,created_at,label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING",
            [
              a.id,
              user,
              a.sha256,
              a.mime,
              a.width,
              a.height,
              a.size,
              Buffer.from(a.contentBase64, "base64"),
              a.createdAt,
              a.label,
            ],
          );
          if (
            !created.rowCount &&
            !(
              await tx.query(
                "SELECT 1 FROM cloud_assets WHERE id=$1 AND owner_user_id=$2 AND sha256=$3",
                [a.id, user, a.sha256],
              )
            ).rowCount
          )
            reject("conflict");
        }
        const { limits: q, usage: u } = await pgPlan(tx, user);
        if (
          u.assets > q.maxAssets ||
          u.assetBytes > q.maxAssetsBytes ||
          u.recordBytes > q.maxBytes ||
          u.records > q.maxRecords ||
          (
            await tx.query(
              "SELECT 1 FROM cloud_sync_records WHERE user_id=$1 OFFSET 1000 LIMIT 1",
              [user],
            )
          ).rowCount
        )
          reject("quotaExceeded");
        if (dryRun) throw summary;
      });
    } catch (e) {
      if (e !== summary) throw e;
    }
    return summary;
  }
}
