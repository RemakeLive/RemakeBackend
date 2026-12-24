import { Database } from "bun:sqlite";
import history from "./sqlite-history.json";

// The fresh trace does not emit ALTERs that only run against older column layouts.
export function statements(step: number) {
  const sql = history.steps[step - 1].sql;
  if (step === 13 || step === 17) return history.steps[step - 2].sql;
  if (step === 19)
    return [
      "ALTER TABLE cloud_remote_rtc_negotiations ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
    ];
  return sql;
}
function applied(db: Database) {
  const rows = db
    .query<{ name: string }, []>(
      "SELECT name FROM cloud_sqlite_migrations ORDER BY name",
    )
    .all();
  if (rows.some((r, i) => r.name !== history.steps[i]?.name))
    throw Error("Unexpected SQLite migration ledger");
  return rows.length;
}
export function completeHistory(db: Database) {
  return applied(db) === history.steps.length;
}
// Use only with an isolated reference fixture or a new, authenticated Bun store.
// Existing Bun stores created from the flattened schema stay on their own ledger.
export function migrateHistory(
  db: Database,
  through = history.steps.length,
  bunPlan = false,
) {
  if (
    !Number.isInteger(through) ||
    through < 0 ||
    through > history.steps.length
  )
    throw Error("Invalid migration boundary");
  db.transaction(() => {
    db.run(history.ledger);
    const count = applied(db);
    if (count > through) throw Error("Downgrade refused");
    for (let i = count; i < through; i++) {
      for (const statement of statements(i + 1)) {
        const alter = /^ALTER TABLE ("user"|\w+) ADD COLUMN (\w+) /.exec(
          statement,
        );
        if (
          alter &&
          db
            .query("SELECT 1 FROM pragma_table_info(?) WHERE name=?")
            .get(alter[1].replaceAll('"', ""), alter[2])
        )
          continue;
        const drop = /^DROP TABLE IF EXISTS (cloud_\w+)$/.exec(statement);
        if (
          drop &&
          db
            .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
            .get(drop[1]) &&
          db.query("SELECT 1 FROM " + drop[1] + " LIMIT 1").get()
        )
          throw Error("Refusing populated placeholder");
        db.run(
          bunPlan && i === 6 ? statement.replace("'team'", "'max'") : statement,
        );
      }
      db.run("INSERT INTO cloud_sqlite_migrations(name) VALUES(?)", [
        history.steps[i].name,
      ]);
    }
  }).immediate();
}
// This is a projection for reference fixtures, never a way to obtain a session.
export function projectedUser(db: Database, id: string) {
  return db
    .query<
      {
        id: string;
        email: string;
        name: string;
        email_verified: number;
        image: string | null;
        additional_fields: string | null;
      },
      [string]
    >(
      'SELECT id,email,name,email_verified,image,additional_fields FROM "user" WHERE id=?',
    )
    .get(id);
}
export function projectedId(db: Database, email: string) {
  return db
    .query<{ id: string }, [string]>('SELECT id FROM "user" WHERE email=?')
    .get(email)?.id;
}
