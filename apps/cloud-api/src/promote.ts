import { spawn } from "node:child_process";

/**
 * Generation promotion support: talks to the Rust signer sidecar
 * (`crates/signer-sidecar`, line-delimited JSON over stdin/stdout) when
 * SIGNER_SIDECAR_BIN is configured. Without it the generation is stored
 * unsigned and marked as such — catalog/registry serving still work, but
 * native clients that verify root signatures will (correctly) refuse it.
 */
export interface SidecarPubkey { keyId: string; fingerprint: string; publicKey: string }

function runSidecar(bin: string, request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("sidecar timeout")); }, 10_000);
    let out = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => {
      clearTimeout(timer);
      const line = out.split("\n").find((l) => l.trim().length > 0);
      if (!line) return reject(new Error("sidecar produced no output"));
      try {
        const parsed = JSON.parse(line) as any;
        if (parsed.error) return reject(new Error(String(parsed.error)));
        resolve(parsed);
      } catch {
        reject(new Error("sidecar returned invalid JSON"));
      }
    });
    child.stdin.write(`${JSON.stringify(request)}\n`);
    child.stdin.end();
  });
}

export async function sidecarPubkey(bin: string): Promise<SidecarPubkey> {
  return runSidecar(bin, { op: "pubkey" }) as Promise<SidecarPubkey>;
}

export async function sidecarSign(bin: string, message: Uint8Array): Promise<string> {
  const res = await runSidecar(bin, {
    op: "sign",
    messageB64: Buffer.from(message).toString("base64"),
  });
  return String(res.signatureB64);
}
