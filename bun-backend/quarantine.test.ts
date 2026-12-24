import { test, expect, afterEach } from "bun:test";
import { FixtureS3, LocalCapabilities, validKey } from "./quarantine";
import { Volume, digest } from "./volume";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const key = () =>
  "quarantine/" + crypto.randomUUID() + "/" + crypto.randomUUID();
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});
function store(endpoint: string) {
  const client = new FixtureS3(
    endpoint,
    "cloud-test",
    "us-east-1",
    "test",
    "test-secret",
  );
  cleanup.push(() => client.close());
  return client;
}
function fixture() {
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(req.url);
      if (
        !new URL(req.url).searchParams.has("versioning") ||
        JSON.stringify(Object.fromEntries(req.headers)).length > 8192
      )
        return new Response(null, { status: 400 });
      return new Response(
        '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
        { headers: { "content-type": "application/xml" } },
      );
    },
  });
  cleanup.push(() => server.stop(true));
  return { client: store(server.url.origin), calls };
}
test("validates_quarantine_paths_and_endpoints", async () => {
  const k = key(),
    hash = "a".repeat(64);
  expect(validKey(k)).toBe(true);
  expect(validKey("quarantine/../public")).toBe(false);
  for (const url of ["http://example.com", "https://example.com/path"])
    expect(() => store(url)).toThrow("Invalid");
  const client = store("http://127.0.0.1:9000");
  for (const args of [
    [k, 0, hash, 60],
    [k, 10, hash.toUpperCase(), 60],
    [k, 10, hash, 301],
    ["quarantine/../escape", 10, hash, 60],
  ] as const)
    await expect(
      client.upload(args[0], args[1], args[2], args[3]),
    ).rejects.toThrow("Invalid");
});
test("presigned_upload_binds_required_headers", async () => {
  const { client, calls } = fixture(),
    signed = await client.upload(key(), 10, "a".repeat(64), 60);
  expect(signed.headers["content-length"]).toBe("10");
  expect(signed.headers["if-none-match"]).toBe("*");
  expect(signed.headers["x-amz-checksum-sha256"]).toBe(
    Buffer.alloc(32, 170).toString("base64"),
  );
  const params = new URL(signed.url).searchParams;
  expect(params.get("X-Amz-Expires")).toBe("60");
  for (const name of Object.keys(signed.headers))
    expect(params.get("X-Amz-SignedHeaders")?.split(";")).toContain(name);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("versioning");
});
test("inspection_capability_is_bound_to_object_version_and_attachment", async () => {
  const { client, calls } = fixture(),
    k = key();
  await expect(client.inspection(k, "null", 60)).rejects.toThrow("Invalid");
  const q = new URL(await client.inspection(k, "version+/=", 60)).searchParams;
  expect(q.get("versionId")).toBe("version+/=");
  expect(q.get("response-content-type")).toBe("application/octet-stream");
  expect(q.get("response-content-disposition")).toBe("attachment");
  expect(q.get("response-cache-control")).toBe("no-store");
  expect(q.get("X-Amz-Expires")).toBe("60");
  expect(q.has("X-Amz-Signature")).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("versioning");
});
test("local_capabilities_bind_key_size_digest_expiry_and_scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "volume-"));
  chmodSync(dir, 0o700);
  const v = new Volume(dir);
  cleanup.push(() => {
    v.close();
    rmSync(dir, { recursive: true });
  });
  const secret = Buffer.from("01234567890123456789012345678901");
  const store = new LocalCapabilities(v, "http://127.0.0.1:3000", secret),
    other = new LocalCapabilities(v, "http://127.0.0.1:4000", secret);
  const data = Buffer.from("artifact"),
    sha = digest(data),
    k = key(),
    n = data.length;
  const q = new URL(store.upload(k, n, sha, 60).url).searchParams,
    e = Number(q.get("expires")),
    sig = q.get("signature")!;
  for (const [s, path, size, hash, time] of [
    [other, k, n, sha, e],
    [store, k, n + 1, sha, e],
    [store, k, n, "0".repeat(64), e],
    [store, k, n, sha, 0],
    [store, key(), n, sha, e],
  ] as const)
    await expect(s.put(path, size, hash, time, sig, data)).rejects.toThrow(
      "Invalid",
    );
  const version = await store.put(k, n, sha, e, sig, data);
  expect(v.capture(k, n)).toBe(version);
  const p = new URL(store.inspection(k, version, 60)).searchParams;
  expect(
    store.read(
      k,
      p.get("version")!,
      Number(p.get("expires")),
      p.get("signature")!,
    ),
  ).toEqual(data);
  expect(() => store.read(k, version, e, sig)).toThrow();
  v.deleteVersion(k, version);
  expect(() => v.capture(k, n)).toThrow();
});
