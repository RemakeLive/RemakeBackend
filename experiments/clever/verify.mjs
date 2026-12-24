import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const { instantiate } = await import(pathToFileURL(process.argv[2]));
const wasm = await WebAssembly.instantiate(readFileSync(process.argv[3]));
for (const impl of [instantiate().api, wasm.instance.exports]) {
  for (const n of [...Array.from({length: 1025}, (_, i) => BigInt(i)), 2n**63n - 1n, 2n**64n - 1n]) {
    assert.equal(impl.notification_limit(0, n), 50n);
    assert.equal(impl.notification_limit(1, n), n < 1n ? 1n : n > 100n ? 100n : n);
    assert.equal(impl.review_scan(n), n === 0n ? 1n : n * 8n > 500n ? 500n : n * 8n);
  }
}
console.log("JS and direct Wasm passed 1,027 inputs each");
