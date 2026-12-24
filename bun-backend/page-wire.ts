import { z } from "zod";
import semver from "semver";
import { reject } from "./wire";
import { HttpError } from "./workspace";
export const capabilities = {
  schemaVersion: 1,
  summaryPath: "/api/v2/catalog/plugin-summaries",
  versionPagePath: "/api/v2/catalog/plugins/{id}/version-pages",
  maxItems: 50,
  maxBytes: 524288,
  versionOrder: "ascii-version-target",
};
export const plugin = z.string().regex(/^[a-z][a-z0-9_.-]{1,127}$/);
export const target = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const version = z
  .string()
  .max(128)
  .refine((v) => /^\d/.test(v) && v.trim() === v && !!semver.valid(v));
export const generation = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((v) => BigInt(v) <= 9223372036854775807n);
const fields = {
  generation: z.bigint().positive().max(9223372036854775807n),
  target: target.nullable(),
};
const token = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("summary"),
    ...fields,
    q: z.string().nullable(),
    last: plugin,
  }),
  z.strictObject({
    kind: z.literal("versions"),
    ...fields,
    id: plugin,
    version,
    last_target: target,
  }),
]);
export function encode(data: z.infer<typeof token>) {
  const raw = JSON.stringify(token.parse(data), (_, v) =>
    typeof v === "bigint" ? JSON.rawJSON(String(v)) : v,
  );
  const encoded = Buffer.from(raw).toString("base64url");
  if (encoded.length > 2048) reject();
  return encoded;
}
export function decode(s: string) {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(s)) reject();
  const bytes = Buffer.from(s, "base64url");
  if (bytes.toString("base64url") !== s) reject();
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return token.parse(
      JSON.parse(raw, (k, v, ctx) =>
        k === "generation" && typeof v === "number" ? BigInt(ctx!.source!) : v,
      ),
    );
  } catch {
    return reject();
  }
}
export function metadataPath(gen: string, id: string) {
  if (!plugin.safeParse(id).success) throw new HttpError(503);
  const shard = id.padEnd(4, "_"),
    second = shard.slice(2, 4);
  return (
    "/api/v1/registry/generations/" +
    generation.parse(gen) +
    "/files/index/" +
    (second === ".." ? "" : shard.slice(0, 2) + "/" + second + "/") +
    id +
    ".json"
  );
}
export type Params = {
  generation?: string;
  target?: string;
  cursor?: string;
  q?: string;
};
export function validate(params: Params, id?: string) {
  const g = generation.optional().parse(params.generation);
  const t = target.optional().parse(params.target) ?? null;
  if (id !== undefined) plugin.parse(id);
  if (Buffer.byteLength(params.q ?? "") > 100) reject();
  const p = params.cursor === undefined ? null : decode(params.cursor);
  if (
    p &&
    (String(p.generation) !== g ||
      p.target !== t ||
      (p.kind === "summary"
        ? id !== undefined || p.q !== (params.q ?? null)
        : p.id !== id))
  )
    reject();
  return p;
}
export function advisory(
  severity: string,
  message: string,
  url: string | null = null,
) {
  const text = message.trim();
  if (
    !["low", "moderate", "high", "critical"].includes(severity) ||
    !text ||
    Buffer.byteLength(text) > 1024 ||
    /\p{Cc}/u.test(text)
  )
    reject();
  if (url !== null) {
    const parsed = URL.parse(url);
    if (
      !parsed ||
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      url.includes("#")
    )
      reject();
  }
  return { severity, message: text, url };
}
