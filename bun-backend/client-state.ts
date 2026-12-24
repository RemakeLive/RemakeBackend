import { z } from "zod";
import { isDeepStrictEqual as same } from "node:util";
import { record, changes } from "./contracts";
import { keyOk, valid } from "./portable";
const positive = z.int().positive();
const epoch = z.strictObject({
  origin: z.string(),
  accountId: z.string(),
  writeEpoch: z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .refine((v) => BigInt(v) <= 9223372036854775807n),
  epochRequired: z.boolean(),
});
const decision = z.strictObject({
  sourceGeneration: positive,
  decisionDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const edit = z.strictObject({
  value: z.json(),
  generation: positive,
  decision: decision.optional(),
});
const ticket = edit.extend({
  collection: z.string(),
  key: z.string(),
  base: record.nullable(),
  status: z.enum(["queued", "unconfirmed", "conflict"]),
  epoch: epoch.optional(),
});
const entry = z.strictObject({
  collection: z.string(),
  key: z.string(),
  remote: record.nullable(),
  pending: ticket.optional(),
  next: edit.optional(),
});
export const stateSchema = z
  .strictObject({
    origin: z.string().refine((s) => {
      const u = URL.parse(s);
      return (
        u?.origin === s &&
        (u.protocol === "https:" ||
          (u.protocol === "http:" && u.hostname === "127.0.0.1"))
      );
    }),
    accountId: z.string().min(1).max(256),
    cursor: z.int().nonnegative(),
    generation: z.int().nonnegative(),
    guarded: z.boolean(),
    entries: z.array(entry).max(10000),
  })
  .refine((s) => {
    const seen = new Set();
    for (const e of s.entries) {
      const { collection: c, key: k, pending: p, next: n } = e,
        id = JSON.stringify([c, k]);
      if (!keyOk(c, k) || seen.has(id)) return false;
      seen.add(id);
      if (
        n &&
        (!p || p.status !== "unconfirmed" || p.generation >= n.generation)
      )
        return false;
      if (
        [p, e.remote, p?.base].some(
          (r) => r && (r.collection !== c || r.key !== k),
        )
      )
        return false;
      if (
        [p, n].some(
          (v) =>
            v &&
            (v.generation > s.generation ||
              (v.value !== null && !valid(c, k, v.value))),
        )
      )
        return false;
      if (
        p?.epoch &&
        (p.epoch.origin !== s.origin ||
          p.epoch.accountId !== s.accountId ||
          p.status !== "unconfirmed" ||
          !p.decision)
      )
        return false;
    }
    return true;
  });
export type State = z.infer<typeof stateSchema>;
export type Ticket = z.infer<typeof ticket>;
type Entry = z.infer<typeof entry>;
export function initial(origin: string, accountId: string) {
  return stateSchema.parse({
    origin,
    accountId,
    cursor: 0,
    generation: 0,
    entries: [],
    guarded: false,
  });
}
function find(s: State, c: string, k: string): Entry {
  let e = s.entries.find((r) => r.collection === c && r.key === k);
  if (!e) {
    e = { collection: c, key: k, remote: null };
    s.entries.push(e);
  }
  return e;
}
export function stage(
  s: State,
  c: string,
  k: string,
  value: unknown,
  d?: z.infer<typeof decision>,
) {
  if (
    !keyOk(c, k) ||
    (value !== null && !valid(c, k, value)) ||
    (s.guarded && !d)
  )
    throw Error("Invalid edit");
  const next = edit.parse({
    value,
    generation: s.generation + 1,
    ...(d && { decision: d }),
  });
  const e = find(s, c, k);
  if (
    d &&
    d.sourceGeneration <=
      (e.next?.decision ?? e.pending?.decision)?.sourceGeneration!
  )
    throw Error("Stale decision");
  s.generation++;
  if (e.pending?.status === "unconfirmed") e.next = next;
  else
    e.pending = {
      ...next,
      collection: c,
      key: k,
      base: e.pending ? e.pending.base : e.remote,
      status: e.pending?.status === "conflict" ? "conflict" : "queued",
    };
  return s.generation;
}
export function prepare(
  s: State,
  c: string,
  k: string,
  fence?: z.infer<typeof epoch>,
) {
  const e = s.entries.find((r) => r.collection === c && r.key === k),
    p = e?.pending;
  if (
    !p ||
    (p.value === null && !p.base) ||
    p.status !== "queued" ||
    !same(p.base, e?.remote) ||
    (s.guarded && (!fence || !p.decision))
  )
    throw Error("Unresolved edit");
  if (fence) {
    if (
      !p.decision ||
      fence.origin !== s.origin ||
      fence.accountId !== s.accountId
    )
      throw Error("WrongIdentity");
    p.epoch = epoch.parse(fence);
  }
  p.status = "unconfirmed";
  return structuredClone(p);
}
export function apply(s: State, input: unknown) {
  const page = changes(s.cursor).parse(input);
  const copy = structuredClone(s);
  for (const r of page.changes) {
    const e = find(copy, r.collection, r.key);
    if (!e.remote || r.revision > e.remote.revision) e.remote = r;
    else if (r.revision === e.remote.revision && !same(r, e.remote))
      throw Error("Revision mismatch");
    if (e.pending?.status === "queued" && !same(e.pending.base, e.remote)) {
      if (!copy.guarded && same(e.pending.value, e.remote?.value))
        delete e.pending;
      else e.pending.status = "conflict";
    }
  }
  copy.cursor = page.cursor;
  Object.assign(s, stateSchema.parse(copy));
}
export function acknowledge(s: State, t: Ticket, input: unknown) {
  const r = record.parse(input);
  const e = s.entries.find(
    (e) => e.collection === r.collection && e.key === r.key,
  );
  if (
    !e ||
    t.status !== "unconfirmed" ||
    !same(e.pending, t) ||
    !same(r.value, t.value) ||
    r.revision < (t.base?.revision ?? 0) ||
    (e.remote && e.remote.revision === r.revision && !same(e.remote, r))
  )
    throw Error("Invalid acknowledgement");
  if (!e.remote || e.remote.revision <= r.revision) e.remote = r;
  delete e.pending;
  if (e.next) {
    e.pending = {
      ...e.next,
      collection: r.collection,
      key: r.key,
      base: r,
      status: "queued",
    };
    delete e.next;
  }
}
export function readyRemote(s: State) {
  return s.entries.flatMap((e) => (!e.pending && e.remote ? [e.remote] : []));
}
