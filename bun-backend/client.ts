import { z } from "zod";
import {
  catalogPage,
  catalogToken,
  snapshot,
  changes,
  record,
} from "./contracts";
import { acknowledge, apply, initial, prepare, stage } from "./client-state";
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
async function request(
  origin: string,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: string,
  maxBytes = 16 * 1024 * 1024,
) {
  loopback(origin);
  const r = await fetch(origin + path, {
    headers,
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok || !r.body) {
    await r.body?.cancel();
    throw Error("HTTP " + r.status);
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
  return {
    store,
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
          await request(origin, base + "changes?cursor=" + cursor, headers),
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
