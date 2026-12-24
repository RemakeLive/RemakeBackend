import { z } from "zod";
import { keyOk, valid } from "./portable";
const positive = z.int().positive();
export const record = z
  .strictObject({
    collection: z.string(),
    key: z.string(),
    revision: positive,
    value: z.json(),
    deleted: z.boolean(),
  })
  .refine(
    (r) =>
      keyOk(r.collection, r.key) &&
      (r.deleted ? r.value === null : valid(r.collection, r.key, r.value)),
  );
export const snapshot = z
  .strictObject({
    schemaVersion: z.literal(2),
    cursor: z.int().nonnegative(),
    records: z.array(record),
  })
  .refine(
    (s) =>
      s.records.every((r) => r.revision <= s.cursor) &&
      new Set(s.records.map((r) => JSON.stringify([r.collection, r.key])))
        .size === s.records.length,
  );
export function changes(after: number) {
  return z
    .strictObject({
      changes: z.array(record).max(50),
      cursor: z.int().nonnegative(),
      has_more: z.boolean(),
    })
    .refine((page) => {
      let last = after;
      if (!Number.isSafeInteger(last) || last < 0) return false;
      for (const r of page.changes) {
        if (r.revision <= last) return false;
        last = r.revision;
      }
      return last === page.cursor && (!page.has_more || last > after);
    });
}
export const libraryRecord = z.strictObject({
  schemaVersion: z.literal([1, 2]),
  origin: z.enum(["ui", "agent"]),
  revision: z.string(),
  snapshot: z.json(),
  updatedAt: z.int().nonnegative().nullish(),
});
const base = "api/v1/native/sync/";
export const libraryPaths = {
  collection: "automation-profiles",
  key: "library",
  head: base + "head",
  changes: base + "changes",
  collectionPath: base + "collections/automation-profiles",
};
export const itemId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const catalogToken = z.string().regex(/^[A-Za-z0-9_=-]{1,1024}$/);
export const catalogItem = z.looseObject({
  identity: z.looseObject({
    kind: z.enum(["plugin", "template", "profile"]),
    id: itemId,
  }),
});
export const catalogPage = z.looseObject({
  items: z.array(catalogItem).max(50),
  nextCursor: catalogToken.nullish(),
});
