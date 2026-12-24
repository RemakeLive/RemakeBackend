import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Library } from "./library";
function fixture() {
  const db = new Database();
  db.exec(readFileSync("schema.sql", "utf8"));
  db.exec(
    "CREATE TABLE user(id TEXT PRIMARY KEY); INSERT INTO user VALUES('owner'),('reviewer'),('other'); INSERT INTO cloud_account_roles VALUES('reviewer','moderator')",
  );
  return {
    db,
    owner: new Library(db, "owner"),
    other: new Library(db, "other"),
    reviewer: new Library(db, "reviewer"),
  };
}
function template(id: string, title: string) {
  return {
    templateVersion: 1,
    id,
    title,
    event: { name: "Chat", trigger: "chat" },
    actions: [{ name: "Log", typeId: "log", config: {} }],
  };
}
test("sqlite_library_create_update_versions_and_delete", () => {
  const { db, owner } = fixture();
  const result = owner.create("template", template("template-one", "One"));
  const { id } = result;
  expect(result.revision).toBe(1);
  expect(owner.list("owner").items).toHaveLength(1);
  expect(owner.list("owner", "q=one").items).toHaveLength(1);
  expect(owner.update(id, 1n, template("template-one", "Two")).revision).toBe(
    2,
  );
  expect(() => owner.update(id, 1n, template("template-one", "Three"))).toThrow(
    "conflict",
  );
  expect(owner.versions(id).items).toHaveLength(2);
  expect(owner.get(id, 1).title).toBe("One");
  expect(owner.export()).toHaveLength(2);
  owner.delete(id, 2n);
  expect(() => owner.get(id)).toThrow("notFound");
  db.close();
});
test("sqlite_library_publication_requires_independent_reviewer_and_hides_provenance", () => {
  const { db, owner, other, reviewer } = fixture();
  const { id } = owner.create(
    "template",
    template("template-two", "Moderated"),
  );
  expect(owner.transition(id, 1, "submit")).toBeFalse();
  expect(() => owner.transition(id, 1, "approve", "self")).toThrow("forbidden");
  expect(reviewer.list("queue").items).toHaveLength(1);
  reviewer.transition(id, 1, "approve", "ok");
  const pub = other.get(id, undefined, true);
  expect(pub.revision).toBe(1);
  expect(other.list("public").items).toHaveLength(1);
  expect(pub.forkOf).toBeUndefined();
  const fork = other.fork(id);
  expect(fork.forkOf?.documentId).toBe(id);
  other.transition(fork.id, 1, "submit");
  reviewer.transition(fork.id, 1, "approve", "ok");
  expect(owner.get(fork.id, 1, true).forkOf).toBeUndefined();
  owner.transition(id, 1, "withdraw", "mine");
  expect(() => other.get(id, undefined, true)).toThrow("notFound");
  expect(() => other.get(id, 1, true)).toThrow("notFound");
  db.close();
});
import { Catalog } from "./catalog";
test("sqlite_catalog_v3_document_pages_filter_owner_and_publication", async () => {
  const { db } = fixture();
  const id = crypto.randomUUID(),
    now = new Date().toISOString();
  db.run(
    "INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,published_revision,created_at) VALUES(?,'owner','template','template-one',1,1,?)",
    [id, now],
  );
  db.run(
    "INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at) VALUES(?,1,'Public',?,?,'published',?)",
    [
      id,
      JSON.stringify({ id: "template-one", description: "Find me" }),
      "b".repeat(64),
      now,
    ],
  );
  const pub = new Catalog(db),
    own = new Catalog(db, "owner");
  expect(await pub.rows("template", "find", "", 10)).toHaveLength(1);
  expect((await pub.get(id, "template"))?.identity.id).toBe(id);
  expect(await own.rows("template", "pub", "", 10)).toHaveLength(1);
  expect((await own.rows(null, null, "", 1, id))[0].slug).toBe("template-one");
  expect(
    await new Catalog(db, "other").rows(null, null, "", 1, id),
  ).toHaveLength(0);
  db.close();
});
