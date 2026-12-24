import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { Pool } from "pg";
import type { Database } from "bun:sqlite";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "./app";
import { transaction, pgBudget } from "./postgres";
import { throttle } from "./store";
import { reject } from "./wire";
import { Integrations } from "./local-maintenance";
export function parseKey(text: string) {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32 || key.toString("base64") !== text.trim())
    throw Error("Expected a dedicated base64 integration key");
  return key;
}
function aad(id: string) {
  return Buffer.from(z.guid().parse(id).replaceAll("-", ""), "hex");
}
export function seal(key: Buffer, id: string, body: Buffer) {
  const nonce = randomBytes(12),
    c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(aad(id));
  return Buffer.concat([nonce, c.update(body), c.final(), c.getAuthTag()]);
}
export function unseal(key: Buffer, id: string, sealed: Uint8Array) {
  if (sealed.length < 29) return null;
  try {
    const c = createDecipheriv("aes-256-gcm", key, sealed.slice(0, 12));
    c.setAAD(aad(id));
    c.setAuthTag(sealed.slice(-16));
    return Buffer.concat([c.update(sealed.slice(12, -16)), c.final()]);
  } catch {
    return null;
  }
}
const base = "/api/v3/integrations",
  connections = base + "/connections",
  one = connections + "/:id";
export function integrations(
  app: Hono<Env>,
  db: Pool | Database,
  session: MiddlewareHandler<Env>,
  key?: Buffer,
) {
  app.get(base + "/providers", (c) =>
    c.json({
      apiVersion: 3,
      providers: key
        ? [
            {
              id: "webhook",
              deliveryPath: base + "/webhook/{connectionId}/deliveries",
            },
          ]
        : [],
    }),
  );
  app.get(connections, session, async (c) => {
    const user = c.var.user.id;
    const rows =
      db instanceof Pool
        ? (
            await db.query(
              "SELECT id,provider,label,status,created_at FROM cloud_integration_connections WHERE owner_user_id=$1 ORDER BY created_at DESC,id LIMIT 100",
              [user],
            )
          ).rows
        : new Integrations(db, user).list(100);
    return c.json({
      apiVersion: 3,
      items: rows.map((r: any) => ({
        id: r.id,
        provider: r.provider,
        label: r.label,
        status: r.status,
        createdAt: r.created_at,
      })),
    });
  });
  app.post(base + "/:provider/connect", session, async (c) => {
    if (c.req.param("provider") !== "webhook") return reject("unsupported");
    if (!key) return reject("misconfigured");
    const user = c.var.user.id,
      scope = "integration-connect:" + user;
    if (db instanceof Pool) await pgBudget(db, scope, 10);
    else throttle(db, scope, 10);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > 1024) return reject();
    const { label } = z
      .strictObject({
        label: z
          .string()
          .trim()
          .min(1)
          .refine((s) => Array.from(s).length <= 120 && !/\p{Cc}/u.test(s)),
      })
      .parse(JSON.parse(raw));
    const id = crypto.randomUUID(),
      secret = randomBytes(32).toString("hex"),
      sealed = seal(key, id, Buffer.from(secret));
    if (db instanceof Pool)
      await db.query(
        "INSERT INTO cloud_integration_connections(id,owner_user_id,provider,label,secret_sealed) VALUES($1,$2,'webhook',$3,$4)",
        [id, user, label, sealed],
      );
    else new Integrations(db, user).create(id, "webhook", label, sealed);
    return c.json(
      {
        connectionId: id,
        provider: "webhook",
        label,
        secret,
        deliveryPath: base + "/webhook/" + id + "/deliveries",
        signature: {
          header: "x-tiktools-signature",
          timestamp: "x-tiktools-timestamp",
          delivery: "x-tiktools-delivery",
          algorithm: "hmac-sha256",
          input: 'timestamp + "." + raw body',
          format: "sha256=<hex>",
          maxSkewSeconds: 300,
        },
      },
      201,
    );
  });
  app.delete(one, session, async (c) => {
    const id = z.guid().parse(c.req.param("id")).toLowerCase(),
      user = c.var.user.id;
    const owned =
      db instanceof Pool
        ? (
            await db.query(
              "UPDATE cloud_integration_connections SET status='revoked',secret_sealed=NULL,revoked_at=coalesce(revoked_at,now()) WHERE id=$1 AND owner_user_id=$2",
              [id, user],
            )
          ).rowCount
        : new Integrations(db, user).revoke(id) !== "NotFound";
    if (!owned) return reject("notFound");
    return c.json({ id, status: "revoked" });
  });
  app.get(one + "/events", session, async (c) => {
    const id = z.guid().parse(c.req.param("id")).toLowerCase(),
      user = c.var.user.id;
    const owned =
      db instanceof Pool
        ? (
            await db.query(
              "SELECT 1 FROM cloud_integration_connections WHERE id=$1 AND owner_user_id=$2",
              [id, user],
            )
          ).rowCount
        : db
            .query(
              "SELECT 1 FROM cloud_integration_connections WHERE id=? AND owner_user_id=?",
            )
            .get(id, user);
    if (!owned) return reject("notFound");
    const items =
      db instanceof Pool
        ? (
            await db.query(
              'SELECT delivery_id "deliveryId",payload,received_at "receivedAt" FROM cloud_integration_events WHERE connection_id=$1 ORDER BY received_at DESC,delivery_id LIMIT 200',
              [id],
            )
          ).rows
        : new Integrations(db, user)
            .events(id, 200)
            .map(({ delivery, ...row }) => ({ ...row, deliveryId: delivery }));
    return c.json({ apiVersion: 3, items });
  });
  app.post(base + "/webhook/:id/deliveries", async (c) => {
    if (!key) return reject("misconfigured");
    const id = z.guid().parse(c.req.param("id")).toLowerCase(),
      raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length > 65536) return reject();
    const ts = c.req.header("x-tiktools-timestamp") ?? "",
      delivery = c.req.header("x-tiktools-delivery") ?? "",
      signature = c.req.header("x-tiktools-signature") ?? "";
    if (
      !/^[\d]{1,15}$/.test(ts) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300 ||
      !/^[a-zA-Z0-9_.:-]{1,128}$/.test(delivery) ||
      !/^sha256=[a-fA-F0-9]{64}$/.test(signature)
    )
      return reject("unauthorized");
    function payload(sealed?: Uint8Array) {
      const secret = sealed && unseal(key!, id, sealed);
      if (!secret) return reject("unauthorized");
      const expected = createHmac("sha256", secret)
        .update(ts + ".")
        .update(raw)
        .digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex")))
        return reject("unauthorized");
      try {
        const input = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(raw),
        );
        if (!input || typeof input !== "object" || Array.isArray(input))
          return reject();
        return input;
      } catch {
        return reject();
      }
    }
    const inserted =
      db instanceof Pool
        ? await transaction(db, async (tx) => {
            const conn = (
              await tx.query(
                "SELECT secret_sealed FROM cloud_integration_connections WHERE id=$1 AND status='active' FOR UPDATE",
                [id],
              )
            ).rows[0];
            const value = payload(conn?.secret_sealed);
            if (
              !(
                await tx.query(
                  "INSERT INTO cloud_integration_events(connection_id,delivery_id,payload) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
                  [id, delivery, JSON.stringify(value)],
                )
              ).rowCount
            )
              return false;
            await tx.query(
              "DELETE FROM cloud_integration_events WHERE connection_id=$1 AND delivery_id IN (SELECT delivery_id FROM cloud_integration_events WHERE connection_id=$1 ORDER BY received_at DESC,delivery_id OFFSET 200)",
              [id],
            );
            return true;
          })
        : db
            .transaction(() => {
              const row = db
                .query<
                  { secret_sealed: Uint8Array; owner_user_id: string },
                  [string]
                >(
                  "SELECT secret_sealed,owner_user_id FROM cloud_integration_connections WHERE id=? AND status='active'",
                )
                .get(id);
              if (!row) return reject("unauthorized");
              return (
                new Integrations(db, row.owner_user_id).record(
                  id,
                  delivery,
                  payload(row.secret_sealed),
                  200,
                ) === "Inserted"
              );
            })
            .immediate();
    return c.json(
      { accepted: true, duplicate: !inserted },
      inserted ? 202 : 200,
    );
  });
}
