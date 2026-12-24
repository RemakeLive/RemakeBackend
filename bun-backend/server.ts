import { connect } from "./postgres";
import { Database } from "bun:sqlite";
import { create } from "./app";
import { connectLocal } from "./local";
import { resolve } from "node:path";
const {
  BUN_DATA_DIR: dir,
  BUN_BACKEND_SECRET: secret,
  ADMIN_DIST_DIR,
} = process.env;
const port = Number(process.env.PORT ?? 3000);
const mode = process.argv[2] ?? "serve";
const pg = process.env.BUN_TEST_DATABASE_URL;
if (
  !dir === !pg ||
  !secret ||
  !["serve", "migrate"].includes(mode) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535 ||
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_ENVIRONMENT_NAME ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.RAILWAY_SERVICE_ID ||
  process.env.DATABASE_URL
)
  throw Error("Expected isolated loopback configuration and valid PORT");
console.log('startup mode mode="' + mode + '"');
process.umask(0o077);
const db = pg
  ? connect(pg)
  : connectLocal("sqlite:" + resolve(dir!, "experimental.sqlite"));
const close = () => (db instanceof Database ? db.close() : db.end());
const origin = "http://127.0.0.1:" + port;
const app = await create(
  db,
  origin,
  secret,
  ADMIN_DIST_DIR,
  process.env.BUN_TEST_INTEGRATION_KEY,
);
if (mode === "migrate") {
  await close();
  console.log("migrations applied; exiting without starting the HTTP server");
} else {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 1024 * 1024,
    fetch(req) {
      if (req.headers.get("host") !== "127.0.0.1:" + port)
        return new Response(null, { status: 403 });
      return app.fetch(req);
    },
  });
  console.log("Listening on", origin);
  const stop = async () => {
    await server.stop(false);
    await close();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
