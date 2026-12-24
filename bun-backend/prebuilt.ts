import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pgrust } from "./diagnostics";
import { z } from "zod";
const location = ".devtools/bin/pgrust";
function regular(path: string) {
  if (!lstatSync(path).isFile()) throw Error("Regular file required");
  return path;
}
function directory(path: string) {
  if (!lstatSync(path).isDirectory()) throw Error("Directory required");
}
function copy(source: string, dest: string) {
  directory(source);
  mkdirSync(dest, { mode: 0o700 });
  const names = readdirSync(source);
  if (!names.length && source.endsWith("/share")) throw Error("Empty share");
  for (const name of names) {
    const from = join(source, name),
      to = join(dest, name);
    if (lstatSync(from).isDirectory()) copy(from, to);
    else copyFileSync(regular(from), to);
  }
}
export function features(source: string) {
  const file = join(source, "crates/backend/main/main_main/Cargo.toml");
  if (!existsSync(file)) return [];
  const data = Bun.TOML.parse(readFileSync(regular(file), "utf8")) as {
    features?: Record<string, unknown>;
  };
  return Array.isArray(data.features?.full) ? ["main_main/full"] : [];
}
const manifest = z.object({
  schema_version: z.literal(1),
  engine: z.literal("pgrust"),
  version: z.string().refine(pgrust),
  source_commit: z.string().nullable(),
  source_dirty: z.boolean(),
  binary_path: z.literal(location + "/postgres"),
  binary_sha256: z.string(),
  tree_sha256: z.string(),
  source_type: z.string(),
  build_profile: z.string(),
  features: z.array(z.string()),
  installed_at: z.string(),
});
const digest = (file: string) =>
  createHash("sha256")
    .update(readFileSync(regular(file)))
    .digest("hex");
type Hash = (path: string, skip: string[]) => string;
export function verify(root: string, hash: Hash, deep = true) {
  const dir = join(root, location);
  if (!existsSync(join(dir, "postgres")))
    throw Error("Missing pgrust. Run db install --from-dir <trusted-release>");
  for (const part of [
    ".devtools",
    ".devtools/bin",
    location,
    location + "/share",
  ])
    directory(join(root, part));
  const m = manifest.parse(
    JSON.parse(readFileSync(regular(join(dir, "manifest.json")), "utf8")),
  );
  if (
    digest(join(dir, "postgres")) !== m.binary_sha256 ||
    (deep && hash(dir, ["manifest.json"]) !== m.tree_sha256)
  )
    throw Error("Installed release does not match manifest");
  regular(join(dir, "initdb"));
  return m;
}
// Explicit local install only. Version probes run trusted release executables.
export function install(
  root: string,
  source: string,
  force: boolean,
  hash: Hash,
) {
  const dir = join(root, location),
    parent = join(root, ".devtools/bin");
  directory(join(root, ".devtools"));
  if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
  directory(parent);
  const lock = join(parent, ".install-lock");
  mkdirSync(lock, { mode: 0o700 });
  try {
    const previous = lstatSync(dir, { throwIfNoEntry: false });
    if (previous) {
      if (!force) throw Error("already installed. Use --force");
      verify(root, hash);
      if (
        existsSync(join(root, ".devtools/database")) ||
        existsSync(join(root, ".devtools/state/pgrust.pid")) ||
        existsSync(join(root, ".devtools/data")) ||
        existsSync(join(root, ".devtools/state/postgres.pid"))
      )
        throw Error("Refusing replacement with existing cluster or PID");
    }
    const src = resolve(source);
    directory(src);
    if (parent === src || parent.startsWith(src + "/"))
      throw Error("Release includes destination");
    const stage = mkdtempSync(join(parent, ".stage-")),
      old = stage + ".prior";
    try {
      for (const name of ["postgres", "initdb", "psql"]) {
        const from = join(src, name);
        if (name === "psql" && !existsSync(from)) continue;
        copyFileSync(regular(from), join(stage, name));
      }
      copy(join(src, "share"), join(stage, "share"));
      const probe = (name: string) =>
        execFileSync(join(stage, name), ["--version"], {
          cwd: stage,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          timeout: 5000,
          encoding: "utf8",
          maxBuffer: 4096,
        }).trim();
      const version = probe("postgres");
      if (!pgrust(version)) throw Error("Release does not identify as pgrust");
      probe("initdb");
      const m = manifest.parse({
        schema_version: 1,
        engine: "pgrust",
        version,
        source_commit: null,
        source_dirty: false,
        binary_path: location + "/postgres",
        binary_sha256: digest(join(stage, "postgres")),
        tree_sha256: hash(stage, ["manifest.json"]),
        source_type: "prebuilt",
        build_profile: "release",
        features: [],
        installed_at: new Date().toISOString(),
      });
      writeFileSync(join(stage, "manifest.json"), JSON.stringify(m, null, 2), {
        flag: "wx",
        mode: 0o600,
      });
      if (previous) renameSync(dir, old);
      try {
        renameSync(stage, dir);
      } catch (err) {
        if (previous) renameSync(old, dir);
        throw err;
      }
      if (previous) rmSync(old, { recursive: true });
      return m;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } finally {
    rmSync(lock, { recursive: true });
  }
}
