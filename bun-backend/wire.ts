import { instantiate } from "./rules.mjs";
import { z } from "zod";
import { createHash } from "node:crypto";
export const rules = instantiate().api;
export const status = {
  invalidRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  expired: 410,
  unsupported: 501,
  offline: 503,
  misconfigured: 503,
  rateLimited: 429,
  quotaExceeded: 507,
  temporaryFailure: 503,
} as const;
export type Code = keyof typeof status;
export class Failure extends Error {
  constructor(public code: Code) {
    super(code);
  }
}
export function reject(code: Code = "invalidRequest"): never {
  throw new Failure(code);
}
export function envelope(code: Code, requestId: string) {
  return {
    code,
    requestId,
    messageKey: "api." + code,
    retryable: ["offline", "rateLimited", "temporaryFailure"].includes(code),
  };
}
export function query(raw: string, allowed: string[]) {
  const out: Record<string, string | undefined> = Object.create(null);
  for (const pair of raw.replace(/^\?/, "").split("&").filter(Boolean)) {
    const [k, ...rest] = pair.split("=");
    const key = decodeURIComponent(k.replaceAll("+", " "));
    if (!allowed.includes(key) || key in out) reject();
    out[key] = decodeURIComponent(rest.join("=").replaceAll("+", " "));
  }
  return out;
}
export function integer(s: string) {
  if (!/^[+-]?\d+$/.test(s)) reject();
  const n = BigInt(s);
  if (BigInt.asIntN(64, n) !== n) reject();
  return n;
}
export function page(raw: string) {
  const { limit, cursor } = query(raw, ["limit", "cursor"]);
  const n = integer(limit ?? "50");
  if (n < 0n || !rules.valid_page_size(n)) reject();
  return { limit: Number(n), cursor };
}
export const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const tag = (owner: string) => digest("cursor-owner:" + owner).slice(0, 16);
export const encode = (data: unknown) =>
  Buffer.from(JSON.stringify(data)).toString("base64url");
function decode(raw: string) {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.toString("base64url") !== raw) reject();
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
}
type Position = { id: string; t: string } | { n: number };
export function cursor(k: string, owner: string, pos: Position) {
  return encode({ v: 1, k, o: tag(owner), t: null, id: null, n: null, ...pos });
}
export function position(
  raw: string,
  k: string,
  owner: string,
  numeric = false,
): Position {
  const w = z
    .strictObject({
      v: z.literal(1),
      k: z.literal(k),
      o: z.literal(tag(owner)),
      t: z.iso.datetime({ offset: true }).nullish(),
      id: z.guid().nullish(),
      n: z.int().positive().nullish(),
    })
    .parse(decode(raw));
  if (numeric && w.n && w.t == null && w.id == null) return { n: w.n };
  if (!numeric && w.id && w.t && w.n == null) return { id: w.id, t: w.t };
  reject();
}
export const catalogCursor = (s: string) =>
  z
    .object({
      v: z.literal(1),
      gen: z.int().nullish(),
      q: z.string().nullish(),
      kind: z.string().nullish(),
      target: z.string().nullish(),
      rank: z.int().min(0).max(255),
      id: z.string(),
    })
    .parse(decode(s));
export function kinds(kind?: string) {
  const all = ["plugin", "profile", "template", "overlay"];
  if (!kind) return all;
  if (!all.includes(kind)) reject();
  return [kind];
}
export function localized(value: unknown, max: number) {
  if (value && typeof value === "object") {
    const map = value as Record<string, unknown>;
    value = ["en", ...Object.keys(map).sort()]
      .map((k) => map[k])
      .find((v) => typeof v === "string");
  }
  if (typeof value === "string" && value.trim())
    return [...value.trim()].slice(0, max).join("");
}

export function fits(used: number, incoming: number, ceiling: number): boolean {
  if (
    ![used, incoming, ceiling].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return false;
  return rules.fits(BigInt(used), BigInt(incoming), BigInt(ceiling)) === true;
}
