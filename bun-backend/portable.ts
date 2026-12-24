import { z } from "zod";
import semver from "semver";
import { reject } from "./wire";
export const collections = [
  "plugin-selections",
  "rule-templates",
  "profiles",
  "plugin-settings",
  "preferences",
];
export const collection = (s: string) =>
  collections.includes(s) || s === "variables";
const id = /^[a-z0-9][a-z0-9_.-]{1,63}$/;
export function keyOk(c: string, k: string) {
  switch (c) {
    case "variables":
      return /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k);
    case "preferences":
      return k === "desktop";
    case "profiles":
    case "rule-templates":
      return id.test(k);
    case "plugin-selections":
    case "plugin-settings":
      return (
        k.length <= 128 &&
        (/^[a-z][a-z0-9_.-]+$/.test(k) ||
          /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/.test(k))
      );
    default:
      return false;
  }
}
function sensitive(key: string) {
  return /(?:password|token|secret)$|^(?:passwd|apikey|authorization|cookie|setcookie|privatekey|signingkey|credentials?)$/.test(
    key.replace(/[^a-z0-9]/gi, "").toLowerCase(),
  );
}
const ref = z.strictObject({
  secretRef: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
});
export function safe(value: unknown) {
  let budget = 8192;
  function visit(v: unknown, d: number): boolean {
    if (d > 24 || --budget < 0) return false;
    if (typeof v === "number")
      return (
        Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))
      );
    if (typeof v === "string") {
      if (
        Buffer.byteLength(v) > 8192 ||
        v.includes("\0") ||
        /^(-----BEGIN |Bearer )/.test(v)
      )
        return false;
      const url = URL.parse(v);
      if (
        url &&
        (url.username ||
          url.password ||
          [...url.searchParams.keys()].some(sensitive))
      )
        return false;
      if (/^\s*[{[]/.test(v)) {
        let nested;
        try {
          nested = JSON.parse(v);
        } catch {
          return true;
        }
        return visit(nested, d + 1);
      }
    }
    if (v && typeof v === "object") {
      const entries = Object.entries(v);
      return (
        entries.length <= 256 &&
        entries.every(
          ([k, x]) =>
            Buffer.byteLength(k) <= 128 &&
            ![
              "registryUrl",
              "registryOrigin",
              "rootKeys",
              "registrySources",
              "__proto__",
              "constructor",
              "prototype",
            ].includes(k) &&
            (!sensitive(k) ||
              ref.safeParse(x).success ||
              (typeof x === "string" &&
                /^\{\{ globals\.[a-zA-Z0-9._-]{1,128} \}\}$/.test(x.trim()))) &&
            visit(x, d + 1),
        )
      );
    }
    return true;
  }
  return visit(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= 262144;
}
const text = (n: number, empty = false) =>
  z.string().refine((s) => Buffer.byteLength(s) <= n && (empty || !!s.trim()));
const localized = (n: number) =>
  z.union([
    text(n),
    z.strictObject({ default: text(n), i18key: text(128).optional() }),
  ]);
const map = z.record(z.string(), z.unknown());
const filter = z.strictObject({
  path: text(200),
  operator: z.enum([
    "gte",
    "gt",
    "lte",
    "lt",
    "eq",
    "neq",
    "contains",
    "starts-with",
    "not-starts-with",
    "in",
    "is-true",
    "is-false",
  ]),
  value: text(500, true).optional(),
  values: z.array(text(500, true)).max(64).optional(),
  quantifier: z.enum(["any", "all"]).optional(),
  as: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/)
    .refine((s) => !["match", "event", "globals", "data", "user"].includes(s))
    .optional(),
});
const event = z.strictObject({
  name: text(80),
  trigger: text(128),
  enabled: z.boolean().optional(),
  cooldownMs: z.int().min(0).max(86400000).optional(),
  cooldownScope: z.enum(["global", "user"]).optional(),
  runMode: z.enum(["all", "random"]).optional(),
  matchMode: z.enum(["and", "or"]).optional(),
  filters: z.array(filter).max(12).optional(),
  anyOf: z.array(z.array(filter).min(1).max(12)).max(4).optional(),
});
const template = z.strictObject({
  templateVersion: z.literal(1),
  id: z.string().regex(id),
  title: localized(120),
  description: z.union([text(500, true), localized(500)]).optional(),
  icon: text(32).optional(),
  params: map.optional(),
  actions: z
    .array(
      z.strictObject({
        name: text(80),
        typeId: text(128),
        enabled: z.boolean().optional(),
        config: map,
      }),
    )
    .min(1)
    .max(8),
  event,
});
const profile = z.strictObject({
  profileVersion: z.literal(1),
  id: z.string().regex(id),
  name: text(120),
  description: text(500, true).optional(),
  params: map.optional(),
  templates: z
    .array(z.strictObject({ template, params: map.optional() }))
    .min(1)
    .max(32),
});
const schemaVersion = z.literal(1);
const preferences = z.strictObject({
  schemaVersion,
  theme: z.enum(["system", "light", "dark"]).optional(),
  locale: z
    .string()
    .regex(/^[a-zA-Z0-9-]{2,35}$/)
    .optional(),
  reducedMotion: z.boolean().optional(),
  updateChannel: z.enum(["stable", "beta"]).optional(),
});
const variable = z.strictObject({
  schemaVersion,
  name: z.string(),
  type: z.enum(["number", "text", "boolean", "list"]),
  value: z.unknown(),
});
const types = {
  number: z.number(),
  text: text(4096, true),
  boolean: z.boolean(),
  list: z.array(z.string().refine((s) => [...s].length <= 256)).max(100),
};
export function valid(c: string, k: string, v: unknown) {
  if (!keyOk(c, k) || !safe(v)) return false;
  switch (c) {
    case "variables": {
      const r = variable.safeParse(v);
      return (
        r.success &&
        r.data.name === k &&
        types[r.data.type].safeParse(r.data.value).success
      );
    }
    case "preferences":
      return preferences.safeParse(v).success;
    case "rule-templates":
      return template.safeParse(v).data?.id === k;
    case "profiles":
      return profile.safeParse(v).data?.id === k;
    case "plugin-settings":
      return z
        .strictObject({ schemaVersion, pluginId: z.literal(k), settings: map })
        .safeParse(v).success;
    case "plugin-selections":
      return z
        .strictObject({
          schemaVersion,
          pluginId: z.literal(k),
          enabled: z.boolean(),
          version: text(128).refine(
            (s) => /^\d/.test(s) && s === s.trim() && !!semver.valid(s),
          ),
        })
        .safeParse(v).success;
    default:
      return false;
  }
}
export function canonical(v: unknown) {
  if (!safe(v)) reject();
  return JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );
}
