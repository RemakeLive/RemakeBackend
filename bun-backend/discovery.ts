import { z } from "zod";
import { collections } from "./portable";
const n = z.int().nonnegative();
export const planResponse = z.strictObject({
  plan: z.enum(["free", "pro", "max"]),
  limits: z.strictObject({
    maxRecords: n,
    maxBytes: n,
    maxChanges: n,
    maxChangeBytes: n,
    maxAssets: n,
    maxAssetsBytes: n,
    maxOverlays: n,
    maxRevisionsPerOverlay: n,
    maxOverlayBytes: n,
    maxBackups: n,
    maxBackupBytes: n,
  }),
  usage: z.strictObject({
    records: n,
    recordBytes: n,
    assets: n,
    assetBytes: n,
    overlays: n,
    overlayBytes: n,
    backups: n,
    backupBytes: n,
  }),
});
const barrier = z
  .object({
    epochPath: z.literal("/api/v2/sync/write-epoch"),
    barrierPath: z.literal("/api/v2/sync/write-barrier"),
    header: z.literal("X-Workspace-Write-Epoch"),
    staleStatus: z.literal(412),
    requireEpochPath: z.literal("/api/v2/sync/require-write-epoch").nullish(),
    missingEpochStatus: z.literal(428).nullish(),
  })
  .refine((b) => !!b.requireEpochPath === !!b.missingEpochStatus);
export const discovery = z
  .object({
    apiVersion: z.literal(2),
    instanceMode: z.literal("single"),
    userConfigurableRegistries: z.literal(false),
    sync: z
      .object({
        basePath: z.literal("/api/v2/sync"),
        schemaVersion: z.literal(2),
        collections: z
          .array(z.string())
          .length(collections.length)
          .refine((list) => collections.every((c) => list.includes(c))),
        optionalCollections: z.array(z.string()).default([]),
        maxRecords: z.int().min(1).max(1000),
        maxBytes: z.int().min(1).max(8388608),
        maxDocumentBytes: z.int().min(1).max(262144),
        conflictStatus: z.literal(409),
        expiredCursorStatus: z.literal(410),
        preconditionsRequired: z.literal(true),
        writeEpochBarrier: barrier.nullish(),
      })
      .refine((s) => s.maxDocumentBytes <= s.maxBytes),
  })
  .transform(({ sync: s }) => ({
    maxRecords: s.maxRecords,
    maxBytes: s.maxBytes,
    maxDocumentBytes: s.maxDocumentBytes,
    variables: s.optionalCollections.includes("variables"),
    writeEpochBarrier: !!s.writeEpochBarrier,
    writeEpochEnforcement: !!s.writeEpochBarrier?.requireEpochPath,
  }));
