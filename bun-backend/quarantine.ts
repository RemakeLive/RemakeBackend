// Internal library. Only disposable loopback stores. No HTTP capability issuer.
import {
  S3Client,
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Volume, maxBytes } from "./volume";
const validHash = /^[a-f0-9]{64}$/;
export function validKey(key: string) {
  const [scope, a, b, ...tail] = key.split("/");
  return (
    scope === "quarantine" &&
    !tail.length &&
    z.guid().safeParse(a).success &&
    z.guid().safeParse(b).success
  );
}
function check(key: string, ttl: number, limit: number) {
  if (!validKey(key) || !Number.isInteger(ttl) || ttl < 1 || ttl > limit)
    throw Error("Invalid");
}
function headers(key: string, size: number, sha: string, ttl: number) {
  check(key, ttl, 300);
  if (
    !validHash.test(sha) ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > maxBytes
  )
    throw Error("Invalid");
  return {
    "content-length": String(size),
    "if-none-match": "*",
    "x-amz-checksum-sha256": Buffer.from(sha, "hex").toString("base64"),
  };
}
function local(origin: string) {
  const url = URL.parse(origin);
  if (
    !url ||
    url.hostname !== "127.0.0.1" ||
    url.origin !== origin ||
    !["http:", "https:"].includes(url.protocol)
  )
    throw Error("Invalid");
  return url.origin;
}
export class FixtureS3 {
  #client: S3Client;
  #endpoint: string;
  constructor(
    endpoint: string,
    private bucket: string,
    region: string,
    accessKeyId: string,
    secretAccessKey: string,
  ) {
    this.#endpoint = local(endpoint);
    if (
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !/^[a-z0-9-]{1,64}$/.test(region) ||
      !accessKeyId ||
      !secretAccessKey
    )
      throw Error("Invalid");
    this.#client = new S3Client({
      endpoint: this.#endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 1,
      followRegionRedirects: false,
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
  }
  close() {
    this.#client.destroy();
  }
  async #versioned() {
    const r = await this.#client.send(
      new GetBucketVersioningCommand({ Bucket: this.bucket }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (r.Status !== "Enabled") throw Error("Versioning required");
  }
  async upload(key: string, size: number, sha: string, ttl: number) {
    const h = headers(key, size, sha, ttl);
    await this.#versioned();
    const url = await getSignedUrl(
      this.#client,
      new PutObjectCommand({
        Key: key,
        Bucket: this.bucket,
        ContentLength: size,
        IfNoneMatch: "*",
        ChecksumSHA256: h["x-amz-checksum-sha256"],
      }),
      {
        expiresIn: ttl,
        unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
        signableHeaders: new Set(Object.keys(h)),
      },
    );
    const u = new URL(url),
      names = u.searchParams.get("X-Amz-SignedHeaders")?.split(";");
    if (
      u.origin !== this.#endpoint ||
      !Object.keys(h).every((k) => names?.includes(k))
    )
      throw Error("Missing upload binding");
    return { url, headers: h };
  }
  async inspection(key: string, version: string, ttl: number) {
    check(key, ttl, 60);
    if (!version || version === "null" || Buffer.byteLength(version) > 1024)
      throw Error("Invalid");
    await this.#versioned();
    const url = await getSignedUrl(
      this.#client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        VersionId: version,
        ResponseContentType: "application/octet-stream",
        ResponseContentDisposition: "attachment",
        ResponseCacheControl: "no-store",
      }),
      { expiresIn: ttl },
    );
    if (new URL(url).origin !== this.#endpoint) throw Error("Invalid");
    return url;
  }
}
const now = () => Math.floor(Date.now() / 1000);
export class LocalCapabilities {
  #secret: Buffer;
  #origin: string;
  constructor(
    private volume: Volume,
    origin: string,
    secret: Uint8Array,
  ) {
    if (secret.length < 32) throw Error("Invalid");
    this.#origin = local(origin);
    this.#secret = createHmac("sha256", secret)
      .update("remake-local-origin-v1\n" + this.#origin)
      .digest();
  }
  #mac(message: string) {
    return createHmac("sha256", this.#secret)
      .update("remake-local-object-v1\n" + message)
      .digest();
  }
  #verify(message: string, signature: string) {
    if (
      !validHash.test(signature) ||
      !timingSafeEqual(this.#mac(message), Buffer.from(signature, "hex"))
    )
      throw Error("Invalid");
  }
  upload(key: string, size: number, sha: string, ttl: number) {
    const h = headers(key, size, sha, ttl),
      expires = String(now() + ttl);
    const signature = this.#mac(
      ["upload", key, size, sha, expires].join("\n"),
    ).toString("hex");
    return {
      url:
        this.#origin +
        "/api/v1/local-objects/" +
        key +
        "?" +
        new URLSearchParams({
          expires,
          size: String(size),
          sha256: sha,
          signature,
        }),
      headers: h,
    };
  }
  async put(
    key: string,
    size: number,
    sha: string,
    expires: number,
    signature: string,
    data: Buffer,
  ) {
    headers(key, size, sha, expires - now());
    this.#verify(["upload", key, size, sha, expires].join("\n"), signature);
    return this.volume.put(key, size, sha, data);
  }
  inspection(key: string, version: string, ttl: number) {
    check(key, ttl, 60);
    if (!validHash.test(version)) throw Error("Invalid");
    const expires = String(now() + ttl),
      signature = this.#mac(
        ["inspect", key, version, expires].join("\n"),
      ).toString("hex");
    return (
      this.#origin +
      "/api/v1/local-inspection/" +
      key +
      "?" +
      new URLSearchParams({ version, expires, signature })
    );
  }
  read(key: string, version: string, expires: number, signature: string) {
    check(key, expires - now(), 60);
    if (!validHash.test(version)) throw Error("Invalid");
    this.#verify(["inspect", key, version, expires].join("\n"), signature);
    return this.volume.download(key, version);
  }
}
