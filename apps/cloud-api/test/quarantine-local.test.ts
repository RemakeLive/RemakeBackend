import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const AUTH_SECRET = "quarantine-test-secret-with-32-plus-chars";
const ORIGIN = "http://127.0.0.1:3000";

function derivedSecret(): Buffer {
  return createHmac("sha256", Buffer.from(AUTH_SECRET, "utf8"))
    .update(Buffer.from("remake-local-origin-v1\n", "utf8"))
    .update(Buffer.from(ORIGIN, "utf8")).digest();
}
function sign(message: string): string {
  return createHmac("sha256", derivedSecret())
    .update(Buffer.from("remake-local-object-v1\n", "utf8"))
    .update(Buffer.from(message, "utf8")).digest("hex");
}

describe("local quarantine objects", () => {
  test("404 unconfigured; signed upload + inspection roundtrip; bad grants refused", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const publisher = crypto.randomUUID();
    const upload = crypto.randomUUID();
    const key = `quarantine/${publisher}/${upload}`;
    const body = Buffer.from("artifact-bytes-for-quarantine");
    const sha = createHash("sha256").update(body).digest("hex");
    const now = Math.floor(Date.now() / 1000);

    const unconfigured = await app.request(
      `/api/v1/local-objects/quarantine/${publisher}/${upload}?expires=${now + 60}&size=${body.length}&sha256=${sha}&signature=${"0".repeat(64)}`,
      { method: "PUT", headers: { "content-length": String(body.length), "if-none-match": "*", "x-amz-checksum-sha256": Buffer.from(sha, "hex").toString("base64") }, body });
    expect(unconfigured.status).toBe(404);

    const dir = mkdtempSync(join(tmpdir(), "quarantine-"));
    process.env.STORAGE_LOCAL_DIR = dir;
    process.env.AUTH_SECRET = AUTH_SECRET;
    process.env.APP_ORIGIN = ORIGIN;
    try {
      const expires = now + 120;
      const signature = sign(`upload\n${key}\n${body.length}\n${sha}\n${expires}`);
      const put = (sig: string, headers: Record<string, string> = {}, payload: Buffer = body) =>
        app.request(`/api/v1/local-objects/quarantine/${publisher}/${upload}?expires=${expires}&size=${body.length}&sha256=${sha}&signature=${sig}`, {
          method: "PUT",
          headers: {
            "content-length": String(payload.length), "if-none-match": "*",
            "x-amz-checksum-sha256": Buffer.from(sha, "hex").toString("base64"), ...headers,
          },
          body: payload,
        });

      expect((await put("0".repeat(64))).status).toBe(403);
      expect((await put(signature, { "if-none-match": '"1"' })).status).toBe(400);
      expect((await put(signature, {}, Buffer.from("tampered"))).status).toBe(400);
      expect((await put(signature, {}, Buffer.alloc(body.length, 0x41))).status).toBe(422);
      expect((await put(signature)).status).toBe(200);
      // Idempotent retry with the same promised object is safe.
      expect((await put(signature)).status).toBe(200);

      const inspExpires = now + 30;
      const inspSig = sign(`inspect\n${key}\n${sha}\n${inspExpires}`);
      const insp = await app.request(
        `/api/v1/local-inspection/quarantine/${publisher}/${upload}?expires=${inspExpires}&version=${sha}&signature=${inspSig}`);
      expect(insp.status).toBe(200);
      expect(insp.headers.get("content-disposition")).toBe("attachment");
      expect(Buffer.from(await insp.arrayBuffer())).toEqual(body);

      const wrongVersion = await app.request(
        `/api/v1/local-inspection/quarantine/${publisher}/${upload}?expires=${inspExpires}&version=${"1".repeat(64)}&signature=${sign(`inspect\n${key}\n${"1".repeat(64)}\n${inspExpires}`)}`);
      expect(wrongVersion.status).toBe(503);
    } finally {
      delete process.env.STORAGE_LOCAL_DIR;
      delete process.env.AUTH_SECRET;
      delete process.env.APP_ORIGIN;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
