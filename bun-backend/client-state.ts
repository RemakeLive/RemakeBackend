import { z } from "zod";
import { isDeepStrictEqual as same } from "node:util";
import { record, changes, snapshot } from "./contracts";
import { digest } from "./wire";
import { keyOk, valid, canonical } from "./portable";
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
  receipt: decision
    .extend({
      generation: positive,
      editDigest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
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
    needsRebuild: z.boolean().optional(),
    bootstrapComplete: z.boolean().optional(),
    entries: z.array(entry).max(1000),
  })
  .refine((s) => {
    const seen = new Set();
    const totals = [0, 0, 0, 0];
    for (const e of s.entries) {
      const { collection: c, key: k, pending: p, next: n } = e,
        id = JSON.stringify([c, k]);
      if (!keyOk(c, k) || seen.has(id)) return false;
      seen.add(id);
      if (!e.remote && !p) return false;
      if (e.receipt) {
        const latest = n ?? p;
        if (e.receipt.generation > s.generation) return false;
        if (
          latest?.decision &&
          (latest.generation !== e.receipt.generation ||
            latest.decision.sourceGeneration !== e.receipt.sourceGeneration ||
            latest.decision.decisionDigest !== e.receipt.decisionDigest ||
            digest(canonical(latest.value)) !== e.receipt.editDigest)
        )
          return false;
      }
      for (const [index, v] of [
        e.remote?.value,
        p?.value,
        p?.base?.value,
        n?.value,
      ].entries()) {
        if (
          v != null &&
          (totals[index] += Buffer.byteLength(JSON.stringify(v))) > 8388608
        )
          return false;
      }
      if (n && (!p || p.status === "queued" || p.generation >= n.generation))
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
  const copy = structuredClone(s);
  const e = find(copy, c, k);
  if (
    d &&
    d.sourceGeneration <=
      (e.next?.decision ?? e.pending?.decision)?.sourceGeneration!
  )
    throw Error("Stale decision");
  if (d) {
    if (e.receipt && d.sourceGeneration <= e.receipt.sourceGeneration)
      throw Error("Stale decision");
    e.receipt = {
      ...d,
      generation: next.generation,
      editDigest: digest(canonical(next.value)),
    };
  }
  copy.generation++;
  if (e.pending?.status === "unconfirmed" || e.next) e.next = next;
  else
    e.pending = {
      ...next,
      collection: c,
      key: k,
      base: e.pending ? e.pending.base : e.remote,
      status: e.pending?.status === "conflict" ? "conflict" : "queued",
    };
  Object.assign(s, stateSchema.parse(copy));
  return s.generation;
}
export function prepare(
  s: State,
  c: string,
  k: string,
  fence?: z.infer<typeof epoch>,
) {
  if (s.needsRebuild) throw Error("NeedsRebuild");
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
  if (s.needsRebuild) throw Error("NeedsRebuild");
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
  if (s.needsRebuild) return [];
  return s.entries.flatMap((e) => (!e.pending && e.remote ? [e.remote] : []));
}
type Read = {
  origin: string;
  accountId: string;
  collection: string;
  key: string;
  remote: z.infer<typeof record> | null;
};
function reviewed(s: State, r: Read) {
  if (s.origin !== r.origin || s.accountId !== r.accountId)
    throw Error("WrongIdentity");
  if (s.needsRebuild) throw Error("NeedsRebuild");
  if (!keyOk(r.collection, r.key)) throw Error("Invalid key");
  const e = s.entries.find(
    (e) => e.collection === r.collection && e.key === r.key,
  );
  const remote = record.nullable().parse(r.remote);
  if (remote && (remote.collection !== r.collection || remote.key !== r.key))
    throw Error("WrongIdentity");
  if (
    e?.remote &&
    (!remote ||
      remote.revision < e.remote.revision ||
      (remote.revision === e.remote.revision && !same(e.remote, remote)))
  )
    throw Error("StaleReview");
  return e;
}
export function observe(s: State, r: Read) {
  const copy = structuredClone(s);
  reviewed(copy, r);
  if (!r.remote) return;
  const e = find(copy, r.collection, r.key);
  e.remote = r.remote;
  if (e.pending?.status === "queued" && !same(e.pending.base, e.remote)) {
    if (!copy.guarded && same(e.remote.value, e.pending.value))
      delete e.pending;
    else e.pending.status = "conflict";
  }
  Object.assign(s, stateSchema.parse(copy));
}
export function completeAbsent(s: State, r: Read, generation: number) {
  const e = reviewed(s, r);
  if (
    s.guarded ||
    r.remote ||
    e?.pending?.generation !== generation ||
    !e?.pending ||
    e.pending.status !== "queued" ||
    e.pending.value !== null ||
    e.pending.base ||
    e.next
  )
    throw Error("StaleReview");
  s.entries.splice(s.entries.indexOf(e), 1);
}
export function resolveReview(
  s: State,
  r: Read,
  expected: number | null,
  generation: number,
  keep: boolean,
) {
  const copy = structuredClone(s),
    e = reviewed(copy, r),
    intent = e?.next ?? e?.pending;
  if (
    s.guarded ||
    !e?.pending ||
    !intent ||
    intent.generation !== generation ||
    (r.remote?.revision ?? null) !== expected ||
    e.pending.status === "queued"
  )
    throw Error("StaleReview");
  e.remote = r.remote;
  delete e.next;
  delete e.pending;
  if (keep) {
    e.pending = {
      collection: r.collection,
      key: r.key,
      value: intent.value,
      generation: ++copy.generation,
      status: "queued",
      base: r.remote,
    };
  } else if (!r.remote) copy.entries.splice(copy.entries.indexOf(e), 1);
  Object.assign(s, stateSchema.parse(copy));
}
export function installSnapshot(s: State, input: unknown) {
  const page = snapshot.parse(input);
  if (page.cursor < s.cursor) throw Error("StaleReview");
  const copy = structuredClone(s);
  const known = new Map(
    page.records.map((r) => [JSON.stringify([r.collection, r.key]), r]),
  );
  for (const e of copy.entries) {
    if (!e.remote) continue;
    const r = known.get(JSON.stringify([e.collection, e.key]));
    if (
      !r ||
      r.revision < e.remote.revision ||
      (r.revision === e.remote.revision && !same(r, e.remote))
    )
      throw Error("StaleReview");
  }
  for (const r of page.records) {
    const e = find(copy, r.collection, r.key);
    e.remote = r;
    if (e.pending?.status === "queued" && !same(e.pending.base, r)) {
      if (!copy.guarded && same(e.pending.value, r.value)) delete e.pending;
      else e.pending.status = "conflict";
    }
  }
  copy.cursor = page.cursor;
  copy.needsRebuild = false;
  copy.bootstrapComplete = true;
  Object.assign(s, stateSchema.parse(copy));
}
export function markConflict(s: State, t: Ticket) {
  const e = s.entries.find(
    (e) => e.collection === t.collection && e.key === t.key,
  );
  if (
    !e?.pending ||
    t.status !== "unconfirmed" ||
    !same(e.pending, t) ||
    t.epoch
  )
    throw Error("StaleReview");
  e.pending.status = "conflict";
}
export function importLegacy(
  s: State,
  legacy: {
    origin: string;
    account: string;
    entries: Map<string, { pending?: { edit: unknown } }>;
  },
) {
  if (legacy.origin !== s.origin || legacy.account !== s.accountId)
    throw Error("WrongIdentity");
  if (s.guarded || s.bootstrapComplete || s.cursor)
    throw Error("Cutover unavailable");
  const copy = structuredClone(s);
  let count = 0;
  for (const [key, { pending }] of legacy.entries) {
    if (!pending) continue;
    const c = "plugin-selections",
      e = find(copy, c, key);
    if (e.remote || e.next || (e.pending && e.pending.status !== "queued"))
      throw Error("Existing conflict");
    const old = e.pending;
    e.pending = {
      collection: c,
      key,
      base: null,
      value: z.json().parse(pending.edit),
      generation: ++copy.generation,
      status: old ? "conflict" : "queued",
    };
    if (old) e.next = { value: old.value, generation: ++copy.generation };
    count++;
  }
  Object.assign(s, stateSchema.parse(copy));
  return count;
}

export function stageDecision(
  s: State,
  c: string,
  k: string,
  value: unknown,
  sourceGeneration: number,
  decisionDigest: string,
) {
  const d = decision.parse({ sourceGeneration, decisionDigest });
  const receipt = s.entries.find(
    (e) => e.collection === c && e.key === k,
  )?.receipt;
  if (receipt && sourceGeneration <= receipt.sourceGeneration) {
    if (
      sourceGeneration !== receipt.sourceGeneration ||
      decisionDigest !== receipt.decisionDigest ||
      digest(canonical(value)) !== receipt.editDigest
    )
      throw Error("Stale decision");
    return { generation: receipt.generation, staged: false };
  }
  return { generation: stage(s, c, k, value, d), staged: true };
}
function decisionProof(
  s: State,
  c: string,
  k: string,
  status: "queued" | "unconfirmed",
) {
  const e = s.entries.find((e) => e.collection === c && e.key === k);
  if (!e?.receipt || e.pending?.status !== status) return;
  const edit = e.next ?? e.pending;
  if (
    !edit.decision ||
    edit.generation !== e.receipt.generation ||
    digest(canonical(edit.value)) !== e.receipt.editDigest
  )
    return;
  return structuredClone({
    origin: s.origin,
    accountId: s.accountId,
    collection: c,
    key: k,
    ...e.receipt,
    value: edit.value,
  });
}
export const recoveryProof = (s: State, c: string, k: string) =>
  decisionProof(s, c, k, "unconfirmed");
export const queuedProof = (s: State, c: string, k: string) =>
  decisionProof(s, c, k, "queued");
type Proof = NonNullable<ReturnType<typeof decisionProof>>;
export function verifyRecovery(s: State, p: Proof) {
  if (!same(p, recoveryProof(s, p.collection, p.key)))
    throw Error("Stale decision");
}
export function prepareDecision(
  s: State,
  p: Proof,
  fence?: z.infer<typeof epoch>,
) {
  if (!same(p, queuedProof(s, p.collection, p.key)))
    throw Error("Stale decision");
  return prepare(s, p.collection, p.key, fence);
}
