import { test, expect, beforeAll, afterAll } from "bun:test";
import { create } from "./app";
import { connect } from "./postgres";
if (process.env.BUN_PG_FIXTURE) {
  const admin = connect(process.env.BUN_PG_FIXTURE);
  const name = "bun_test_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(process.env.BUN_PG_FIXTURE);
  url.pathname = "/" + name;
  const db = connect(url.href);
  let service: Awaited<ReturnType<typeof create>>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => service.fetch(req),
  });
  const origin = server.url.origin,
    base = origin + "/api/v2/sync/",
    path = "collections/preferences/desktop",
    dark = { schemaVersion: 1, theme: "dark" };
  beforeAll(async () => {
    await admin.query("CREATE DATABASE " + name);
    service = await create(db, origin, crypto.randomUUID());
  });
  afterAll(async () => {
    await server.stop(true);
    await db.end();
    await admin.query("DROP DATABASE " + name);
    await admin.end();
  });
  async function account() {
    const r = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        email: crypto.randomUUID() + "@example.test",
        password: crypto.randomUUID(),
      }),
    });
    const id = ((await r.json()) as any).user.id;
    return { id, cookie: r.headers.getSetCookie()[0].split(";")[0] };
  }
  const headers = (cookie: string, epoch?: string, match?: string) => ({
    origin,
    cookie,
    "content-type": "application/json",
    ...(epoch !== undefined ? { "x-workspace-write-epoch": epoch } : {}),
    ...(match ? { [match === "*" ? "if-none-match" : "if-match"]: match } : {}),
  });
  const post = (cookie: string, required: boolean) =>
    fetch(base + (required ? "require-write-epoch" : "write-barrier"), {
      method: "POST",
      headers: headers(cookie),
    });
  const get = (cookie: string, route = "write-epoch") =>
    fetch(base + route, { headers: headers(cookie) });
  const write = (
    cookie: string,
    epoch?: string,
    value: unknown = dark,
    route = path,
    match = "*",
  ) =>
    fetch(base + route, {
      method: value === null ? "DELETE" : "PUT",
      headers: headers(cookie, epoch, match),
      body: value === null ? undefined : JSON.stringify(value),
    });
  async function delayed(cookie: string, epoch?: string) {
    const started = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const body = new ReadableStream(
      {
        async pull(controller) {
          started.resolve();
          await resume.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(dark)));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const pending = service.fetch(
      new Request(base + path, {
        method: "PUT",
        body,
        headers: headers(cookie, epoch, "*"),
      }),
    );
    await started.promise;
    return { pending, resume };
  }
  test("workspace_barrier_fences_a_delayed_http_write_and_is_account_scoped", async () => {
    const { id, cookie } = await account(),
      other = await account();
    expect((await post("", false)).status).toBe(401);
    expect(await (await get(cookie)).json()).toMatchObject({ writeEpoch: "0" });
    const { pending, resume } = await delayed(cookie, "0");
    const barrier = await post(cookie, false);
    expect(barrier.status).toBe(200);
    expect(await barrier.json()).toEqual({ writeEpoch: "1" });
    resume.resolve();
    expect((await pending).status).toBe(412);
    expect((await get(cookie, path)).status).toBe(404);
    expect((await write(cookie, "1")).status).toBe(201);
    expect(await (await post(cookie, false)).json()).toEqual({
      writeEpoch: "2",
    });
    expect((await write(cookie, "1", null, path, '"1"')).status).toBe(412);
    expect(
      (
        await write(
          cookie,
          "1",
          {
            schemaVersion: 1,
            pluginId: "hotkeys",
            version: "1.0.0",
            enabled: true,
          },
          "collections/plugin-selections/hotkeys",
        )
      ).status,
    ).toBe(412);
    expect(await (await get(other.cookie)).json()).toMatchObject({
      writeEpoch: "0",
    });
    expect(
      (await write(cookie, undefined, { ...dark, theme: "light" }, path, '"1"'))
        .status,
    ).toBe(200);
    await db.query(
      "UPDATE cloud_workspace_cursors SET write_epoch=9223372036854775807 WHERE user_id=$1",
      [id],
    );
    expect((await post(cookie, false)).status).toBe(503);
    expect(await (await get(cookie)).json()).toMatchObject({
      writeEpoch: "9223372036854775807",
    });
  });
  test("workspace_required_epoch_blocks_delayed_legacy_and_is_irreversible", async () => {
    const { cookie } = await account(),
      other = await account(),
      max = await account();
    expect((await post("", true)).status).toBe(401);
    expect(await (await get(cookie)).json()).toEqual({
      writeEpoch: "0",
      epochRequired: false,
    });
    const { pending, resume } = await delayed(cookie);
    const barrier = await post(cookie, true);
    expect(barrier.status).toBe(200);
    expect(await barrier.json()).toEqual({
      writeEpoch: "1",
      epochRequired: true,
    });
    resume.resolve();
    expect((await pending).status).toBe(428);
    expect(await (await post(cookie, true)).json()).toEqual({
      writeEpoch: "2",
      epochRequired: true,
    });
    expect(await (await get(cookie)).json()).toEqual({
      writeEpoch: "2",
      epochRequired: true,
    });
    expect(await (await get(other.cookie)).json()).toEqual({
      writeEpoch: "0",
      epochRequired: false,
    });
    expect(
      (await write(other.cookie, undefined, { schemaVersion: 1 })).status,
    ).toBe(201);
    expect((await write(cookie, undefined, { schemaVersion: 1 })).status).toBe(
      428,
    );
    expect((await write(cookie, "2", { schemaVersion: 1 })).status).toBe(201);
    expect((await write(cookie, undefined, null, path, '"1"')).status).toBe(
      428,
    );
    expect((await write(cookie, "1", null, path, '"1"')).status).toBe(412);
    expect(
      (
        await fetch(
          origin + "/api/v1/sync/collections/plugin-selections/acme.hotkeys",
          {
            method: "PUT",
            headers: headers(cookie, undefined, "*"),
            body: JSON.stringify({
              schemaVersion: 1,
              pluginId: "acme.hotkeys",
              version: "1.0.0",
              enabled: true,
            }),
          },
        )
      ).status,
    ).toBe(201);
    await db.query(
      "INSERT INTO cloud_workspace_cursors(user_id,write_epoch) VALUES($1,9223372036854775807)",
      [max.id],
    );
    expect((await post(max.cookie, true)).status).toBe(503);
    expect(await (await get(max.cookie)).json()).toEqual({
      writeEpoch: "9223372036854775807",
      epochRequired: false,
    });
  });
  async function fence(required: boolean) {
    const { cookie } = await account();
    const blocker = await db.connect();
    await db.query(
      "CREATE FUNCTION barrier_test_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(5200601); RETURN NEW; END $$; CREATE TRIGGER barrier_test_pause BEFORE INSERT ON cloud_workspace_records FOR EACH ROW EXECUTE FUNCTION barrier_test_pause()",
    );
    async function waiting(prefix: string) {
      for (let i = 0; i < 120; i++) {
        if (
          (
            await db.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1",
              [prefix + "%"],
            )
          ).rowCount
        )
          return;
        await Bun.sleep(10);
      }
      throw Error("No blocked " + prefix);
    }
    try {
      await blocker.query("BEGIN;SELECT pg_advisory_xact_lock(5200601)");
      const writer = write(cookie, required ? undefined : "0");
      await waiting("INSERT INTO cloud_workspace_records");
      let done = false;
      const barrier = post(cookie, required).finally(() => (done = true));
      await waiting("INSERT INTO cloud_workspace_cursors");
      expect(done).toBe(false);
      await blocker.query("COMMIT");
      expect((await writer).status).toBe(201);
      const r = await barrier;
      expect(r.status).toBe(200);
      const response = (await r.json()) as any;
      expect(response.writeEpoch).toBe("1");
      if (required) expect(response.epochRequired).toBe(true);
      return (await get(cookie, path)).json();
    } finally {
      blocker.release(true);
      await db.query(
        "DROP TRIGGER barrier_test_pause ON cloud_workspace_records; DROP FUNCTION barrier_test_pause()",
      );
    }
  }
  test("workspace_barrier_waits_for_write_already_in_transaction", async () => {
    expect(await fence(false)).toMatchObject({ value: { theme: "dark" } });
  });
  test("workspace_required_epoch_waits_for_legacy_write_already_in_transaction", async () => {
    expect(await fence(true)).toMatchObject({ value: { theme: "dark" } });
  });
  test("sync_reads_refuse_corrupt_records_without_disclosing_their_contents", async () => {
    const a = await account(),
      other = await account(),
      sentinel = await account();
    const valid = {
      schemaVersion: 1,
      pluginId: "acme.bad",
      version: "1.0.0",
      enabled: true,
    };
    const invalid = { ...valid, token: "private-sentinel" };
    for (const [prefix, v, size] of [
      ["cloud_sync", "v1", 100],
      ["cloud_workspace", "v2", 50],
    ] as const) {
      const base = origin + "/api/" + v + "/sync/",
        list = "collections/plugin-selections",
        path = list + "/acme.bad";
      const read = (route: string, cookie = a.cookie) =>
        fetch(base + route, { headers: headers(cookie) });
      const replace = (rev: number) =>
        fetch(base + path, {
          method: "PUT",
          headers: headers(a.cookie, undefined, '"' + rev + '"'),
          body: JSON.stringify({ ...valid, enabled: false }),
        });
      await db.query(
        "INSERT INTO " +
          prefix +
          "_cursors(user_id,cursor) VALUES($1,1),($2,$3)",
        [a.id, sentinel.id, size + 1],
      );
      await db.query(
        "INSERT INTO " +
          prefix +
          "_records(user_id,collection,key,revision,value,deleted) VALUES($1,'plugin-selections','acme.bad',1,$2,false)",
        [a.id, invalid],
      );
      await db.query(
        "INSERT INTO " +
          prefix +
          "_changes(user_id,cursor,collection,key,value,deleted) VALUES($1,1,'plugin-selections','acme.bad',$2,false)",
        [a.id, invalid],
      );
      for (const route of [
        "changes?cursor=0",
        list,
        ...(v === "v2" ? [path] : []),
      ]) {
        const response = await read(route);
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("private-sentinel");
      }
      expect((await replace(1)).status).toBe(500);
      expect(
        (
          await db.query(
            "SELECT value FROM " + prefix + "_records WHERE user_id=$1",
            [a.id],
          )
        ).rows[0].value,
      ).toEqual(invalid);
      await db.query(
        "UPDATE " +
          prefix +
          "_records SET revision=2,value=$2 WHERE user_id=$1",
        [a.id, valid],
      );
      expect((await read(list)).status).toBe(500);
      if (v === "v2") expect((await read(path)).status).toBe(500);
      expect((await replace(2)).status).toBe(500);
      expect(
        (
          await db.query(
            "SELECT cursor FROM " + prefix + "_cursors WHERE user_id=$1",
            [a.id],
          )
        ).rows[0].cursor,
      ).toBe("1");
      await db.query(
        "INSERT INTO " +
          prefix +
          "_records(user_id,collection,key,revision,value,deleted) SELECT $1,'plugin-selections','acme.a'||lpad(n::text,4,'0'),n,NULL,true FROM generate_series(1,$2::integer) n",
        [sentinel.id, size],
      );
      await db.query(
        "INSERT INTO " +
          prefix +
          "_records(user_id,collection,key,revision,value,deleted) VALUES($1,'plugin-selections','acme.z',$2,$3,false)",
        [sentinel.id, size + 1, invalid],
      );
      const bad = await read(list, sentinel.cookie);
      expect(bad.status).toBe(500);
      expect(await bad.text()).not.toContain("private-sentinel");
      const ok = await read("changes?cursor=0", other.cookie);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ cursor: 0 });
    }
  });
}
