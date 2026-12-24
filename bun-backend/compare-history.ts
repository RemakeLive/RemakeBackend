// Run only on a disposable file created by the reference migrate command.
import { Database } from "bun:sqlite";
import { migrateHistory } from "./history";
import { deepStrictEqual } from "node:assert";
const db = new Database(),
  ref = new Database(Bun.argv[2], { readonly: true });
try {
  migrateHistory(db);
  for (const sql of [
    "SELECT name,sql FROM sqlite_master WHERE name GLOB 'cloud_*' ORDER BY name",
    "SELECT name FROM cloud_sqlite_migrations ORDER BY rowid",
  ]) {
    const rows = db.query(sql).all();
    deepStrictEqual(rows, ref.query(sql).all());
    console.log(sql, rows.length, "identical rows");
  }
} finally {
  db.close();
  ref.close();
}
