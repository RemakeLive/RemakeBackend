import { Database } from "bun:sqlite";
import { Pool } from "pg";
import { connect } from "./postgres";
import { create } from "./app";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
const dir = mkdtempSync("./routes-");
const pg = process.argv[2] === "pg";
const admin = pg ? connect(process.env.BUN_PG_FIXTURE!) : null;
let created = false;
const name = "bun_test_" + crypto.randomUUID().replaceAll("-", "");
try {
  mkdirSync(dir + "/assets");
  writeFileSync(dir + "/index.html", "fixture");
  let db: Database | Pool;
  if (admin) {
    const url = new URL(process.env.BUN_PG_FIXTURE!);
    url.pathname = "/" + name;
    await admin.query("CREATE DATABASE " + name);
    created = true;
    db = connect(url.href);
  } else db = new Database();
  try {
    const app = await create(
      db,
      "http://127.0.0.1:3000",
      crypto.randomUUID(),
      dir,
    );
    const entries = app.routes
      .filter((r) => r.method !== "ALL")
      .map((r) => r.method + " " + r.path);
    console.log(JSON.stringify([...new Set(entries)].sort(), null, 2));
  } finally {
    if (db instanceof Pool) await db.end();
    else db.close();
  }
} finally {
  rmSync(dir, { recursive: true });
  if (admin)
    try {
      if (created) await admin.query("DROP DATABASE " + name);
    } finally {
      await admin.end();
    }
}
