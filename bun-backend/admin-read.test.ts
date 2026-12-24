import { test, expect } from "bun:test";
import { event, overview, pageLimit, publisherStatus } from "./admin-read";
import { Database } from "bun:sqlite";
import { create } from "./app";
import { connect } from "./postgres";
import { Pool } from "pg";
test("admin_page_limits_accept_only_bounded_values", () => {
  expect(pageLimit.parse(undefined)).toBe(50);
  for (const n of [1, 100]) expect(pageLimit.parse(n)).toBe(n);
  for (const n of [0, -5, 101, 10000])
    expect(pageLimit.safeParse(n).success).toBe(false);
});
test("publisher_status_filter_rejects_unknown_values", () => {
  for (const s of ["pending", "approved", "suspended"])
    expect(publisherStatus.safeParse(s).success).toBe(true);
  for (const s of ["PENDING", "", "pending,approved", "pending' OR '1'='1"])
    expect(publisherStatus.safeParse(s).success).toBe(false);
});
test("overview_response_uses_stable_camel_case_keys", () => {
  expect(
    overview(
      { pending: 1, approved: 2, suspended: 3 },
      { antivirus_passed: 4, review_approved: 5, review_rejected: 6 },
      7,
      8,
    ),
  ).toEqual({
    contractVersion: 1,
    publishers: { pending: 1, approved: 2, suspended: 3 },
    releases: {
      awaitingVerification: 0,
      integrityPassed: 0,
      antivirusPassed: 4,
      reviewApproved: 5,
      reviewRejected: 6,
      rejected: 0,
    },
    pendingKeys: 7,
    auditEvents: 8,
  });
});
const keys = [
  "action",
  "actorUserId",
  "createdAt",
  "id",
  "newRole",
  "oldRole",
  "publisherId",
  "subjectId",
  "targetUserId",
];
test("audit_event_projection_contains_no_secret_bearing_keys", () => {
  const body = event({
    id: "00000000-0000-0000-0000-000000000000",
    action: "publisher.approved",
    actor_user_id: "user-1",
    created_at: "2026-01-01T00:00:00Z",
    email: "omitted@example.test",
  });
  expect(Object.keys(body).sort()).toEqual(keys);
  for (const word of [
    "email",
    "token",
    "secret",
    "password",
    "objectkey",
    "versionid",
    "digest",
    "cookie",
  ])
    expect(JSON.stringify(body).toLowerCase()).not.toContain(word);
});
async function exercise(db: Database | Pool) {
  const origin = "http://127.0.0.1:3588",
    secret = crypto.randomUUID(),
    app = await create(db, origin, secret);
  async function signup(name: string) {
    const r = await app.request(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        email: name + "@example.test",
        password: secret,
        name,
      }),
    });
    expect(r.status).toBe(200);
    return {
      id: ((await r.json()) as any).user.id,
      cookie: r.headers.getSetCookie()[0].split(";")[0],
    };
  }
  const a = await signup("alice"),
    b = await signup("bob");
  const get = (path: string, cookie = "") =>
    app.request(origin + "/api/v1/admin/" + path, { headers: { cookie } });
  const run = async (sql: string, args: string[]) =>
    db instanceof Pool
      ? db.query(sql, args)
      : db.run(sql.replace(/\$(\d+)/g, "?$1"), args);
  for (const path of ["overview", "publishers", "audit"]) {
    expect((await get(path)).status).toBe(401);
    expect((await get(path, b.cookie)).status).toBe(403);
  }
  const grant = async (id: string) =>
    run("INSERT INTO cloud_account_roles(user_id,role) VALUES($1,'admin')", [
      id,
    ]);
  const revoke = async (id: string) =>
    run("DELETE FROM cloud_account_roles WHERE user_id=$1 AND role='admin'", [
      id,
    ]);
  await grant(a.id);
  const nil = "00000000-0000-0000-0000-000000000000";
  for (const q of [
    "publishers?status=approved%2Cpending",
    "publishers?status=",
    "publishers?status=PENDING",
    "publishers?limit=0",
    "publishers?limit=101",
    "publishers?limit=-1",
    "publishers?cursor=" + nil,
    "publishers?cursor=not-a-uuid",
    "publishers?order=desc",
    "audit?limit=1000",
    "audit?cursor=" + nil,
    "audit?select=*",
  ])
    expect((await get(q, a.cookie)).status).toBe(400);
  const read = async (path: string) => {
    const r = await get(path, a.cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = (await r.json()) as any;
    expect(body.contractVersion).toBe(1);
    return body;
  };
  const baseline = (await read("overview")).publishers.pending;
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of ids) {
    await run(
      "INSERT INTO cloud_publishers(id,namespace,status,created_at) VALUES($1,$2,'pending',$3)",
      [id, "adm" + id.replaceAll("-", ""), "2026-01-01T00:00:00Z"],
    );
    await run(
      "INSERT INTO cloud_audit_events(id,action,actor_user_id,publisher_id,created_at) VALUES($1,'publisher.requested',$2,$3,$4)",
      [crypto.randomUUID(), a.id, id, "2026-01-01T00:00:00Z"],
    );
  }
  expect((await read("overview")).publishers.pending).toBe(baseline + 2);
  const path = "publishers?status=pending&limit=1";
  const first = await read(path),
    second = await read(path + "&cursor=" + first.nextCursor);
  expect(first.items).toHaveLength(1);
  expect(second.items).toHaveLength(1);
  expect([first.items[0].id, second.items[0].id]).toEqual(ids.sort());
  expect(Object.keys(first.items[0]).sort()).toEqual([
    "createdAt",
    "id",
    "namespace",
    "status",
  ]);
  await grant(b.id);
  await revoke(a.id);
  expect((await get("overview", a.cookie)).status).toBe(403);
  await grant(a.id);
  await revoke(b.id);
  const audit = await read("audit?limit=1");
  expect(Object.keys(audit.events[0]).sort()).toEqual(keys);
  expect(JSON.stringify(audit)).not.toMatch(
    /email|token|secret|password|object_key|version_id|digest|cookie|@example.test/i,
  );
  expect(
    (await read("audit?cursor=" + audit.nextCursor)).events[0].id,
  ).not.toBe(audit.events[0].id);
  expect((await get("audit", b.cookie)).status).toBe(403);
}
test("SQLite admin read access follows current roles and returns only redacted fields", async () => {
  const db = new Database();
  try {
    await exercise(db);
  } finally {
    db.close();
  }
});
if (process.env.BUN_PG_FIXTURE) {
  test("admin_read_apis_authorize_paginate_and_redact", async () => {
    const url = new URL(process.env.BUN_PG_FIXTURE!),
      admin = connect(url.href),
      name = "bun_test_" + crypto.randomUUID().replaceAll("-", "");
    url.pathname = "/" + name;
    const db = connect(url.href);
    let created = false;
    try {
      await admin.query("CREATE DATABASE " + name);
      created = true;
      await exercise(db);
      expect(
        (
          await db.query(
            "SELECT count(*) FROM cloud_publishers WHERE status='pending'",
          )
        ).rows[0].count,
      ).toBe("2");
    } finally {
      await db.end();
      if (created) await admin.query("DROP DATABASE " + name);
      await admin.end();
    }
  });
}
