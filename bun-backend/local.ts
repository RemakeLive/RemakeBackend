import { Database, SQLiteError } from "bun:sqlite";
import { lstatSync, mkdirSync, openSync, closeSync, constants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
export function unique(e: unknown) {
  return (
    e instanceof SQLiteError &&
    ["SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY"].includes(
      e.code ?? "",
    )
  );
}
export function connectLocal(url: string) {
  if (url === "sqlite::memory:") return new Database();
  if (
    !url.startsWith("sqlite:/") ||
    url.startsWith("sqlite://") ||
    /[?#\0]/.test(url)
  )
    throw Error("Expected private SQLite path");
  const path = url.slice(7),
    dir = dirname(path);
  if (!isAbsolute(path)) throw Error("Expected absolute path");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077)
    throw Error("Private directory required");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (
      file &&
      (!file.isFile() ||
        file.nlink !== 1 ||
        file.uid !== st.uid ||
        file.mode & 0o077)
    )
      throw Error("Unsafe database path");
  }
  closeSync(
    openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    ),
  );
  return new Database(path, { readwrite: true });
}
