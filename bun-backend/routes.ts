import { Database } from "bun:sqlite";
import { create } from "./app";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
const dir = mkdtempSync("./routes-");
try {
  mkdirSync(dir + "/assets");
  writeFileSync(dir + "/index.html", "fixture");
  const db = new Database();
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
  db.close();
} finally {
  rmSync(dir, { recursive: true });
}
