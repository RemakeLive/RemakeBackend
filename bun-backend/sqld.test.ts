import { expect, test } from "bun:test";
import { localReplica, migrateFixture, foreignKey } from "./sqld";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { digest } from "./volume";
if (process.env.BUN_SQLD_FIXTURE) {
  test("remote_sqld_runs_migrations_transactions_and_constraint_classification", async () => {
    const binary = process.env.BUN_SQLD_FIXTURE!;
    expect(digest(readFileSync(binary))).toBe(
      "0863c3fbe68ac9714bca2cec1330def7a0ba5e4a29f199bf60ef46fa0c95b895",
    );
    const portServer = createServer().listen(0, "127.0.0.1");
    await once(portServer, "listening");
    const a = portServer.address();
    if (!a || typeof a === "string") throw Error("missing port");
    portServer.close();
    const dir = mkdtempSync(join(tmpdir(), "local-sqld-"));
    const proc = Bun.spawn(
      [
        binary,
        "--db-path",
        join(dir, "fixture.db"),
        "--http-listen-addr",
        "127.0.0.1:" + a.port,
        "--no-welcome",
        "--disable-metrics",
      ],
      { cwd: dir, env: { HOME: dir }, stdout: "ignore", stderr: "ignore" },
    );
    const db = localReplica(a.port);
    try {
      for (let i = 0; i < 100; i++) {
        try {
          await db.execute("SELECT 1");
          break;
        } catch (e) {
          if (i === 99 || proc.exitCode !== null) throw e;
          await Bun.sleep(20);
        }
      }
      await migrateFixture(db);
      await migrateFixture(db);
      expect(
        (await db.execute("SELECT count(*) AS n FROM cloud_sqlite_migrations"))
          .rows[0].n,
      ).toBe(22);
      const id = crypto.randomUUID().replaceAll("-", ""),
        parent = "cloud_sqld_parent_" + id,
        child = "cloud_sqld_child_" + id;
      await db.execute("CREATE TABLE " + parent + "(id TEXT PRIMARY KEY)");
      await db.execute(
        "CREATE TABLE " +
          child +
          "(id TEXT PRIMARY KEY,parent_id TEXT NOT NULL REFERENCES " +
          parent +
          "(id))",
      );
      const tx = await db.transaction("write");
      try {
        let error: unknown;
        try {
          await tx.execute(
            "INSERT INTO " + child + "(id,parent_id) VALUES('child','missing')",
          );
        } catch (e) {
          error = e;
        }
        expect(foreignKey(error)).toBe(true);
      } finally {
        await tx.rollback();
      }
      await db.execute("DROP TABLE " + child);
      await db.execute("DROP TABLE " + parent);
    } finally {
      db.close();
      proc.kill();
      await proc.exited;
      rmSync(dir, { recursive: true });
    }
  }, 15000);
}
