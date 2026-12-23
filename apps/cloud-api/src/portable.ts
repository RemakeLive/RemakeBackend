// Port of crates/cloud-contracts/src/portable.rs validation for workspace
// records. Byte lengths count UTF-8 bytes, like Rust `str::len`.

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const COLLECTIONS = [
  "plugin-selections",
  "rule-templates",
  "profiles",
  "plugin-settings",
  "preferences",
] as const;
export const OPTIONAL_COLLECTIONS = ["variables"] as const;

const enc = new TextEncoder();
const blen = (s: string) => enc.encode(s).length;
type V = unknown;

export const isCollection = (c: string) =>
  (COLLECTIONS as readonly string[]).includes(c) || (OPTIONAL_COLLECTIONS as readonly string[]).includes(c);

export function validId(id: string): boolean {
  return (
    id.length >= 2 && id.length <= 64 &&
    /^[a-z0-9._-]+$/.test(id) &&
    id[0] !== "." && id[0] !== "-" && id[0] !== "_" && /[a-z0-9]/.test(id[0]!)
  );
}

function validPluginId(id: string): boolean {
  const legacy =
    id.length <= 128 && id.includes(".") &&
    id.split(".").every((p) => p.length > 0 && /^[a-z0-9_-]+$/.test(p));
  const manifest =
    id.length >= 2 && id.length <= 128 && /^[a-z]/.test(id) && /^[a-z0-9._-]+$/.test(id.slice(1));
  return legacy || manifest;
}

export function validVariableName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name) && blen(name) <= 64;
}

export function validKey(collection: string, key: string): boolean {
  switch (collection) {
    case "plugin-selections":
    case "plugin-settings":
      return validPluginId(key);
    case "rule-templates":
    case "profiles":
      return validId(key);
    case "preferences":
      return key === "desktop";
    case "variables":
      return validVariableName(key);
    default:
      return false;
  }
}

const isObj = (v: V): v is Record<string, V> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: V, keys: string[]) => isObj(v) && Object.keys(v).every((k) => keys.includes(k));
const text = (v: V, min: number, max: number) =>
  typeof v === "string" && blen(v) >= min && blen(v) <= max && (min === 0 || v.trim().length > 0);
const localized = (v: V, max: number) =>
  text(v, 1, max) ||
  (onlyKeys(v, ["default", "i18key"]) && isObj(v) && text(v.default, 1, max) &&
    (v.i18key === undefined || text(v.i18key, 1, 128)));
const optional = (v: Record<string, V>, key: string, f: (x: V) => boolean) =>
  v[key] === undefined || f(v[key]);

const SENSITIVE = new Set([
  "password", "passwd", "token", "accesstoken", "refreshtoken", "apikey", "secret",
  "clientsecret", "authorization", "cookie", "setcookie", "privatekey", "signingkey",
  "credential", "credentials", "authsecret",
]);
const sensitive = (key: string): boolean => {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE.has(k) || k.endsWith("password") || k.endsWith("token") || k.endsWith("secret");
};
const identifier = (s: string) => s.length > 0 && s.length <= 128 && /^[A-Za-z0-9._-]+$/.test(s);
const reference = (v: V): boolean =>
  (onlyKeys(v, ["secretRef"]) && isObj(v) && typeof v.secretRef === "string" && identifier(v.secretRef)) ||
  (typeof v === "string" && v.startsWith("{{ globals.") && v.endsWith(" }}") &&
    identifier(v.slice("{{ globals.".length, -" }}".length)));

function safeTree(value: V, depth: number, budget: { n: number }): boolean {
  if (depth > 24 || budget.n === 0) return false;
  budget.n -= 1;
  if (Array.isArray(value)) {
    return value.length <= 256 && value.every((v) => safeTree(v, depth + 1, budget));
  }
  if (isObj(value)) {
    return Object.keys(value).length <= 256 &&
      Object.entries(value).every(([key, v]) =>
        blen(key) <= 128 &&
        !["registryUrl", "registryOrigin", "rootKeys", "registrySources"].includes(key) &&
        (!sensitive(key) || reference(v)) &&
        safeTree(v, depth + 1, budget));
  }
  if (typeof value === "string") {
    if (blen(value) > 8192 || value.includes("\0")) return false;
    try {
      const url = new URL(value);
      if (url.username || url.password) return false;
      for (const k of url.searchParams.keys()) if (sensitive(k)) return false;
    } catch { /* not a URL */ }
    if (value.startsWith("-----BEGIN ") || value.startsWith("Bearer ")) return false;
    try {
      const nested: V = JSON.parse(value);
      if (Array.isArray(nested) || isObj(nested)) return safeTree(nested, depth + 1, budget);
    } catch { /* plain string */ }
    return true;
  }
  return true;
}

export const safe = (value: V): boolean =>
  blen(JSON.stringify(value) ?? "") <= MAX_DOCUMENT_BYTES && safeTree(value, 0, { n: 8192 });

const eventFilter = (f: V): boolean =>
  onlyKeys(f, ["path", "operator", "value", "values", "quantifier", "as"]) && isObj(f) &&
  text(f.path, 1, 200) &&
  ["gte", "gt", "lte", "lt", "eq", "neq", "contains", "starts-with", "not-starts-with", "in", "is-true", "is-false"].includes(f.operator as string) &&
  optional(f, "value", (v) => text(v, 0, 500)) &&
  optional(f, "values", (v) => Array.isArray(v) && v.length <= 64 && v.every((x) => text(x, 0, 500))) &&
  optional(f, "quantifier", (v) => v === "any" || v === "all") &&
  optional(f, "as", (v) => typeof v === "string" && v.length >= 1 && v.length <= 32 &&
    /^[A-Za-z][A-Za-z0-9_]*$/.test(v) && !["match", "event", "globals", "data", "user"].includes(v));

const eventShape = (doc: V): boolean =>
  onlyKeys(doc, ["name", "enabled", "trigger", "filters", "cooldownMs", "cooldownScope", "runMode", "matchMode", "anyOf"]) &&
  isObj(doc) && text(doc.name, 1, 80) &&
  optional(doc, "enabled", (v) => typeof v === "boolean") &&
  optional(doc, "cooldownMs", (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 86_400_000) &&
  optional(doc, "cooldownScope", (v) => v === "global" || v === "user") &&
  optional(doc, "runMode", (v) => v === "all" || v === "random") &&
  optional(doc, "matchMode", (v) => v === "and" || v === "or") &&
  optional(doc, "filters", (v) => Array.isArray(v) && v.length <= 12 && v.every(eventFilter)) &&
  optional(doc, "anyOf", (v) => Array.isArray(v) && v.length <= 4 &&
    v.every((g) => Array.isArray(g) && g.length > 0 && g.every(eventFilter) && g.every((x) => !Array.isArray(x))));

function templateShape(doc: V): boolean {
  return onlyKeys(doc, ["templateVersion", "id", "title", "description", "icon", "params", "actions", "event"]) &&
    isObj(doc) && doc.templateVersion === 1 &&
    typeof doc.id === "string" && validId(doc.id) &&
    localized(doc.title, 120) &&
    optional(doc, "description", (v) => text(v, 0, 500) || localized(v, 500)) &&
    optional(doc, "icon", (v) => text(v, 1, 32)) &&
    optional(doc, "params", isObj) &&
    Array.isArray(doc.actions) && doc.actions.length >= 1 && doc.actions.length <= 8 &&
    doc.actions.every((a) => onlyKeys(a, ["name", "typeId", "enabled", "config"]) && isObj(a) &&
      text(a.name, 1, 80) && text(a.typeId, 1, 128) &&
      optional(a, "enabled", (v) => typeof v === "boolean") && isObj(a.config)) &&
    eventShape(doc.event);
}

function profileShape(doc: V): boolean {
  return onlyKeys(doc, ["profileVersion", "id", "name", "description", "params", "templates"]) &&
    isObj(doc) && doc.profileVersion === 1 &&
    typeof doc.id === "string" && validId(doc.id) &&
    text(doc.name, 1, 120) &&
    optional(doc, "description", (v) => text(v, 0, 500)) &&
    optional(doc, "params", isObj) &&
    Array.isArray(doc.templates) && doc.templates.length >= 1 && doc.templates.length <= 32 &&
    doc.templates.every((e) => onlyKeys(e, ["template", "params"]) && isObj(e) &&
      templateShape(e.template) && optional(e, "params", isObj));
}

const VARIABLE_TYPES = ["text", "number", "boolean", "list"];
function variableValue(kind: V, value: V): boolean {
  switch (kind) {
    case "text": return typeof value === "string" && blen(value) <= 4096;
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "list": return Array.isArray(value) && value.length <= 100 &&
      value.every((x) => typeof x === "string" && [...x].length <= 256);
    default: return false;
  }
}
function variableShape(key: string, value: V): boolean {
  return onlyKeys(value, ["schemaVersion", "name", "type", "value"]) && isObj(value) &&
    Object.keys(value).length === 4 && value.schemaVersion === 1 && value.name === key &&
    validVariableName(key) && VARIABLE_TYPES.includes(value.type as string) &&
    variableValue(value.type, value.value);
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
function pluginSelection(key: string, value: V): boolean {
  return onlyKeys(value, ["schemaVersion", "pluginId", "version", "enabled"]) && isObj(value) &&
    value.schemaVersion === 1 && value.pluginId === key && typeof value.enabled === "boolean" &&
    typeof value.version === "string" && value.version.length <= 128 && SEMVER.test(value.version);
}

export function validate(collection: string, key: string, value: V): boolean {
  if (!validKey(collection, key) || !safe(value)) return false;
  switch (collection) {
    case "plugin-selections": return pluginSelection(key, value);
    case "rule-templates": return isObj(value) && templateShape(value) && value.id === key;
    case "profiles": return isObj(value) && profileShape(value) && value.id === key;
    case "plugin-settings":
      return onlyKeys(value, ["schemaVersion", "pluginId", "settings"]) && isObj(value) &&
        value.schemaVersion === 1 && value.pluginId === key && isObj(value.settings);
    case "variables": return variableShape(key, value);
    case "preferences":
      return onlyKeys(value, ["schemaVersion", "theme", "locale", "reducedMotion", "updateChannel"]) &&
        isObj(value) && value.schemaVersion === 1 &&
        optional(value, "theme", (v) => v === "system" || v === "light" || v === "dark") &&
        optional(value, "locale", (v) => typeof v === "string" && v.length >= 2 && v.length <= 35 && /^[A-Za-z0-9-]+$/.test(v)) &&
        optional(value, "reducedMotion", (v) => typeof v === "boolean") &&
        optional(value, "updateChannel", (v) => v === "stable" || v === "beta");
    default: return false;
  }
}

/** Canonical JSON with sorted object keys; numbers keep JS wire value. */
export function canonical(value: V): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, V>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}
export const valuesEquivalent = (a: V, b: V): boolean => canonical(a) === canonical(b);
