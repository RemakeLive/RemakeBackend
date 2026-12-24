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
    if ((size += chunk.length) > 16 * 1024 * 1024)
      throw Error("Oversized response");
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
