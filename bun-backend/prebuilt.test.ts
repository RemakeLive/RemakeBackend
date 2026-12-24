import { test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import {
  mkdtempSync,
  writeFileSync,
  readdirSync,
  mkdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { verify } from "./prebuilt";
import { treeHash } from "./dev";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "prebuilt-"));
  roots.push(root);
  const dir = join(root, ".devtools/bin/pgrust");
  function release(name: string, version: string, share = true) {
    const path = join(root, name);
    mkdirSync(path);
    for (const bin of ["postgres", "initdb"])
      writeFileSync(join(path, bin), '#!/bin/sh\necho "' + version + '"\n', {
        mode: 0o700,
      });
    if (share) {
      mkdirSync(join(path, "share"));
      writeFileSync(join(path, "share/data"), "fixture");
    }
    return path;
  }
  function db(...args: string[]) {
    const r = Bun.spawnSync([process.execPath, "dev.ts", "db", ...args], {
      env: { ...process.env, REMAKE_DEV_ROOT: root },
    });
    if (r.exitCode) throw Error(r.stderr.toString());
    return JSON.parse(r.stdout.toString());
  }
  const start = () =>
    db("install", "--from-dir", release("good", "pgrust 9.9-test"));
  return { root, dir, release, db, start };
}
test("a_failed_install_keeps_the_previous_one", () => {
  const { root, db, start, release } = fixture(),
    first = start();
  expect(() =>
    db(
      "install",
      "--from-dir",
      release("bad", "postgres (PostgreSQL) 18"),
      "--force",
    ),
  ).toThrow("does not identify as pgrust");
  expect(db("verify")).toEqual(first);
  expect(readdirSync(join(root, ".devtools/bin"))).toEqual(["pgrust"]);
});
test("installing_twice_needs_force_and_a_failed_upgrade_keeps_the_working_install", () => {
  const { root, db, start } = fixture(),
    first = start();
  expect(() => db("install", "--from-dir", join(root, "good"))).toThrow(
    "already installed",
  );
  const empty = join(root, "empty");
  mkdirSync(empty);
  expect(() => db("upgrade", "--from-dir", empty, "--force")).toThrow();
  expect(db("verify")).toEqual(first);
});
test("a_release_without_share_is_refused", () => {
  const { release, db } = fixture();
  expect(() =>
    db("install", "--from-dir", release("bad", "pgrust 1.0", false)),
  ).toThrow("share");
});
test("missing_binary_gives_the_install_instruction_and_never_builds", () => {
  const { db, dir } = fixture();
  expect(() => db("verify")).toThrow("db install");
  expect(existsSync(dir)).toBe(false);
});
test("modifying_the_backend_never_changes_the_installed_binary_or_its_hash", () => {
  const { root, start, db } = fixture(),
    first = start();
  for (const f of ["crates/cloud-api/src/main.rs", "target/debug/cloud-api"]) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), "rebuilt");
  }
  const after = db("verify");
  expect(after).toEqual(first);
  expect(after.binary_sha256).toBe(first.binary_sha256);
});
test("install_verify_and_detect_tampering", () => {
  const { root, start, db, dir } = fixture(),
    first = start();
  expect(first).toMatchObject({
    engine: "pgrust",
    version: "pgrust 9.9-test",
    binary_path: ".devtools/bin/pgrust/postgres",
  });
  expect(db("verify")).toEqual(first);
  writeFileSync(join(root, "backend.rs"), "fn changed() {}");
  expect(db("verify").binary_sha256).toBe(first.binary_sha256);
  writeFileSync(join(dir, "postgres"), "changed");
  expect(() => verify(root, treeHash, false)).toThrow("does not match");
});
test("features_are_detected_from_the_source_manifest", () => {
  const { root, db } = fixture(),
    path = join(root, "crates/backend/main/main_main");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "Cargo.toml"), '[features]\nfull = ["x"]');
  expect(db("features")).toEqual(["main_main/full"]);
  writeFileSync(join(path, "Cargo.toml"), "[features]\ndefault = []");
  expect(db("features")).toEqual([]);
});
import { listening } from "./diagnostics";
import { createServer } from "node:net";
import { once } from "node:events";
async function reserve(root: string) {
  const server = createServer((socket) => socket.end()).listen(0, "127.0.0.1");
  await once(server, "listening");
  const a = server.address();
  if (!a || typeof a === "string") throw Error("missing address");
  writeFileSync(join(root, "devtools.toml"), "[database]\nport = " + a.port);
  return { server, port: a.port };
}
test("a_port_held_by_another_server_is_neither_reused_nor_touched", async () => {
  const { root, db, start } = fixture();
  start();
  const { server, port } = await reserve(root);
  try {
    expect(() => db("up")).toThrow("did not start");
    expect(existsSync(join(root, ".devtools/state/pgrust.pid"))).toBe(false);
    expect(existsSync(join(root, ".devtools/database/dev/PG_VERSION"))).toBe(
      false,
    );
    expect(await listening(port)).toBe(true);
  } finally {
    server.close();
  }
});
test("reset_refuses_without_yes_and_never_touches_the_dev_database", async () => {
  const { root, db, start } = fixture();
  start();
  const { server } = await reserve(root);
  server.close();
  expect(() => db("reset")).toThrow("--yes");
  expect(() => db("reset", "--yes")).toThrow("not running");
});
test("only_a_listening_port_is_reported_busy", async () => {
  const child = Bun.spawn(
    [
      "python3",
      "-u",
      "-c",
      `import socket
s=socket.socket()
s.bind(('127.0.0.1',0))
print(s.getsockname()[1])
input()
s.listen(1)
print('ready')
input()`,
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = child.stdout.getReader();
  try {
    const port = Number(new TextDecoder().decode((await reader.read()).value));
    expect(await listening(port)).toBe(false);
    child.stdin.write("\n");
    await child.stdin.flush();
    expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
      "ready",
    );
    expect(await listening(port)).toBe(true);
  } finally {
    child.stdin.end();
    child.kill();
    await child.exited;
  }
});
