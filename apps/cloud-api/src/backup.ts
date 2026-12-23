import type { Client } from "@libsql/client";
import { createHash, randomUUID } from "node:crypto";
import { documentValid, portableDigest, type LibraryRecord } from "./library-store";
import { canonical, validate } from "./portable";
import { WorkspaceStore } from "./workspace-store";

export const BACKUP_SCHEMA_VERSION = 1;
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_BACKUP_RECORDS = 5000;
const MAX_BACKUPS_FREE = 3;
const MAX_BACKUP_BYTES_FREE = 16 * 1024 * 1024;

export class BackupError extends Error {
  constructor(public status: number) { super(String(status)); }
}

export function libraryView(record: LibraryRecord, content: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: record.id,
    kind: record.kind,
    slug: record.slug,
    revision: record.revision,
    title: record.title,
    sha256: record.sha256,
    status: record.status,
  };
  if (record.forkOfDocument && record.forkOfRevision) {
    out.forkOf = { documentId: record.forkOfDocument, revision: record.forkOfRevision };
  }
  if (content) out.document = record.document;
  return out;
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null;
const reqStr = (o: Obj, k: string): string => {
  const v = o[k];
  if (typeof v !== "string") throw new BackupError(400);
  return v;
};
const reqInt = (o: Obj, k: string): number => {
  const v = o[k];
  if (typeof v !== "number" || !Number.isInteger(v)) throw new BackupError(400);
  return v;
};
const sectionArray = (root: Obj, section: string, key: string): unknown[] => {
  const s = asObj(root[section]);
  const arr = s?.[key];
  if (!Array.isArray(arr)) throw new BackupError(400);
  return arr;
};

export interface RestoreSummary {
  mode: string;
  dryRun: boolean;
  legacySync: number;
  workspaceSync: number;
  library: number;
  mediaLibrary: number;
  assets: number;
  applied: boolean;
}

interface ParsedRestore {
  workspaceCursor: number;
  workspaceRecords: { collection: string; key: string; revision: number; deleted: boolean; value: unknown }[];
  legacyRecords: { collection: string; key: string; revision: number; deleted: boolean; value: unknown }[];
  mediaDocuments: {
    id: string; kind: string; slug: string; revision: number;
    version: { revision: number; title: string; document: unknown; sha256: string };
  }[];
  assets: {
    id: string; sha256: string; mime: string; width: number; height: number;
    size: number; label: string | null; createdAt: string; content: Buffer;
  }[];
  libraryDocuments: {
    id: string; kind: string; slug: string; revision: number;
    versions: { revision: number; title: string; document: unknown; sha256: string; status: string }[];
  }[];
}

function parseManifest(manifest: unknown): { summary: Omit<RestoreSummary, "applied">; parsed: ParsedRestore } {
  const root = asObj(manifest);
  if (!root || root.schemaVersion !== BACKUP_SCHEMA_VERSION) throw new BackupError(400);
  const legacy = sectionArray(root, "legacySync", "records");
  const workspaceSnap = asObj(root.workspaceSync);
  if (!workspaceSnap) throw new BackupError(400);
  const workspaceRecords = sectionArray(root, "workspaceSync", "records");
  const libraryItems = sectionArray(root, "library", "items");
  const mediaItems = sectionArray(root, "mediaLibrary", "documents");
  const assets = sectionArray(root, "assets", "items");
  const total = workspaceRecords.length + legacy.length + libraryItems.length + mediaItems.length + assets.length;
  if (total > MAX_BACKUP_RECORDS * 2) throw new BackupError(413);
  if (workspaceRecords.length > 1000 || assets.length > 200) throw new BackupError(413);

  const parsed: ParsedRestore = {
    workspaceCursor: typeof workspaceSnap.cursor === "number" ? workspaceSnap.cursor : 0,
    workspaceRecords: [],
    legacyRecords: [],
    mediaDocuments: [],
    assets: [],
    libraryDocuments: [],
  };
  for (const raw of workspaceRecords) {
    const r = asObj(raw);
    if (!r) throw new BackupError(400);
    const rec = {
      collection: reqStr(r, "collection"), key: reqStr(r, "key"),
      revision: reqInt(r, "revision"), deleted: r.deleted,
      value: "value" in r ? r.value : null,
    };
    if (typeof rec.deleted !== "boolean") throw new BackupError(400);
    if (!rec.deleted && !validate(rec.collection, rec.key, rec.value ?? null)) throw new BackupError(400);
    parsed.workspaceRecords.push(rec as ParsedRestore["workspaceRecords"][number]);
  }
  for (const raw of legacy) {
    const r = asObj(raw);
    if (!r) throw new BackupError(400);
    reqStr(r, "collection"); reqStr(r, "key"); reqInt(r, "revision");
    if (typeof r.deleted !== "boolean") throw new BackupError(400);
  }
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const parseVersion = (v: Obj, fallbackStatus: string) => ({
    revision: reqInt(v, "revision"),
    title: reqStr(v, "title"),
    document: v.document === undefined ? (() => { throw new BackupError(400); })() : v.document,
    sha256: reqStr(v, "sha256"),
    status: typeof v.status === "string" ? v.status : fallbackStatus,
  });
  for (const raw of libraryItems) {
    const item = asObj(raw);
    if (!item) throw new BackupError(400);
    const id = reqStr(item, "id");
    if (!UUID_RE.test(id)) throw new BackupError(400);
    let versions: ReturnType<typeof parseVersion>[] = [];
    if (Array.isArray(item.versions)) {
      versions = item.versions.map((v) => {
        const vo = asObj(v);
        if (!vo) throw new BackupError(400);
        return parseVersion(vo, "draft");
      });
    } else if (item.document !== undefined) {
      // Export-view shape (one item per version): restore it as a version.
      versions = [parseVersion(item, "draft")];
    }
    parsed.libraryDocuments.push({
      id, kind: reqStr(item, "kind"), slug: reqStr(item, "slug"),
      revision: reqInt(item, "revision"), versions,
    });
  }
  for (const raw of assets) {
    const a = asObj(raw);
    if (!a) throw new BackupError(400);
    const b64 = reqStr(a, "contentBase64");
    const content = Buffer.from(b64, "base64");
    const digest = createHash("sha256").update(content).digest("hex");
    if (digest !== reqStr(a, "sha256") || content.length !== a.size) throw new BackupError(400);
  }
  for (const doc of parsed.libraryDocuments) {
    for (const v of doc.versions) {
      if (!documentValid(doc.kind, v.document)) throw new BackupError(400);
    }
  }
  for (const raw of mediaItems) {
    const m = asObj(raw);
    if (!m || !UUID_RE.test(reqStr(m, "id"))) throw new BackupError(400);
    const kind = reqStr(m, "kind");
    reqStr(m, "slug");
    reqInt(m, "revision");
    const version = asObj(m.version);
    if (!version) throw new BackupError(400);
    const vdoc = version.document === undefined ? (() => { throw new BackupError(400); })() : version.document;
    if (!documentValid(kind, vdoc)) throw new BackupError(400);
    parsed.mediaDocuments.push({
      id: reqStr(m, "id"), kind, slug: reqStr(m, "slug"), revision: reqInt(m, "revision"),
      version: {
        revision: reqInt(version, "revision"), title: reqStr(version, "title"),
        document: vdoc, sha256: reqStr(version, "sha256"),
      },
    });
  }
  for (const raw of legacy) {
    const r = asObj(raw)!;
    parsed.legacyRecords.push({
      collection: reqStr(r, "collection"), key: reqStr(r, "key"),
      revision: reqInt(r, "revision"), deleted: r.deleted === true,
      value: "value" in r ? r.value : null,
    });
  }
  parsed.assets = assets.map((raw) => {
    const a = asObj(raw)!;
    const content = Buffer.from(reqStr(a, "contentBase64"), "base64");
    return {
      id: reqStr(a, "id"), sha256: reqStr(a, "sha256"), mime: reqStr(a, "mime"),
      width: reqInt(a, "width"), height: reqInt(a, "height"),
      size: reqInt(a, "size"), label: typeof a.label === "string" ? a.label : null,
      createdAt: reqStr(a, "createdAt"), content,
    };
  });
  return {
    summary: {
      mode: "", dryRun: false,
      legacySync: legacy.length, workspaceSync: workspaceRecords.length,
      library: libraryItems.length, mediaLibrary: mediaItems.length, assets: assets.length,
    },
    parsed,
  };
}

export class BackupStore {
  constructor(private client: Client) {}

  async buildManifest(
    owner: string, workspace: WorkspaceStore, libraryExport: () => Promise<LibraryRecord[]>,
    legacyRecords: () => Promise<unknown[]> = async () => [],
  ): Promise<Record<string, unknown>> {
    const snap = await workspace.snapshot(owner);
    const all = await libraryExport();
    const items = all.filter((r) => r.kind === "template" || r.kind === "profile");
    const mediaDocs = all.filter((r) => r.kind === "overlay" || r.kind === "package");
    const legacy = await legacyRecords();
    const assetRows = await this.client.execute({
      sql: "SELECT * FROM cloud_assets WHERE owner_user_id=? ORDER BY created_at,id",
      args: [owner],
    });
    const assets = (assetRows.rows as any[]).map((row) => ({
      id: String(row.id), sha256: String(row.sha256), mime: String(row.mime),
      width: Number(row.width), height: Number(row.height), size: Number(row.size),
      label: row.label ?? null, createdAt: String(row.created_at),
      contentBase64: Buffer.from(row.content instanceof Uint8Array ? row.content : new Uint8Array(row.content as ArrayBuffer)).toString("base64"),
    }));
    const manifest: Record<string, unknown> = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      legacySync: { records: legacy },
      workspaceSync: { schemaVersion: 2, cursor: snap.cursor, records: snap.records },
      library: { items: items.map((r) => libraryView(r, true)) },
      mediaLibrary: {
        documents: mediaDocs.map((r) => ({
          id: r.id, kind: r.kind, slug: r.slug, revision: r.revision,
          publishedRevision: null,
          forkOfDocument: r.forkOfDocument ?? null, forkOfRevision: r.forkOfRevision ?? null,
          version: { revision: r.revision, title: r.title, document: r.document, sha256: r.sha256, status: r.status },
        })),
      },
      assets: { items: assets },
    };
    if (new TextEncoder().encode(JSON.stringify(manifest)).length > MAX_BACKUP_BYTES) {
      throw new BackupError(413);
    }
    return manifest;
  }

  async applyRestore(owner: string, manifest: unknown, mode: "replace" | "merge", dryRun: boolean): Promise<RestoreSummary> {
    const { summary, parsed } = parseManifest(manifest);
    const out: RestoreSummary = { ...summary, mode, dryRun, applied: !dryRun };
    if (dryRun) return out;
    const tx = await this.client.transaction("write");
    try {
      await tx.execute({ sql: "INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES(?,0) ON CONFLICT DO NOTHING", args: [owner] });
      if (mode === "replace") {
        await tx.execute({ sql: "DELETE FROM cloud_workspace_records WHERE user_id=?", args: [owner] });
        await tx.execute({ sql: "DELETE FROM cloud_sync_records WHERE user_id=?", args: [owner] });
      }
      for (const rec of parsed.workspaceRecords) {
        await tx.execute({
          sql: "INSERT INTO cloud_workspace_records(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
          args: [owner, rec.collection, rec.key, rec.revision, rec.deleted ? null : canonical(rec.value), rec.deleted ? 1 : 0],
        });
      }
      for (const rec of parsed.legacyRecords) {
        await tx.execute({
          sql: "INSERT INTO cloud_sync_records(user_id,collection,key,revision,value,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,collection,key) DO UPDATE SET revision=excluded.revision,value=excluded.value,deleted=excluded.deleted",
          args: [owner, rec.collection, rec.key, rec.revision, rec.deleted ? null : canonical(rec.value), rec.deleted ? 1 : 0],
        });
      }
      for (const doc of parsed.mediaDocuments) {
        await tx.execute({
          sql: "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
          args: [doc.id, owner, doc.kind, doc.slug, doc.revision, new Date().toISOString()],
        });
        await tx.execute({
          sql: "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,?,?,?,?,'draft',?) ON CONFLICT(document_id,revision) DO NOTHING",
          args: [doc.id, doc.version.revision, doc.version.title, canonical(doc.version.document), doc.version.sha256, new Date().toISOString()],
        });
      }
      for (const asset of parsed.assets) {
        await tx.execute({
          sql: "INSERT INTO cloud_assets(id,owner_user_id,sha256,mime,width,height,size,label,content,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
          args: [asset.id, owner, asset.sha256, asset.mime, asset.width, asset.height, asset.size, asset.label, asset.content, asset.createdAt],
        });
      }
      await tx.execute({ sql: "UPDATE cloud_workspace_cursors SET cursor=max(cursor,?) WHERE user_id=?", args: [parsed.workspaceCursor, owner] });
      for (const doc of parsed.libraryDocuments) {
        const docRevision = doc.versions.length
          ? Math.max(...doc.versions.map((v) => v.revision))
          : doc.revision;
        await tx.execute({
          sql: "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
          args: [doc.id, owner, doc.kind, doc.slug, docRevision, new Date().toISOString()],
        });
        for (const v of doc.versions) {
          await tx.execute({
            sql: "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(document_id,revision) DO NOTHING",
            args: [doc.id, v.revision, v.title, canonical(v.document), v.sha256, v.status, new Date().toISOString()],
          });
        }
      }
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      if (e instanceof BackupError) throw e;
      throw new BackupError(500);
    }
    return out;
  }

  private meta(r: { [k: string]: unknown }) {
    return {
      id: String(r.id), name: String(r.name), createdAt: String(r.created_at),
      sizeBytes: Number(r.size_bytes), workspaceSync: Number(r.workspace_records),
      library: Number(r.library_documents), mediaLibrary: Number(r.media_documents), assets: Number(r.assets),
    };
  }

  async list(user: string) {
    const r = await this.client.execute({
      sql: "SELECT * FROM cloud_backups WHERE user_id=? ORDER BY created_at DESC",
      args: [user],
    });
    return r.rows.map((row) => this.meta(row as { [k: string]: unknown }));
  }

  async usage(user: string): Promise<{ count: number; totalBytes: number }> {
    const r = await this.client.execute({
      sql: "SELECT count(*) AS n, COALESCE(sum(size_bytes),0) AS bytes FROM cloud_backups WHERE user_id=?",
      args: [user],
    });
    return { count: Number(r.rows[0]?.n ?? 0), totalBytes: Number(r.rows[0]?.bytes ?? 0) };
  }

  async insert(user: string, name: string, manifest: Record<string, unknown>, sizeBytes: number) {
    const count = (v: unknown, k: string) => {
      const s = asObj(v);
      return Array.isArray(s?.[k]) ? (s![k] as unknown[]).length : 0;
    };
    const id = randomUUID();
    const created = new Date().toISOString();
    await this.client.execute({
      sql: "INSERT INTO cloud_backups(id,user_id,name,manifest,size_bytes,workspace_records,library_documents,media_documents,assets,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      args: [id, user, name, JSON.stringify(manifest), sizeBytes,
        count(manifest.workspaceSync, "records"), count(manifest.library, "items"),
        count(manifest.mediaLibrary, "documents"), count(manifest.assets, "items"), created],
    });
    return { id, name, createdAt: created, sizeBytes, workspaceSync: count(manifest.workspaceSync, "records"), library: count(manifest.library, "items"), mediaLibrary: count(manifest.mediaLibrary, "documents"), assets: count(manifest.assets, "items") };
  }

  async manifest(user: string, id: string): Promise<Record<string, unknown>> {
    const r = await this.client.execute({
      sql: "SELECT manifest FROM cloud_backups WHERE id=? AND user_id=?",
      args: [id, user],
    });
    if (!r.rows[0]) throw new BackupError(404);
    return JSON.parse(String(r.rows[0].manifest)) as Record<string, unknown>;
  }

  async delete(user: string, id: string): Promise<void> {
    const r = await this.client.execute({
      sql: "DELETE FROM cloud_backups WHERE id=? AND user_id=?",
      args: [id, user],
    });
    if (r.rowsAffected === 0) throw new BackupError(404);
  }
}

export { MAX_BACKUPS_FREE, MAX_BACKUP_BYTES_FREE, portableDigest };
export type { LibraryRecord };
