import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Assets, label } from "./assets";
test("labels_are_trimmed_bounded_and_free_of_control_characters", () => {
  expect(label("  Logo  ")).toBe("Logo");
  expect(label("Logotipo ñ 🎉")).toBe("Logotipo ñ 🎉");
  expect(label("a".repeat(120))).toHaveLength(120);
  for (const bad of [
    "",
    "   ",
    "a\nb",
    "tab\there",
    "nul\0",
    "esc\x1b",
    "c1\x85x",
    "se\u2028p",
    "a".repeat(121),
  ])
    expect(() => label(bad)).toThrow();
});
test("sqlite_assets_upload_read_rename_and_guarded_delete", () => {
  const db = new Database();
  db.exec(readFileSync("schema.sql", "utf8"));
  const repo = new Assets(db, "owner");
  const put = (name: string | null) =>
    repo.upload(
      Buffer.from("png"),
      "a".repeat(64),
      { mime: "image/png", width: 1, height: 1 },
      name,
      { maxAssets: 10, maxAssetsBytes: 1024 },
    );
  const r = put("hero");
  expect(r.created).toBeTrue();
  expect(put(null).created).toBeFalse();
  const id = r.item.id;
  expect(Buffer.from(repo.read(id).content).toString()).toBe("png");
  expect(repo.rename(id, "renamed").label).toBe("renamed");
  db.run(
    "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,created_at) VALUES('doc','owner','overlay','test','now')",
  );
  db.run(
    "INSERT INTO cloud_library_versions(document_id,revision,document,title,sha256,created_at) VALUES('doc',1,?,'test','','now')",
    [JSON.stringify({ elements: [{ assetId: id }] })],
  );
  expect(() => repo.remove(id)).toThrow("conflict");
  db.close();
});
import { uuidKey } from "./pg-media";
test("uuid_key_expression_strips_every_accepted_spelling", () => {
  const sql = uuidKey("x");
  for (const text of ["'urn:uuid:'", "'{'", "'}'", "lower(x)"])
    expect(sql).toContain(text);
  expect(sql.startsWith("replace(")).toBe(true);
});
