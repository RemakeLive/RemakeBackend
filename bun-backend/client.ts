import { discovery, planResponse } from "./discovery";
import { collection } from "./portable";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  catalogPage,
  catalogToken,
  snapshot,
  changes,
  record,
} from "./contracts";
import {
  installSnapshot,
  completeAbsent,
  observe,
  resolveReview,
  acknowledge,
  apply,
  initial,
  prepare,
  stage,
} from "./client-state";
import { ClientStore } from "./client-store";
function loopback(origin: string) {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    !url.port
  )
    throw Error("Expected isolated loopback origin");
}
export function retryDelay(headers: Headers) {
  const value = headers.get("retry-after");
  if (
    value &&
    /^\+?[0-9]+$/.test(value) &&
    Number(value) >= 1 &&
    Number(value) <= 86400
  )
    return Number(value);
}
export class ResponseError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super("HTTP " + status);
  }
}
export async function request(
  origin: string,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: string,
  maxBytes = (path.startsWith("/api/v2/") ? 32 : 16) * 1024 * 1024,
  noContent = false,
  expectedStatus?: number,
) {
  loopback(origin);
  if (!path.startsWith("/api/") || new URL(origin + path).origin !== origin)
    throw Error("Invalid path");
  const r = await fetch(origin + path, {
    headers,
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (noContent) {
    await r.body?.cancel();
    if (r.status !== 204) throw new ResponseError(r.status);
    return;
  }
  if (
    !r.ok ||
    !r.body ||
    (expectedStatus !== undefined && r.status !== expectedStatus)
  ) {
    await r.body?.cancel();
    throw new ResponseError(
      r.status,
      r.status === 429 ? retryDelay(r.headers) : undefined,
    );
  }
  if (Number(r.headers.get("content-length")) > maxBytes) {
    await r.body.cancel();
    throw Error("Oversized response");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of r.body) {
    if ((size += chunk.length) > maxBytes) throw Error("Oversized response");
    chunks.push(chunk);
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
}
export async function* catalog(
  origin: string,
  query: { q?: string; kind?: string; target?: string; limit?: string } = {},
) {
  const params = new URLSearchParams(query);
  const seen = new Set();
  for (let n = 0; n < 1000; n++) {
    const page = catalogPage.parse(
      await request(origin, "/api/v3/catalog/items?" + params, {}),
    );
    if (page.nextCursor && seen.has(page.nextCursor))
      throw Error("Repeated cursor");
    yield page.items;
    if (!page.nextCursor) return;
    seen.add(page.nextCursor);
    params.set("cursor", catalogToken.parse(page.nextCursor));
  }
  throw Error("Page limit");
}
const decimalEpoch = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((s) => BigInt(s) <= 9223372036854775807n);
type WriteEpoch = {
  origin: string;
  accountId: string;
  writeEpoch: string;
  epochRequired?: boolean;
};
export function isAfter(a: WriteEpoch, b: WriteEpoch) {
  if (a.origin !== b.origin || a.accountId !== b.accountId)
    throw Error("WrongIdentity");
  return (
    BigInt(decimalEpoch.parse(a.writeEpoch)) >
    BigInt(decimalEpoch.parse(b.writeEpoch))
  );
}
export async function client(root: string, origin: string, cookie: string) {
  const headers = { origin, cookie, "content-type": "application/json" };
  const { id } = z
    .object({ id: z.string().min(1) })
    .parse(await request(origin, "/api/v1/me", headers));
  const store = new ClientStore(root, { origin, accountId: id });
  const base = "/api/v2/sync/";
  function current() {
    return store.load() ?? { state: initial(origin, id), generation: null };
  }
  async function operation<T>(fn: () => Promise<T>) {
    const release = store.lock(true);
    if (!release) throw Error("Busy");
    try {
      return await fn();
    } finally {
      release();
    }
  }
  async function point(collection: string, key: string) {
    if (!keyOk(collection, key)) throw Error("Invalid key");
    const path =
      base +
      "collections/" +
      encodeURIComponent(collection) +
      "/" +
      encodeURIComponent(key);
    let remote = null;
    try {
      remote = record.parse(await request(origin, path, headers));
    } catch (e) {
      if (!(e instanceof ResponseError) || e.status !== 404) throw e;
    }
    if (remote && (remote.key !== key || remote.collection !== collection))
      throw Error("WrongIdentity");
    return { collection, key, origin, accountId: id, remote };
  }
  async function epochRequest(
    route: "write-epoch" | "write-barrier" | "require-write-epoch",
  ) {
    const body = await request(
      origin,
      base + route,
      headers,
      route === "write-epoch" ? "GET" : "POST",
      undefined,
      4096,
      false,
      200,
    );
    const value = z
      .strictObject({
        writeEpoch: decimalEpoch,
        epochRequired: z.boolean().optional(),
      })
      .parse(body);
    if (route === "require-write-epoch" && value.epochRequired !== true)
      throw Error("Protocol");
    return { origin, accountId: id, ...value };
  }
  return {
    accountId: id,
    origin,
    library: privateLibrary(origin, headers),
    epoch: () => epochRequest("write-epoch"),
    barrier: () => epochRequest("write-barrier"),
    requireEpoch: () => epochRequest("require-write-epoch"),
    exportV2: async () =>
      validateExport(await request(origin, "/api/v2/me/export", headers), id),
    plan: async () =>
      planResponse.parse(await request(origin, "/api/v1/me/plan", headers)),
    head: async () =>
      z
        .strictObject({ cursor: z.int().nonnegative() })
        .parse(await request(origin, base + "head", headers)).cursor,
    read: async (c: string, k: string) => (await point(c, k)).remote,
    list: async (c: string, after?: string) => {
      if (!collection(c) || (after !== undefined && !keyOk(c, after)))
        throw Error("Invalid collection");
      const path =
        base +
        "collections/" +
        c +
        (after === undefined ? "" : "?after=" + encodeURIComponent(after));
      const page = z
        .strictObject({
          records: z.array(record).max(50),
          nextAfter: z.string().nullable(),
        })
        .parse(await request(origin, path, headers));
      let last = after ?? "";
      for (const r of page.records) {
        if (r.collection !== c || r.key <= last) throw Error("Protocol");
        last = r.key;
      }
      if (
        page.nextAfter !== null &&
        (page.records.length !== 50 || page.nextAfter !== last)
      )
        throw Error("Protocol");
      return page;
    },
    write: async (
      c: string,
      k: string,
      value: unknown,
      revision: number | null,
      fence?: string | WriteEpoch,
    ) => {
      if (
        fence !== undefined &&
        typeof fence !== "string" &&
        (fence.origin !== origin || fence.accountId !== id)
      )
        throw Error("WrongIdentity");
      const epoch = typeof fence === "string" ? fence : fence?.writeEpoch;
      if (fence !== undefined) decimalEpoch.parse(epoch);
      if (
        !keyOk(c, k) ||
        (value === null ? !revision : !valid(c, k, value)) ||
        (revision !== null && (!Number.isSafeInteger(revision) || revision < 1))
      )
        throw Error("Invalid edit");
      if (epoch !== undefined && !/^(0|[1-9][0-9]{0,18})$/.test(epoch))
        throw Error("Invalid epoch");
      const path = base + "collections/" + c + "/" + encodeURIComponent(k);
      const row = record.parse(
        await request(
          origin,
          path,
          {
            ...headers,
            ...(revision === null
              ? { "if-none-match": "*" }
              : { "if-match": '"' + revision + '"' }),
            ...(epoch !== undefined
              ? { "x-workspace-write-epoch": epoch }
              : {}),
          },
          value === null ? "DELETE" : "PUT",
          value === null ? undefined : JSON.stringify(value),
        ),
      );
      if (
        row.key !== k ||
        row.collection !== c ||
        row.revision < (revision ?? 0) ||
        !isDeepStrictEqual(row.value, value)
      )
        throw Error("Protocol");
      return row;
    },
    feed: async (after: number) =>
      changes(after).parse(
        await request(
          origin,
          base + "changes?cursor=" + z.int().nonnegative().parse(after),
          headers,
        ),
      ),
    store,
    rebuild: () =>
      operation(async () => {
        const { state, generation } = current();
        installSnapshot(state, await request(origin, base + "export", headers));
        return store.save(generation, state);
      }),
    review: (collection: string, key: string) =>
      operation(async () => {
        const before = current().state.entries.find(
          (e) => e.collection === collection && e.key === key,
        );
        const intent = (before?.next ?? before?.pending)?.generation;
        const proof = await point(collection, key);
        const { state, generation } = current();
        observe(state, proof);
        if (
          !proof.remote &&
          intent !== undefined &&
          before?.pending?.value === null &&
          before.pending.status === "queued"
        )
          completeAbsent(state, proof, intent);
        store.save(generation, state);
        return { remote: proof.remote, generation: intent };
      }),
    resolve: (
      collection: string,
      key: string,
      revision: number | null,
      intent: number,
      keep: boolean,
    ) =>
      operation(async () => {
        const proof = await point(collection, key);
        const { state, generation } = current();
        resolveReview(state, proof, revision, intent, keep);
        return store.save(generation, state);
      }),
    snapshot: async () =>
      snapshot.parse(await request(origin, base + "export", headers)),
    stage(c: string, k: string, value: unknown) {
      const { state, generation } = current();
      stage(state, c, k, value);
      return store.save(generation, state);
    },
    pull: () =>
      operation(async () => {
        const cursor = current().state.cursor;
        const page = changes(cursor).parse(
          await request(
            origin,
            base + "changes?cursor=" + cursor,
            headers,
          ).catch((err) => {
            if (err instanceof ResponseError && err.status === 410) {
              const { state, generation } = current();
              if (state.cursor === cursor) {
                state.needsRebuild = true;
                store.save(generation, state);
              }
            }
            throw err;
          }),
        );
        const { state, generation } = current();
        if (state.cursor !== cursor) throw Error("ConcurrentChange");
        apply(state, page);
        store.save(generation, state);
        return page;
      }),
    push: (c: string, k: string) =>
      operation(async () => {
        const { state, generation } = current();
        if (state.guarded)
          throw Error("Product decisions require separate authorization");
        const epoch = z
          .strictObject({
            writeEpoch: z.string().regex(/^(0|[1-9]\d{0,18})$/),
            epochRequired: z.boolean(),
          })
          .parse(await request(origin, base + "write-epoch", headers));
        const ticket = prepare(state, c, k);
        store.save(generation, state);
        const path =
          base +
          "collections/" +
          encodeURIComponent(c) +
          "/" +
          encodeURIComponent(k);
        const r = record.parse(
          await request(
            origin,
            path,
            {
              ...headers,
              "x-workspace-write-epoch": epoch.writeEpoch,
              ...(ticket.base
                ? { "if-match": '"' + ticket.base.revision + '"' }
                : { "if-none-match": "*" }),
            },
            ticket.value === null ? "DELETE" : "PUT",
            ticket.value === null ? undefined : JSON.stringify(ticket.value),
          ),
        );
        const latest = current();
        acknowledge(latest.state, ticket, r);
        store.save(latest.generation, latest.state);
        return r;
      }),
  };
}
import {
  capabilities,
  generation,
  plugin,
  version,
  target,
  metadataPath,
  validate,
  type Params,
} from "./page-wire";
const summaryItem = z.strictObject({
  id: plugin,
  metadataPath: z.string(),
  latestStableVersion: version.nullable(),
});
const advisory = z.strictObject({
  severity: z.string(),
  message: z.string(),
  url: z.string().nullable(),
});
const versionItem = z.strictObject({
  version,
  target,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: generation,
  yanked: z.boolean(),
  keyRevoked: z.boolean(),
  publisherApproved: z.boolean(),
  advisory: advisory.nullable(),
});
const summaryPage = z.strictObject({
  generation: generation.nullable(),
  items: z.array(summaryItem).max(50),
  nextCursor: z.string().nullable(),
});
const versionPage = z.strictObject({
  generation,
  id: plugin,
  metadataPath: z.string(),
  items: z.array(versionItem).max(50),
  nextCursor: z.string().nullable(),
});
export class CatalogClient {
  constructor(readonly origin: string) {
    loopback(origin);
  }
  private read(path: string, params: Params = {}) {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
      if (v !== undefined) query.set(k, v);
    return request(
      this.origin,
      path + (query.size ? "?" + query : ""),
      {},
      "GET",
      undefined,
      524288,
    );
  }
  async capabilities() {
    const obj = await this.read("/api/v2/catalog/pagination-capabilities");
    if (
      !obj ||
      Object.keys(obj).length !== Object.keys(capabilities).length ||
      Object.entries(capabilities).some(([key, v]) => obj[key] !== v)
    )
      throw Error("Protocol");
    return capabilities;
  }
  async summaries(params: Params = {}) {
    const prev = validate(params);
    const page = summaryPage.parse(
      await this.read(capabilities.summaryPath, params),
    );
    if (
      (params.generation && page.generation !== params.generation) ||
      (!page.generation && (page.items.length || page.nextCursor !== null))
    )
      throw Error("Protocol");
    let last = prev?.kind === "summary" ? prev.last : "";
    for (const item of page.items) {
      if (
        item.id <= last ||
        item.metadataPath !== metadataPath(page.generation!, item.id)
      )
        throw Error("Protocol");
      last = item.id;
    }
    if (page.nextCursor !== null) {
      const next = validate({
        ...params,
        generation: page.generation!,
        cursor: page.nextCursor,
      });
      if (!page.items.length || next?.kind !== "summary" || next.last !== last)
        throw Error("Protocol");
    }
    return page;
  }
  async versions(id: string, params: Omit<Params, "q"> = {}) {
    const prev = validate(params, id);
    const page = versionPage.parse(
      await this.read(capabilities.versionPagePath.replace("{id}", id), params),
    );
    if (
      (params.generation && params.generation !== page.generation) ||
      page.id !== id ||
      page.metadataPath !== metadataPath(page.generation, id)
    )
      throw Error("Protocol");
    let last =
      prev?.kind === "versions" ? prev.version + "\0" + prev.last_target : "";
    for (const item of page.items) {
      const key = item.version + "\0" + item.target;
      if (
        key <= last ||
        (params.target &&
          item.target !== "any" &&
          item.target !== params.target)
      )
        throw Error("Protocol");
      last = key;
    }
    if (page.nextCursor !== null) {
      const next = validate(
        { ...params, generation: page.generation, cursor: page.nextCursor },
        id,
      );
      if (
        !page.items.length ||
        next?.kind !== "versions" ||
        next.version + "\0" + next.last_target !== last
      )
        throw Error("Protocol");
    }
    return page;
  }
}
import semver from "semver";
import { digest } from "./wire";
import { keyOk, canonical, valid } from "./portable";
const pluginEntry = summaryItem.extend({
  versions: z
    .array(versionItem.extend({ size: z.int().positive() }))
    .min(1)
    .max(10000),
});
const meta = z.strictObject({
  id: z.guid(),
  kind: z.enum(["template", "profile"]),
  slug: z.string().refine((v) => keyOk("rule-templates", v)),
  revision: z.int().positive().max(100),
  title: z.string().refine((v) => !!v.trim() && Buffer.byteLength(v) <= 120),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.literal("published"),
});
const pluginParams = z.strictObject({
  q: z
    .string()
    .refine((q) => Buffer.byteLength(q) <= 100)
    .optional(),
  target: target.optional(),
  after: plugin.optional(),
  generation: z.int().positive().optional(),
});
type Classic = z.infer<typeof pluginParams>;
function checkedPlugin(
  row: z.infer<typeof pluginEntry>,
  gen: number,
  t?: string,
) {
  if (row.metadataPath !== metadataPath(String(gen), row.id))
    throw Error("Protocol");
  const seen = new Set();
  let latest: string | null = null;
  for (const r of row.versions) {
    const key = r.version + "\0" + r.target;
    if (seen.has(key) || (t && r.target !== t && r.target !== "any"))
      throw Error("Protocol");
    seen.add(key);
    if (
      !r.yanked &&
      r.publisherApproved &&
      !r.keyRevoked &&
      !semver.prerelease(r.version) &&
      (!latest || semver.compareBuild(r.version, latest) > 0)
    )
      latest = r.version;
  }
  if (latest !== row.latestStableVersion) throw Error("Protocol");
}
export class PublicCatalog {
  constructor(readonly origin: string) {
    loopback(origin);
  }
  private async read(path: string, params: object = {}) {
    const search = new URLSearchParams();
    for (const [key, v] of Object.entries(params))
      if (v !== undefined) search.set(key, String(v));
    return request(
      this.origin,
      "/api/v2/" + path + (search.size ? "?" + search : ""),
      {},
    );
  }
  async workspaceCapabilities() {
    return discovery.parse(
      await request(
        this.origin,
        "/api/v2/capabilities",
        {},
        "GET",
        undefined,
        65536,
      ),
    );
  }
  async capabilities() {
    return z
      .record(z.string(), z.unknown())
      .parse(await this.read("capabilities"));
  }
  async plugins(params: Classic = {}) {
    const page = z
      .strictObject({
        generation: z.int().positive().nullable(),
        items: z.array(pluginEntry).max(50),
        nextCursor: plugin.nullable(),
      })
      .parse(await this.read("catalog/plugins", pluginParams.parse(params)));
    if (
      (params.generation && page.generation !== params.generation) ||
      (!page.generation && page.items.length) ||
      (page.nextCursor !== null &&
        (page.items.length !== 50 || page.nextCursor !== page.items.at(-1)?.id))
    )
      throw Error("Protocol");
    let last = params.after ?? "";
    for (const item of page.items) {
      if (item.id <= last) throw Error("Protocol");
      checkedPlugin(item, page.generation!, params.target);
      last = item.id;
    }
    return page;
  }
  async plugin(
    id: string,
    params: Pick<Classic, "generation" | "target"> = {},
  ) {
    const result = z
      .strictObject({ generation: z.int().positive(), plugin: pluginEntry })
      .parse(
        await this.read(
          "catalog/plugins/" + plugin.parse(id),
          pluginParams.parse(params),
        ),
      );
    if (
      (params.generation && result.generation !== params.generation) ||
      result.plugin.id !== id
    )
      throw Error("Protocol");
    checkedPlugin(result.plugin, result.generation, params.target);
    return result;
  }
  async documents(
    params: { kind?: "template" | "profile"; q?: string; after?: string } = {},
  ) {
    const filters = z
      .strictObject({
        kind: meta.shape.kind.optional(),
        q: z.string().max(100).optional(),
        after: z.guid().optional(),
      })
      .parse(params);
    const page = z
      .strictObject({
        items: z.array(meta).max(50),
        nextCursor: z.guid().nullable(),
      })
      .parse(await this.read("catalog/documents", filters));
    let last = params.after ?? "";
    for (const item of page.items) {
      if (item.id <= last || (params.kind && item.kind !== params.kind))
        throw Error("Protocol");
      last = item.id;
    }
    if (
      page.nextCursor !== null &&
      (page.items.length !== 50 || page.nextCursor !== last)
    )
      throw Error("Protocol");
    return page;
  }
  async document(id: string, revision?: number) {
    const path =
      "catalog/documents/" +
      z.guid().parse(id) +
      (revision === undefined
        ? ""
        : "/versions/" + z.int().positive().parse(revision));
    const doc = meta
      .extend({ document: z.json() })
      .parse(await this.read(path));
    if (
      id !== doc.id ||
      (revision && doc.revision !== revision) ||
      !valid(
        doc.kind === "template" ? "rule-templates" : "profiles",
        doc.slug,
        doc.document,
      ) ||
      digest(canonical(doc.document)) !== doc.sha256
    )
      throw Error("Protocol");
    return doc;
  }
}
const guid = z.guid().refine((s) => s === s.toLowerCase());
const rev = meta.shape.revision;
const privateMeta = meta.extend({
  id: guid,
  status: z.enum(["draft", "pending", "published", "withdrawn", "rejected"]),
  forkOf: z
    .strictObject({
      documentId: guid.refine(
        (s) => s !== "00000000-0000-0000-0000-000000000000",
      ),
      revision: rev,
    })
    .optional(),
});
const view = privateMeta
  .extend({ document: z.json() })
  .refine(
    (d) =>
      valid(
        d.kind === "template" ? "rule-templates" : "profiles",
        d.slug,
        d.document,
      ) && digest(canonical(d.document)) === d.sha256,
  );
export function validateExport(value: unknown, account: string) {
  const data = z
    .looseObject({
      schemaVersion: z.literal(2),
      account: z.looseObject({
        profile: z.looseObject({ id: z.literal(account) }),
      }),
      workspaceSync: snapshot,
      library: z.strictObject({ items: z.array(view).max(10000) }),
    })
    .parse(value);
  let last = "",
    revision = 0;
  for (const item of data.library.items) {
    if (item.id < last || (item.id === last && item.revision <= revision))
      throw Error("Protocol");
    last = item.id;
    revision = item.revision;
  }
  return data;
}
export function blockers(value: unknown, after?: string) {
  const page = z
    .strictObject({
      cloudRoles: z.array(z.enum(["admin", "moderator"])),
      memberships: z
        .array(
          z.strictObject({
            publisherId: guid,
            namespace: z.string().regex(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/),
            role: z.enum(["owner", "admin", "publisher", "viewer"]),
          }),
        )
        .max(100),
      nextAfter: guid.nullable(),
    })
    .parse(value);
  if (new Set(page.cloudRoles).size !== page.cloudRoles.length)
    throw Error("Protocol");
  let last = guid.optional().parse(after) ?? "";
  for (const m of page.memberships) {
    if (m.publisherId <= last) throw Error("Protocol");
    last = m.publisherId;
  }
  if (
    page.nextAfter &&
    (page.memberships.length !== 100 || page.nextAfter !== last)
  )
    throw Error("Protocol");
  return page;
}
function privateLibrary(origin: string, headers: Record<string, string>) {
  const base = "/api/v2/library/documents",
    path = (id: string) => base + "/" + guid.parse(id),
    history = (id: string) => path(id) + "/versions";
  const version = (id: string, n: number) => history(id) + "/" + rev.parse(n);
  const conditional = (n: number) => ({
    ...headers,
    "if-match": '"' + rev.parse(n) + '"',
  });
  const filters = z.strictObject({
    kind: meta.shape.kind.optional(),
    q: z
      .string()
      .refine((s) => Buffer.byteLength(s) <= 100)
      .optional(),
    after: guid.optional(),
  });
  const ack = z.strictObject({
    id: guid,
    revision: rev,
    status: z.literal("draft"),
  });
  function check(kind: "template" | "profile", document: unknown) {
    const id = z.object({ id: z.string() }).parse(document).id;
    if (
      !valid(
        meta.shape.kind.parse(kind) === "template"
          ? "rule-templates"
          : "profiles",
        id,
        document,
      )
    )
      throw Error("Invalid document");
  }
  return {
    async list(params: z.input<typeof filters> = {}) {
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(filters.parse(params)))
        if (v !== undefined) query.set(k, v);
      const page = z
        .strictObject({
          items: z.array(privateMeta).max(50),
          nextCursor: guid.nullable(),
        })
        .parse(
          await request(
            origin,
            base + (query.size ? "?" + query : ""),
            headers,
          ),
        );
      let last = params.after ?? "";
      for (const item of page.items) {
        if (item.id <= last || (params.kind && item.kind !== params.kind))
          throw Error("Protocol");
        last = item.id;
      }
      if (
        page.nextCursor &&
        (page.items.length !== 50 || page.nextCursor !== last)
      )
        throw Error("Protocol");
      return page;
    },
    async read(id: string, n?: number) {
      const data = view.parse(
        await request(
          origin,
          n === undefined ? path(id) : version(id, n),
          headers,
        ),
      );
      if (data.id !== id || (n !== undefined && data.revision !== n))
        throw Error("Protocol");
      return data;
    },
    async versions(id: string, after?: number) {
      const data = z
        .strictObject({
          items: z.array(privateMeta).max(50),
          nextCursor: rev.nullable(),
        })
        .parse(
          await request(
            origin,
            history(id) +
              (after === undefined ? "" : "?after=" + rev.parse(after)),
            headers,
          ),
        );
      let last = after ?? 0;
      for (const item of data.items) {
        if (
          item.id !== id ||
          item.revision <= last ||
          item.kind !== data.items[0].kind ||
          item.slug !== data.items[0].slug
        )
          throw Error("Protocol");
        last = item.revision;
      }
      if (
        data.nextCursor !== null &&
        (data.items.length !== 50 || data.nextCursor !== last)
      )
        throw Error("Protocol");
      return data;
    },
    async create(kind: "template" | "profile", document: unknown) {
      check(kind, document);
      const data = ack.parse(
        await request(
          origin,
          base,
          headers,
          "POST",
          JSON.stringify({ kind, document }),
        ),
      );
      if (data.revision !== 1) throw Error("Protocol");
      return data;
    },
    async update(
      id: string,
      kind: "template" | "profile",
      document: unknown,
      n: number,
    ) {
      check(kind, document);
      const data = ack.parse(
        await request(
          origin,
          path(id),
          conditional(n),
          "PUT",
          JSON.stringify({ document }),
        ),
      );
      if (data.id !== id || data.revision !== n + 1) throw Error("Protocol");
      return data;
    },
    submit: (id: string, n: number) =>
      request(
        origin,
        version(id, n) + "/submit",
        headers,
        "POST",
        undefined,
        0,
        true,
      ),
    withdraw: (id: string, n: number, reason: string) =>
      request(
        origin,
        version(id, n) + "/withdraw",
        headers,
        "POST",
        JSON.stringify({
          reason: z.string().trim().min(1).max(500).parse(reason),
        }),
        0,
        true,
      ),
    delete: (id: string, n: number) =>
      request(origin, path(id), conditional(n), "DELETE", undefined, 0, true),
  };
}
