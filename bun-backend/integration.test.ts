import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { Database } from "bun:sqlite";

test("migrate, serve, isolate two users, fence writes, restart and sign in", async () => {
  const dir = mkdtempSync("./http-");
  const reservation = createServer().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => reservation.once("listening", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = "http://127.0.0.1:" + port;
  const env = {
    PORT: String(port),
    BUN_DATA_DIR: dir,
    BUN_BACKEND_SECRET: randomBytes(32).toString("hex"),
  };
  const start = (mode: string) =>
    Bun.spawn([process.execPath, "server.ts", mode], {
      env,
      stdout: "ignore",
      stderr: "inherit",
    });
  const ready = async () => {
    for (let i = 0; i < 120; i++) {
      if ((await fetch(origin + "/health/ready").catch(() => null))?.ok) return;
      await Bun.sleep(25);
    }
    throw Error("timeout");
  };
  const call = (
    path: string,
    cookie = "",
    method = "GET",
    body?: unknown,
    h: Record<string, string> = {},
  ) =>
    fetch(origin + path, {
      method,
      headers: { origin, cookie, "content-type": "application/json", ...h },
      body:
        body instanceof Buffer
          ? body
          : body === undefined
            ? undefined
            : JSON.stringify(body),
    });
  const login = async (name: string, mode = "sign-up") => {
    const res = await call("/api/auth/" + mode + "/email", "", "POST", {
      email: name + "@example.test",
      password: env.BUN_BACKEND_SECRET,
      name,
    });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0];
  };
  let proc = start("migrate");
  try {
    expect(await proc.exited).toBe(0);
    proc = start("serve");
    await ready();
    const a = await login("alice"),
      b = await login("bob");
    const base = "/api/v2/sync",
      path = base + "/collections/preferences/desktop";
    const val = { schemaVersion: 1, theme: "dark" };
    const headers = { "if-none-match": "*", "x-workspace-write-epoch": "0" };
    expect((await call(path, "", "PUT", val, headers)).status).toBe(401);
    expect((await call(base + "/require-write-epoch", a, "POST")).status).toBe(
      200,
    );
    expect((await call(path, a, "PUT", val, headers)).status).toBe(412);
    expect(
      (await call(path, a, "PUT", val, { "if-none-match": "*" })).status,
    ).toBe(428);
    headers["x-workspace-write-epoch"] = "1";
    const put = await call(path, a, "PUT", val, headers);
    expect(put.status).toBe(201);
    expect(put.headers.get("etag")).toBe('"1"');
    expect((await call(path, b)).status).toBe(404);
    expect((await call(path, a, "PUT", val, headers)).status).toBe(409);
    expect(await (await call(base + "/head", a)).json()).toEqual({ cursor: 1 });
    expect(await (await call(base + "/write-epoch", b)).json()).toEqual({
      writeEpoch: "0",
      epochRequired: false,
    });
    expect((await call(base + "/collections/preferences", a)).status).toBe(200);
    expect((await call(base + "/changes", a)).status).toBe(200);
    expect((await call(base + "/export", a)).status).toBe(200);
    expect((await call(base + "/write-barrier", a, "POST")).status).toBe(200);
    expect(
      (
        await call("/api/v1/admin/account-plan", a, "POST", {
          userId: "alice",
          plan: "max",
        })
      ).status,
    ).toBe(403);
    expect((await call("/api/v1/me/plan", a)).status).toBe(200);
    expect(
      (
        await call("/api/v1/me", a, "GET", undefined, {
          authorization: "Bearer unsupported",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(base + "/write-barrier", a, "POST", undefined, {
          origin: "https://other.example.test",
        })
      ).status,
    ).toBe(403);
    const own = "/api/v2/library/documents",
      cat = "/api/v2/catalog/documents",
      mod = "/api/v2/moderation/documents";
    const document = {
      templateVersion: 1,
      id: "template-one",
      title: "Title",
      event: { name: "Chat", trigger: "chat" },
      actions: [{ name: "Log", typeId: "log", config: {} }],
    };
    expect((await call(own)).status).toBe(401);
    const created = await call(own, a, "POST", { kind: "template", document });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const itemPath = own + "/" + id,
      rev = "/versions/1";
    expect((await call(itemPath, b)).status).toBe(404);
    expect((await call(itemPath, a)).status).toBe(200);
    expect(
      (
        await call(
          itemPath,
          a,
          "PUT",
          { document: { ...document, title: "Second" } },
          { "if-match": '"1"' },
        )
      ).status,
    ).toBe(200);
    for (const route of [own, itemPath + "/versions", itemPath + rev])
      expect((await call(route, a)).status).toBe(200);
    expect((await call(itemPath + rev + "/submit", a, "POST")).status).toBe(
      204,
    );
    const decision = { decision: "approve", reason: "ok" };
    const review = mod + "/" + id + rev;
    expect((await call(review + "/decision", a, "POST", decision)).status).toBe(
      403,
    );
    const fixture = new Database(dir + "/experimental.sqlite");
    fixture.run(
      "INSERT INTO cloud_account_roles SELECT id,'moderator' FROM user WHERE name='bob'",
    );
    fixture.close();
    expect((await call(mod, b)).status).toBe(200);
    expect((await call(review + "/decision", b, "POST", decision)).status).toBe(
      204,
    );
    for (const route of [cat, cat + "/" + id, cat + "/" + id + rev])
      expect((await call(route)).status).toBe(200);
    expect((await call(cat + "/" + id + "/fork", b, "POST")).status).toBe(201);
    expect(
      (await call(review + "/withdraw", b, "POST", { reason: "retired" }))
        .status,
    ).toBe(204);
    expect((await call(cat + "/" + id)).status).toBe(404);
    expect(
      (
        await call(itemPath + rev + "/withdraw", a, "POST", {
          reason: "retired",
        })
      ).status,
    ).toBe(204);
    expect(
      (await call(itemPath, a, "DELETE", undefined, { "if-match": '"2"' }))
        .status,
    ).toBe(204);
    const assets = "/api/v3/assets";
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d494844520000004000000020080600000000000000",
      "hex",
    );
    const uploaded = await call(assets + "?label=Hero", a, "POST", png);
    expect(uploaded.status).toBe(201);
    const item = (await uploaded.json()) as { id: string; label: string };
    expect(item.label).toBe("Hero");
    const pathAsset = assets + "/" + item.id;
    expect((await call(assets, a, "POST", png)).status).toBe(200);
    expect((await call(pathAsset, b)).status).toBe(404);
    expect(Buffer.from(await (await call(pathAsset, a)).arrayBuffer())).toEqual(
      png,
    );
    expect((await call(pathAsset, a, "PATCH", { label: null })).status).toBe(
      200,
    );
    png.writeUInt32BE(80, 16);
    expect((await call(assets, a, "POST", png)).status).toBe(201);
    const first = (await (await call(assets + "?limit=1", a)).json()) as {
      nextCursor: string;
    };
    expect(first.nextCursor).toBeTruthy();
    const next = assets + "?cursor=" + first.nextCursor;
    expect((await call(next, b)).status).toBe(400);
    expect((await call(next, a)).status).toBe(200);
    expect((await call(pathAsset, a, "DELETE")).status).toBe(200);
    // snapshots
    const backups = "/api/v2/me/backups";
    expect((await call("/api/v2/me/backup", a)).status).toBe(200);
    const saved = await call(backups, a, "POST", { name: "personal" });
    expect(saved.status).toBe(200);
    const savedMeta = (await saved.json()) as {
      id: string;
      workspaceSync: number;
      assets: number;
    };
    expect(savedMeta.workspaceSync).toBe(1);
    expect(savedMeta.assets).toBe(1);
    const pathBackup = backups + "/" + savedMeta.id;
    expect((await call(pathBackup, b)).status).toBe(404);
    expect((await call(pathBackup, a)).status).toBe(200);
    expect(
      ((await (await call(backups, a)).json()) as { items: unknown[] }).items,
    ).toHaveLength(1);
    expect((await call(pathBackup, a, "DELETE")).status).toBe(200);
    proc.kill();
    expect(await proc.exited).toBe(0);
    proc = start("serve");
    await ready();
    const again = await login("alice", "sign-in");
    expect((await call(path, again)).status).toBe(200);
    expect(
      (
        await call(path, again, "DELETE", undefined, {
          "if-match": '"1"',
          "x-workspace-write-epoch": "2",
        })
      ).status,
    ).toBe(200);
    const { client } = await import("./client");
    const { library } = await client(dir + "/sdk", origin, again);
    const draft = { ...document, id: "sdk-template" };
    const createdSdk = await library.create("template", draft);
    expect((await library.read(createdSdk.id)).document).toEqual(draft);
    expect(
      (await library.list({ kind: "template" })).items.some(
        (x) => x.id === createdSdk.id,
      ),
    ).toBe(true);
    expect(
      (
        await library.update(
          createdSdk.id,
          "template",
          { ...draft, title: "Edited" },
          1,
        )
      ).revision,
    ).toBe(2);
    expect(
      (await library.versions(createdSdk.id)).items.map((x) => x.revision),
    ).toEqual([1, 2]);
    await library.delete(createdSdk.id, 2);
    await expect(library.read(createdSdk.id)).rejects.toThrow("404");
    const db = new Database(dir + "/experimental.sqlite");
    db.run("DROP TABLE cloud_notifications");
    db.close();
    expect((await call("/health/ready")).status).toBe(503);
  } finally {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true });
  }
}, 15000);
