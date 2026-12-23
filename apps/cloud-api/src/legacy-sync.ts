import type { Client } from "@libsql/client";
import { canonical, valuesEquivalent } from "./portable";

export const PLUGIN_SELECTIONS = "plugin-selections";
export const AUTOMATION_PROFILES = "automation-profiles";
const MAX_RECORDS = 1000;
const MAX_CHANGES = 10000;
const MAX_AUTOMATION_BYTES = 1024 * 1024;
const PAGE_LIMIT = 100;

export type LegacyErrorKind = "badRequest" | "conflict" | "insufficientStorage" | "gone" | "invalidData" | "database";
export class LegacyError extends Error {
  constructor(public kind: LegacyErrorKind) { super(kind); }
}

export interface LegacyRecord {
  collection: string; key: string; revision: number; deleted: boolean; value: unknown;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: unknown, keys: string[]) =>
  isObj(v) && Object.keys(v).every((k) => keys.includes(k));
const chars = (s: string) => [...s].length;

export function validPluginId(id: string): boolean {
  return id.length <= 128 && id.includes(".") &&
    id.split(".").every((p) => p.length > 0 && /^[a-z0-9_-]+$/.test(p));
}
export function validAutomationKey(key: string): boolean {
  return key.length > 0 && key.length <= 128 && key.trim() === key &&
    !/[\u0000-\u001F\u007F-\u009F]/.test(key);
}
export const allowedCollection = (n: string) => n === PLUGIN_SELECTIONS || n === AUTOMATION_PROFILES;
export function validCollectionKey(collection: string, key: string): boolean {
  if (collection === PLUGIN_SELECTIONS) return validPluginId(key);
  if (collection === AUTOMATION_PROFILES) return validAutomationKey(key);
  return false;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
function validSelection(key: string, value: unknown): boolean {
  return onlyKeys(value, ["schemaVersion", "pluginId", "version", "enabled"]) && isObj(value) &&
    value.schemaVersion === 1 && value.pluginId === key && typeof value.enabled === "boolean" &&
    typeof value.version === "string" && value.version.length <= 64 && SEMVER.test(value.version);
}

function requiredText(o: Obj, key: string, max: number): string | null {
  const v = o[key];
  return typeof v === "string" && v.length > 0 && chars(v) <= max ? v : null;
}

function validV2Migration(value: unknown): boolean {
  if (value === undefined) return true;
  if (!onlyKeys(value, ["fromSchemaVersion", "sourceRevision", "sourceToken", "migratedByHostId"]) || !isObj(value)) return false;
  return value.fromSchemaVersion === 1 &&
    ["sourceRevision", "sourceToken", "migratedByHostId"].every((k) => typeof value[k] === "string");
}

function validAutomationV2Snapshot(snapshot: unknown): boolean {
  if (!onlyKeys(snapshot, ["format", "hostId", "hostInstanceId", "revision", "manifest", "profiles", "templates", "migration"]) || !isObj(snapshot)) return false;
  if (snapshot.format !== "automation-library-sync/v2") return false;
  for (const k of ["hostId", "hostInstanceId", "revision"]) if (!requiredText(snapshot, k, 128)) return false;
  if (!validV2Migration(snapshot.migration)) return false;
  const manifest = snapshot.manifest;
  if (!onlyKeys(manifest, ["activeProfile", "profiles", "templates"]) || !isObj(manifest)) return false;
  const active = requiredText(manifest, "activeProfile", 64);
  if (!active || !validAutomationKey(active)) return false;
  const metadata = manifest.profiles;
  const manifestTemplates = manifest.templates;
  const sections = snapshot.profiles;
  if (!Array.isArray(metadata) || !Array.isArray(manifestTemplates) || !isObj(sections)) return false;
  if (!("default" in sections)) return false;
  const metadataIds = new Set<string>();
  for (const item of metadata) {
    if (!onlyKeys(item, ["id", "name", "description"]) || !isObj(item)) return false;
    const id = requiredText(item, "id", 64);
    if (!id || id === "default" || !validAutomationKey(id) || metadataIds.has(id)) return false;
    metadataIds.add(id);
    if (!requiredText(item, "name", 256) || typeof item.description !== "string") return false;
  }
  for (const id of Object.keys(sections)) {
    if (!validAutomationKey(id) || (id !== "default" && !metadataIds.has(id))) return false;
  }
  for (const id of metadataIds) if (!(id in sections)) return false;
  if (active !== "default" && !metadataIds.has(active)) return false;
  const seen = new Set<string>();
  for (const section of Object.values(sections)) {
    if (!onlyKeys(section, ["actions", "events"]) || !isObj(section)) return false;
    for (const [list, prefix] of [["actions", "action"], ["events", "event"]] as const) {
      const records = section[list];
      if (!Array.isArray(records)) return false;
      for (const record of records) {
        if (!isObj(record)) return false;
        const id = record.id;
        if (typeof id !== "string" || id.length === 0 || chars(id) > 128 || id.trim() !== id ||
            id.includes("*") || /[\u0000-\u001F\u007F-\u009F]/.test(id) || seen.has(`${prefix}:${id}`)) return false;
        seen.add(`${prefix}:${id}`);
      }
    }
  }
  const templates = snapshot.templates;
  if (!Array.isArray(templates)) return false;
  const templateIds = new Set<string>();
  for (const t of templates) {
    if (!isObj(t) || typeof t.id !== "string" || t.id.length === 0 || templateIds.has(t.id)) return false;
    templateIds.add(t.id);
  }
  const manifestTemplateIds = new Set<string>();
  for (const id of manifestTemplates) {
    if (typeof id !== "string" || manifestTemplateIds.has(id)) return false;
    manifestTemplateIds.add(id);
  }
  return [...templateIds].every((id) => manifestTemplateIds.has(id)) &&
    [...manifestTemplateIds].every((id) => templateIds.has(id));
}

function validAutomationValue(value: unknown): boolean {
  if (!onlyKeys(value, ["schemaVersion", "origin", "revision", "snapshot", "updatedAt"]) || !isObj(value)) return false;
  const sv = value.schemaVersion;
  if (sv !== 1 && sv !== 2) return false;
  if (value.origin !== "ui" && value.origin !== "agent") return false;
  if (typeof value.revision !== "string" || value.revision.length === 0 || chars(value.revision) > 64) return false;
  if (!isObj(value.snapshot)) return false;
  if (sv === 1 && "format" in value.snapshot) return false;
  if (sv === 2 && !validAutomationV2Snapshot(value.snapshot)) return false;
  if (value.updatedAt !== undefined && typeof value.updatedAt !== "number") return false;
  return new TextEncoder().encode(canonical(value)).length <= MAX_AUTOMATION_BYTES;
}

export function validateLegacy(collection: string, key: string, value: unknown): boolean {
  if (collection === PLUGIN_SELECTIONS) return validPluginId(key) && validSelection(key, value);
  if (collection === AUTOMATION_PROFILES) return validAutomationKey(key) && validAutomationValue(value);
  return false;
}

function downgradeBlocked(collection: string, key: string, existing: LegacyRecord | null, value: unknown): boolean {
  if (collection !== AUTOMATION_PROFILES || key !== "library" || !existing || !isObj(existing.value)) return false;
  return existing.value.schemaVersion === 2 && isObj(value) && value.schemaVersion === 1;
}

type Row = { [key: string]: unknown };
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
const recordOf = (r: Row): LegacyRecord => ({
  collection: String(r.collection), key: String(r.key), revision: num(r.revision),
  deleted: num(r.deleted) === 1,
  value: r.value === null || r.value === undefined ? null : JSON.parse(String(r.value)),
});

export class LegacySyncStore {
  constructor(private client: Client) {}

  async head(user: string): Promise<number> {
    const r = await this.client.execute({
      sql: "SELECT COALESCE((SELECT cursor FROM cloud_sync_cursors WHERE user_id=?),0) AS c",
      args: [user],
    });
    return num(r.rows[0]?.c);
  }

  async list(user: string, collection: string, after: string | null): Promise<{ records: LegacyRecord[]; nextAfter: string | null }> {
    const r = await this.client.execute({
      sql: "SELECT collection,key,revision,value,deleted FROM cloud_sync_records WHERE user_id=? AND collection=? AND key>? ORDER BY key LIMIT ?",
      args: [user, collection, after ?? "", PAGE_LIMIT + 1],
    });
    const records = (r.rows as Row[]).map(recordOf);
    const more = records.length > PAGE_LIMIT;
    records.length = Math.min(records.length, PAGE_LIMIT);
    return { records, nextAfter: more ? (records[records.length - 1]?.key ?? null) : null };
  }

  async changes(user: string, after: number): Promise<{ changes: LegacyRecord[]; cursor: number; hasMore: boolean }> {
    const current = await this.head(user);
    const r = await this.client.execute({
      sql: "SELECT collection,key,cursor AS revision,value,deleted FROM cloud_sync_changes WHERE user_id=? AND cursor>? ORDER BY cursor LIMIT ?",
      args: [user, after, PAGE_LIMIT + 1],
    });
    const rows = (r.rows as Row[]).map(recordOf);
    const hasMore = rows.length > PAGE_LIMIT;
    rows.length = Math.min(rows.length, PAGE_LIMIT);
    let last = after;
    let complete = after >= 0 && after <= current;
    if (complete) {
      for (const rec of rows) {
        if (last + 1 !== rec.revision || rec.revision > current) { complete = false; break; }
        last = rec.revision;
      }
    }
    if (complete && !(hasMore ? last > after : last === current)) complete = false;
    if (!complete) throw new LegacyError("gone");
    return { changes: rows, cursor: last, hasMore };
  }

  async snapshot(user: string): Promise<{ cursor: number; records: LegacyRecord[] }> {
    const cursor = await this.head(user);
    const r = await this.client.execute({
      sql: "SELECT collection,key,revision,value,deleted FROM cloud_sync_records WHERE user_id=? ORDER BY collection,key LIMIT ?",
      args: [user, MAX_RECORDS + 1],
    });
    return { cursor, records: (r.rows as Row[]).map(recordOf) };
  }

  async mutate(
    user: string, collection: string, key: string,
    value: unknown, expected: number | null, // null = create-only
  ): Promise<{ created: boolean; record: LegacyRecord }> {
    const tx = await this.client.transaction("write");
    try {
      await tx.execute({ sql: "INSERT INTO cloud_sync_cursors(user_id) VALUES(?) ON CONFLICT DO NOTHING", args: [user] });
      const cur = await tx.execute({
        sql: "SELECT cursor FROM cloud_sync_cursors WHERE user_id=?",
        args: [user],
      });
      const currentCursor = num(cur.rows[0]?.cursor);
      const prevR = await tx.execute({
        sql: "SELECT collection,key,revision,value,deleted FROM cloud_sync_records WHERE user_id=? AND collection=? AND key=?",
        args: [user, collection, key],
      });
      const existing = prevR.rows[0] ? recordOf(prevR.rows[0] as Row) : null;
      if (existing && !(existing.revision > 0 && existing.revision <= currentCursor &&
          (existing.deleted ? existing.value === null : existing.value !== null && validateLegacy(collection, key, existing.value)))) {
        throw new LegacyError("invalidData");
      }
      if (expected !== (existing?.revision ?? null)) throw new LegacyError("conflict");
      const stored = value === null ? null : (JSON.parse(canonical(value)) as unknown);
      if (downgradeBlocked(collection, key, existing, stored)) throw new LegacyError("conflict");
      if (!existing) {
        const count = await tx.execute({
          sql: "SELECT count(*) AS n FROM cloud_sync_records WHERE user_id=?",
          args: [user],
        });
        if (num(count.rows[0]?.n) >= MAX_RECORDS) throw new LegacyError("insufficientStorage");
      }
      const rev = await tx.execute({
        sql: "UPDATE cloud_sync_cursors SET cursor=cursor+1 WHERE user_id=? RETURNING cursor",
        args: [user],
      });
      const revision = num(rev.rows[0]?.cursor);
      const deleted = stored === null;
      await tx.execute({
        sql: "INSERT INTO cloud_sync_records(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
        args: [user, collection, key, revision, deleted ? null : canonical(stored), deleted ? 1 : 0],
      });
      await tx.execute({
        sql: "INSERT INTO cloud_sync_changes(user_id,cursor,collection,key,value,deleted) VALUES(?,?,?,?,?,?)",
        args: [user, revision, collection, key, deleted ? null : canonical(stored), deleted ? 1 : 0],
      });
      await tx.execute({
        sql: "DELETE FROM cloud_sync_changes WHERE user_id=? AND cursor<=?",
        args: [user, revision - MAX_CHANGES],
      });
      await tx.commit();
      return {
        created: existing === null,
        record: { collection, key, revision, deleted, value: stored },
      };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e instanceof LegacyError ? e : new LegacyError("database");
    }
  }

  async deleteUserData(user: string): Promise<void> {
    const tx = await this.client.transaction("write");
    try {
      for (const t of ["cloud_sync_records", "cloud_sync_changes", "cloud_sync_cursors"]) {
        await tx.execute({ sql: `DELETE FROM ${t} WHERE user_id=?`, args: [user] });
      }
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw new LegacyError("database");
    }
  }
}

export { valuesEquivalent };
