import { createClient, LibsqlError } from "@libsql/client/http";
import { statements } from "./history";
import history from "./sqlite-history.json";
export function localReplica(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid fixture");
  return createClient({
    url: "http://127.0.0.1:" + port,
    fetch: (request: Request) =>
      fetch(request, { redirect: "error", signal: AbortSignal.timeout(5000) }),
  });
}
export function foreignKey(error: unknown) {
  return (
    error instanceof LibsqlError &&
    (error.code === "SQLITE_CONSTRAINT_FOREIGNKEY" ||
      error.extendedCode === "SQLITE_CONSTRAINT_FOREIGNKEY" ||
      // sqld 0.24 reports only the primary code over HTTP.
      (error.code === "SQLITE_CONSTRAINT" &&
        error.extendedCode === undefined &&
        error.message.endsWith("SQLite error: FOREIGN KEY constraint failed")))
  );
}
export async function migrateFixture(client: ReturnType<typeof localReplica>) {
  const tx = await client.transaction("write");
  try {
    await tx.execute(history.ledger);
    const existing = (
      await tx.execute("SELECT name FROM cloud_sqlite_migrations ORDER BY name")
    ).rows;
    if (existing.some((row, i) => row.name !== history.steps[i]?.name))
      throw Error("Unexpected ledger");
    for (let i = existing.length; i < history.steps.length; i++) {
      for (const sql of statements(i + 1)) {
        const alter = /^ALTER TABLE ("user"|\w+) ADD COLUMN (\w+) /.exec(sql);
        if (
          alter &&
          (
            await tx.execute({
              sql: "SELECT 1 FROM pragma_table_info(?) WHERE name=?",
              args: [alter[1].replaceAll('"', ""), alter[2]],
            })
          ).rows.length
        )
          continue;
        const drop = /^DROP TABLE IF EXISTS (cloud_\w+)$/.exec(sql);
        if (
          drop &&
          (
            await tx.execute({
              sql: "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
              args: [drop[1]],
            })
          ).rows.length &&
          (await tx.execute("SELECT 1 FROM " + drop[1] + " LIMIT 1")).rows
            .length
        )
          throw Error("Refusing populated placeholder");
        await tx.execute(sql);
      }
      await tx.execute({
        sql: "INSERT INTO cloud_sqlite_migrations(name) VALUES(?)",
        args: [history.steps[i].name],
      });
    }
    await tx.commit();
  } finally {
    tx.close();
  }
}
