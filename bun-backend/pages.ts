import { z } from "zod";
import semver from "semver";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import type { Env } from "./app";
import { query, reject } from "./wire";
import { HttpError } from "./workspace";
import {
  validate,
  encode,
  capabilities,
  type Params,
  version,
  metadataPath,
} from "./page-wire";
const joinSql =
  " FROM cloud_registry_generation_releases g JOIN cloud_plugin_releases r ON r.id=g.release_id JOIN cloud_publishers p ON p.id=r.publisher_id JOIN cloud_publisher_keys k ON k.id=r.publisher_key_id AND k.publisher_id=p.id LEFT JOIN cloud_release_yanks y ON y.release_id=r.id LEFT JOIN cloud_release_advisories a ON a.release_id=r.id ";
const columns =
  "g.plugin_id id,g.version,g.target,g.sha256,cast(g.size as text) size,y.release_id IS NOT NULL yanked,k.status keyStatus,p.status publisherStatus";
type Release = {
  id: string;
  version: string;
  target: string;
  sha256: string;
  size: string;
  yanked: number | boolean;
  keyStatus: string;
  publisherStatus: string;
  severity: string | null;
  message: string | null;
  url: string | null;
};
export class Pages {
  constructor(readonly db: Database) {}
  resolve(requested?: string) {
    const row = this.db
      .query<{ generation: string }, [string | null]>(
        "SELECT cast(generation as text) generation FROM cloud_registry_generations WHERE (?1 IS NULL AND status='active') OR (generation=cast(?1 as integer) AND status IN ('active','superseded','rolled_back'))",
      )
      .get(requested ?? null);
    if (requested && !row) reject("notFound");
    return row?.generation ?? null;
  }
  ids(
    gen: string,
    after: string,
    q: string,
    target: string | null,
    rich = false,
    limit = 51,
  ) {
    const filter = rich
      ? " OR instr(lower(r.display_name),lower(?3)) OR instr(lower(r.summary),lower(?3)) OR instr(lower(p.namespace),lower(?3)) OR EXISTS(SELECT 1 FROM json_each(r.categories) c WHERE instr(c.value,lower(?3)))"
      : "";
    return this.db
      .query<{ id: string }, [string, string, string, string | null, number]>(
        "SELECT DISTINCT g.plugin_id id " +
          joinSql +
          " WHERE g.generation=cast(?1 as integer) AND g.plugin_id>?2 AND (instr(lower(g.plugin_id),lower(?3))" +
          filter +
          ") AND (?4 IS NULL OR g.target=?4 OR g.target='any') ORDER BY g.plugin_id LIMIT ?5",
      )
      .all(gen, after, q, target, limit)
      .map((r) => r.id);
  }
  releases(gen: string, ids: string[], t: string | null, rich = false) {
    if (!ids.length) return [];
    const extra = rich
      ? ",r.categories,r.authors,r.display_name,r.summary,r.dependencies,r.engine,r.homepage"
      : "";
    const rows = this.db
      .query<
        Release & { authors: string; categories: string; dependencies: string },
        (string | null)[]
      >(
        "SELECT " +
          columns +
          ",a.severity,a.message,a.url" +
          extra +
          joinSql +
          " WHERE g.generation=cast(?1 as integer) AND (?2 IS NULL OR g.target=?2 OR g.target='any') AND g.plugin_id IN (" +
          ids.map(() => "?").join(",") +
          ") ORDER BY g.plugin_id,g.version,g.target LIMIT 10001",
      )
      .all(gen, t, ...ids);
    if (rows.length > 10000) throw new HttpError(503);
    return rows.map((r) => ({
      ...r,
      yanked: !!r.yanked,
      ...(rich && {
        authors: z.array(z.string()).parse(JSON.parse(r.authors)),
        categories: z.array(z.string()).parse(JSON.parse(r.categories)),
        dependencies: JSON.parse(r.dependencies),
      }),
    }));
  }
  summaries(params: Params) {
    const p = validate(params);
    return this.db.transaction(() => {
      const gen = this.resolve(params.generation);
      if (!gen) return { generation: null, items: [], nextCursor: null };
      const t = params.target ?? null;
      const ids = this.ids(
        gen,
        p?.kind === "summary" ? p.last : "",
        params.q ?? "",
        t,
      );
      const rows = this.releases(gen, ids.slice(0, 50), t);
      return summarize(gen, params, ids, rows);
    })();
  }
  versions(id: string, params: Params) {
    const p = validate(params, id);
    return this.db.transaction(() => {
      const gen = this.resolve(params.generation) ?? reject("notFound");
      const t = params.target ?? null;
      if (
        !this.db
          .query(
            "SELECT 1 FROM cloud_registry_generation_releases WHERE generation=cast(?1 as integer) AND plugin_id=?2 AND (?3 IS NULL OR target=?3 OR target='any')",
          )
          .get(gen, id, t)
      )
        reject("notFound");
      const stmt = this.db.query<Release, (string | null)[]>(
        "SELECT " +
          columns +
          ",a.severity,a.message,a.url" +
          joinSql +
          " WHERE g.generation=cast(?1 as integer) AND g.plugin_id=?2 AND (?3 IS NULL OR g.target=?3 OR g.target='any') AND (g.version,g.target)>(?4,?5) ORDER BY g.version,g.target LIMIT 51",
      );
      return versionView(
        gen,
        id,
        t,
        stmt.iterate(
          gen,
          id,
          t,
          p?.kind === "versions" ? p.version : "",
          p?.kind === "versions" ? p.last_target : "",
        ),
      );
    })();
  }
}

function summarize(
  gen: string,
  params: Params,
  ids: string[],
  rows: Release[],
) {
  const t = params.target ?? null;
  const items = ids.slice(0, 50).map((id) => {
    let latest: string | null = null;
    for (const r of rows) {
      if (
        r.id !== id ||
        r.yanked ||
        r.keyStatus !== "approved" ||
        r.publisherStatus !== "approved"
      )
        continue;
      if (!version.safeParse(r.version).success) throw new HttpError(503);
      if (
        !semver.prerelease(r.version) &&
        (!latest || semver.compareBuild(r.version, latest) > 0)
      )
        latest = r.version;
    }
    return {
      id,
      metadataPath: metadataPath(gen, id),
      latestStableVersion: latest,
    };
  });
  const nextCursor =
    ids.length > 50
      ? encode({
          kind: "summary",
          generation: BigInt(gen),
          q: params.q ?? null,
          target: t,
          last: ids[49],
        })
      : null;
  const result = { generation: gen, items, nextCursor };
  if (Buffer.byteLength(JSON.stringify(result)) > capabilities.maxBytes)
    throw new HttpError(413);
  return result;
}
function versionView(
  gen: string,
  id: string,
  t: string | null,
  rows: Iterable<Release>,
) {
  const items = [],
    path = metadataPath(gen, id);
  let nextCursor: string | null = null,
    more = false;
  for (const r of rows) {
    if (items.length === 50) {
      more = true;
      break;
    }
    const item = {
      version: r.version,
      target: r.target,
      sha256: r.sha256,
      size: r.size,
      yanked: !!r.yanked,
      keyRevoked: r.keyStatus !== "approved",
      publisherApproved: r.publisherStatus === "approved",
      advisory: r.severity
        ? { severity: r.severity, message: r.message, url: r.url }
        : null,
    };
    const candidate = encode({
      kind: "versions",
      generation: BigInt(gen),
      id,
      target: t,
      version: r.version,
      last_target: r.target,
    });
    if (
      Buffer.byteLength(
        JSON.stringify({
          generation: gen,
          id,
          metadataPath: path,
          items: [...items, item],
          nextCursor: candidate,
        }),
      ) > 524288
    ) {
      if (!items.length) throw new HttpError(413);
      more = true;
      break;
    }
    items.push(item);
    nextCursor = candidate;
  }
  return {
    generation: gen,
    id,
    metadataPath: path,
    items,
    nextCursor: more ? nextCursor : null,
  };
}
import { Pool, type PoolClient } from "pg";
import { transaction } from "./postgres";
const projection =
  'SELECT g.plugin_id id,g.version,g.target,g.sha256,g.size,y.release_id IS NOT NULL yanked,k.status "keyStatus",p.status "publisherStatus",a.severity,a.message,a.url' +
  joinSql;
class PostgresPages {
  constructor(readonly pool: Pool) {}
  private snapshot<T>(
    params: Params,
    fn: (tx: PoolClient, gen: string | null) => Promise<T>,
  ) {
    return transaction(this.pool, async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const gen =
        (
          await tx.query(
            "SELECT generation::text FROM cloud_registry_generations WHERE ($1::bigint IS NULL AND status='active') OR (generation=$1 AND status IN ('active','superseded','rolled_back'))",
            [params.generation ?? null],
          )
        ).rows[0]?.generation ?? null;
      if (!gen && params.generation) reject("notFound");
      return fn(tx, gen);
    });
  }
  summaries(params: Params) {
    const token = validate(params);
    return this.snapshot(params, async (tx, gen) => {
      if (!gen) return { generation: null, items: [], nextCursor: null };
      const target = params.target ?? null;
      const ids = (
        await tx.query(
          `SELECT DISTINCT g.plugin_id COLLATE "C" AS id ${joinSql} WHERE g.generation=$1 AND g.plugin_id COLLATE "C">$2 AND strpos(lower(g.plugin_id),lower($3))>0 AND ($4::text IS NULL OR g.target=$4 OR g.target='any') ORDER BY id LIMIT 51`,
          [
            gen,
            token?.kind === "summary" ? token.last : "",
            params.q ?? "",
            target,
          ],
        )
      ).rows.map((r) => r.id);
      const { rows } = await tx.query(
        projection +
          "WHERE g.generation=$1 AND g.plugin_id=ANY($2) AND ($3::text IS NULL OR g.target=$3 OR g.target='any') LIMIT 10001",
        [gen, ids.slice(0, 50), target],
      );
      if (rows.length > 10000) throw new HttpError(503);
      return summarize(gen, params, ids, rows);
    });
  }
  versions(id: string, params: Params) {
    const token = validate(params, id);
    return this.snapshot(params, async (tx, g) => {
      const gen = g ?? reject("notFound"),
        t = params.target ?? null;
      const where =
        "WHERE g.generation=$1 AND g.plugin_id=$2 AND ($3::text IS NULL OR g.target=$3 OR g.target='any')";
      const args = [gen, id, t];
      if (
        !(
          await tx.query(
            "SELECT 1 FROM cloud_registry_generation_releases g " +
              where +
              " LIMIT 1",
            args,
          )
        ).rowCount
      )
        reject("notFound");
      const { rows } = await tx.query(
        projection +
          where +
          ` AND (g.version COLLATE "C",g.target COLLATE "C")>($4,$5) ORDER BY g.version COLLATE "C",g.target COLLATE "C" LIMIT 51`,
        [
          ...args,
          token?.kind === "versions" ? token.version : "",
          token?.kind === "versions" ? token.last_target : "",
        ],
      );
      return versionView(gen, id, t, rows);
    });
  }
}
export function pagination(app: Hono<Env>, db: Database | Pool) {
  const repo = db instanceof Pool ? new PostgresPages(db) : new Pages(db);
  app.get("/api/v2/catalog/pagination-capabilities", (c) =>
    c.json(capabilities),
  );
  app.get(capabilities.summaryPath, async (c) =>
    c.json(
      await repo.summaries(
        query(new URL(c.req.url).search, [
          "q",
          "target",
          "generation",
          "cursor",
        ]),
      ),
    ),
  );
  app.get("/api/v2/catalog/plugins/:id/version-pages", async (c) =>
    c.json(
      await repo.versions(
        c.req.param("id")!,
        query(new URL(c.req.url).search, ["target", "generation", "cursor"]),
      ),
    ),
  );
}
