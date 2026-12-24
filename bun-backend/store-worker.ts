import { ClientStore } from "./client-store";
import { stage } from "./client-state";
import { existsSync, writeFileSync } from "node:fs";
const [root, mode, id] = process.argv.slice(2);
const store = new ClientStore(
  root,
  mode === "legacy"
    ? undefined
    : { origin: "https://cloud.example", accountId: "account" },
);
if (mode === "busy") {
  if (store.lock(true) || store.lock()) throw Error("Lock contention missing");
  console.log("contention-checked");
} else {
  const { state, generation } = store.load()!;
  const pluginId = mode === "legacy" ? "acme.plugin" : "test.plugin";
  stage(state, "plugin-selections", pluginId, {
    schemaVersion: 1,
    pluginId,
    version: mode === "legacy" ? id + ".0.0" : "1.0.0",
    enabled: id === "2",
  });
  writeFileSync(root + "/ready" + id, "");
  for (let i = 0; i < 2000 && !existsSync(root + "/go"); i++)
    await Bun.sleep(2);
  if (!existsSync(root + "/go")) throw Error("Barrier timed out");
  let status = "ok";
  try {
    store.save(generation, state);
  } catch (e) {
    status = (e as Error).message;
  }
  console.log(
    JSON.stringify({
      status,
      pending: state.entries.filter((e) => e.pending).length,
    }),
  );
}
