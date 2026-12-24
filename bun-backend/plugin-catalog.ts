import { Pool } from "pg";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import type { Env } from "./app";
import { transaction } from "./postgres";
import { Pages } from "./pages";
import { metadataPath, validate, plugin, version } from "./page-wire";
import { query, reject } from "./wire";
import { HttpError } from "./workspace";
import semver from "semver";
type Params = {
  generation?: string;
  after?: string;
  q?: string;
  target?: string;
};
type Row = {
  id: string;
  version: string;
  target: string;
  size: string;
  sha256: string;
  yanked: boolean;
  keyStatus: string;
  publisherStatus: string;
  severity: string | null;
  message: string | null;
  url: string | null;
};
function view(gen: string | null, ids: string[], rows: Row[], id?: string) {
  if (!gen || (id && !ids.length)) {
    if (id) reject("notFound");
    return { generation: null, items: [], nextCursor: null };
  }
  if (rows.length > 10000) throw new HttpError(503);
  const items = ids.slice(0, 50).map((key) => {
    const versions = rows
      .filter((r) => r.id === key)
      .map((r) => {
        if (
          !version.safeParse(r.version).success ||
          !Number.isSafeInteger(Number(r.size))
        )
          throw new HttpError(503);
        return {
          version: r.version,
          target: r.target,
          size: Number(r.size),
          sha256: r.sha256,
          yanked: !!r.yanked,
          keyRevoked: r.keyStatus !== "approved",
          publisherApproved: r.publisherStatus === "approved",
          advisory: r.severity
            ? { severity: r.severity, message: r.message, url: r.url }
            : null,
        };
      })
      .sort((a, b) => semver.compareBuild(b.version, a.version));
    const latest = versions.find(
      (v) =>
        !v.yanked &&
        !v.keyRevoked &&
        v.publisherApproved &&
        !semver.prerelease(v.version),
    );
    return {
      id: key,
      latestStableVersion: latest?.version ?? null,
      metadataPath: metadataPath(gen, key),
      versions,
    };
  });
  const generation = JSON.rawJSON(gen);
  return id
    ? { generation, plugin: items[0] }
    : { generation, items, nextCursor: ids.length > 50 ? ids[49] : null };
}
export function pluginCatalog(
  db: Database | Pool,
  params: Params,
  id?: string,
) {
  validate(params, id);
  if (params.after !== undefined) plugin.parse(params.after);
  const filters = [
    params.after ?? "",
    params.q ?? "",
    params.target ?? null,
    id ?? null,
  ];
  if (db instanceof Pool)
    return transaction(db, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const gen = (
        await tx.query(
          "SELECT generation FROM cloud_registry_generations WHERE ($1::bigint IS NULL AND status='active') OR (generation=$1 AND status IN ('active','superseded','rolled_back'))",
          [params.generation ?? null],
        )
      ).rows[0]?.generation;
      if (!gen && params.generation) reject("notFound");
      if (!gen) return view(null, [], [], id);
      const ids = (
        await tx.query(
          `SELECT DISTINCT plugin_id COLLATE "C" AS id FROM cloud_registry_generation_releases WHERE generation=$1 AND plugin_id COLLATE "C">$2 AND strpos(lower(plugin_id),lower($3))>0 AND ($4::text IS NULL OR target=$4 OR target='any') AND ($5::text IS NULL OR plugin_id=$5) ORDER BY id LIMIT 51`,
          [gen, ...filters],
        )
      ).rows.map((r) => r.id);
      const { rows } = await tx.query(
        `SELECT g.plugin_id id,g.version,g.target,g.sha256,g.size,y.release_id IS NOT NULL yanked,k.status "keyStatus",p.status "publisherStatus",a.severity,a.message,a.url FROM cloud_registry_generation_releases g JOIN cloud_plugin_releases r ON r.id=g.release_id JOIN cloud_publishers p ON p.id=r.publisher_id JOIN cloud_publisher_keys k ON k.id=r.publisher_key_id AND k.publisher_id=p.id LEFT JOIN cloud_release_yanks y ON y.release_id=r.id LEFT JOIN cloud_release_advisories a ON a.release_id=r.id WHERE g.generation=$1 AND g.plugin_id=ANY($2) AND ($3::text IS NULL OR g.target=$3 OR g.target='any') ORDER BY g.plugin_id,g.version,g.target LIMIT 10001`,
        [gen, ids.slice(0, 50), params.target ?? null],
      );
      return view(gen, ids, rows, id);
    });
  return db.transaction(() => {
    const pages = new Pages(db);
    const gen = pages.resolve(params.generation);
    if (!gen) return view(null, [], [], id);
    const ids = db
      .query<{ id: string }, (string | null)[]>(
        "SELECT DISTINCT plugin_id id FROM cloud_registry_generation_releases WHERE generation=cast(?1 as integer) AND plugin_id>?2 AND instr(lower(plugin_id),lower(?3)) AND (?4 IS NULL OR target=?4 OR target='any') AND (?5 IS NULL OR plugin_id=?5) ORDER BY plugin_id LIMIT 51",
      )
      .all(gen, ...filters)
      .map((r) => r.id);
    return view(
      gen,
      ids,
      pages.releases(gen, ids.slice(0, 50), params.target ?? null),
      id,
    );
  })();
}
export function plugins(app: Hono<Env>, db: Database | Pool) {
  const path = "/api/v2/catalog/plugins";
  const params = (url: string) =>
    query(new URL(url).search, ["q", "target", "generation", "after"]);
  app.get(path, async (c) =>
    c.json(await pluginCatalog(db, params(c.req.url))),
  );
  app.get(path + "/:id", async (c) =>
    c.json(await pluginCatalog(db, params(c.req.url), c.req.param("id"))),
  );
}
