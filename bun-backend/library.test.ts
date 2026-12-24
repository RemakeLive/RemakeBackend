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
import { audit, repair, Integrations } from "./local-maintenance";
import { canonical } from "./portable";
import { digest } from "./wire";
test("sqlite_audit_and_repair_only_rewrite_reviewed_digest_metadata", () => {
  const { db, owner } = fixture();
  const body = {
    templateVersion: 1,
    id: "digest-test",
    title: { default: "Digest test" },
    actions: [{ name: "Action", typeId: "test.action", config: {} }],
    event: { name: "Event", trigger: "chat" },
  };
  const { id } = owner.create("template", body);
  owner.create("template", {
    ...body,
    id: "digest-test-second",
    title: { default: "Digest test second" },
  });
  const first = audit(db, 1);
  expect(first.next).not.toBeNull();
  expect(audit(db, 1, first.next!).next).toBeNull();
  const old = "0".repeat(64),
    normalized = digest(canonical(body)),
    key = { documentId: id, revision: 1 };
  db.run(
    "UPDATE cloud_library_versions SET sha256=? WHERE document_id=? AND revision=1",
    [old, id],
  );
  const page = audit(db, 100);
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ ...key, stored: old, portable: true });
  expect(() => repair(db, key, normalized, normalized, "operator")).toThrow(
    "InvalidInput",
  );
  expect(() => repair(db, key, "1".repeat(64), normalized, "operator")).toThrow(
    "Conflict",
  );
  expect(repair(db, key, old, normalized, "operator").normalized).toBe(
    normalized,
  );
  expect(
    db
      .query(
        "SELECT sha256,document FROM cloud_library_versions WHERE document_id=? AND revision=1",
      )
      .get(id),
  ).toEqual({ sha256: normalized, document: canonical(body) });
  expect(
    db
      .query(
        "SELECT count(*) n FROM cloud_library_digest_repairs WHERE document_id=? AND revision=1 AND operator='operator'",
      )
      .get(id),
  ).toEqual({ n: 1 });
  expect(audit(db, 100).items).toEqual([]);
  db.close();
});
test("sqlite_integrations_deduplicate_redact_and_retain_events", () => {
  const { db } = fixture(),
    repo = new Integrations(db, "owner"),
    other = new Integrations(db, "other"),
    id = crypto.randomUUID();
  repo.create(id, "github", "main", Buffer.from("secret"));
  expect(Buffer.from(repo.active(id)!).toString()).toBe("secret");
  expect(repo.list(10)[0]).not.toHaveProperty("secret_sealed");
  expect(other.active(id)).toBeNull();
  expect(other.revoke(id)).toBe("NotFound");
  expect(repo.record(id, "d1", { n: 1 }, 1)).toBe("Inserted");
  expect(repo.record(id, "d1", { n: 2 }, 1)).toBe("Duplicate");
  expect(repo.events(id, 10)[0].payload).toEqual({ n: 1 });
  expect(repo.record(id, "d2", { n: 2 }, 1)).toBe("Inserted");
  expect(repo.events(id, 10)).toHaveLength(1);
  expect(repo.events(id, 10)[0].delivery).toBe("d2");
  expect(other.events(id, 10)).toEqual([]);
  expect(repo.revoke(id)).toBe("Revoked");
  expect(repo.active(id)).toBeNull();
  expect(() => repo.record(id, "d3", {}, 1)).toThrow();
  db.close();
});
