import { createApp } from "./app";
import { parseConfig } from "./config";
import { createDb, createReadiness } from "./db";
import { migrate } from "./db/migrate";

const config = parseConfig(process.env);
const { client } = createDb(config.databaseUrl, config.tursoAuthToken);
await migrate(client);
const readiness = createReadiness(config.databaseUrl, config.tursoAuthToken);
const app = createApp({
  ready: readiness.ready,
  client,
  allowSeed: process.env.ALLOW_TEST_SEED === "1",
});

const relayHub = (app as any).relayHub;
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/api/v3/remote/socket") {
      const origin = req.headers.get("origin");
      const trusted = [process.env.APP_ORIGIN?.trim()].filter(Boolean) as string[];
      if (origin !== null && !trusted.includes(origin)) {
        return Response.json(
          { code: "forbidden", requestId: crypto.randomUUID(), messageKey: "api.forbidden", retryable: false },
          { status: 403 },
        );
      }
      if (!relayHub || !(server.upgrade as any)(req, { data: {} })) {
        return Response.json(
          { code: "misconfigured", requestId: crypto.randomUUID(), messageKey: "api.misconfigured", retryable: false },
          { status: 503 },
        );
      }
      return undefined;
    }
    return app.fetch(req, server);
  },
  websocket: {
    open(ws) { relayHub?.wsOpen(ws); },
    message(ws, message) { void relayHub?.wsMessage(ws, message); },
    close(ws) { void relayHub?.wsClose(ws); },
  },
});
console.log(`cloud-api (ts/bun) listening on http://${server.hostname}:${server.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    server.stop(true);
    await readiness.close();
    client.close();
    process.exit(0);
  });
}
