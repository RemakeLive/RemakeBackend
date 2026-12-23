import { createApp } from "./app";
import { parseConfig } from "./config";
import { createReadiness } from "./db";

const config = parseConfig(process.env);
const readiness = createReadiness(config.databaseUrl, config.tursoAuthToken);
const app = createApp(readiness);

const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch });
console.log(`cloud-api (ts/bun) listening on http://${server.hostname}:${server.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    server.stop(true);
    await readiness.close();
    process.exit(0);
  });
}
