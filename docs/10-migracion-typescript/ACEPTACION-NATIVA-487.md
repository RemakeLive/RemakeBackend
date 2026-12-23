# Runbook: aceptación nativa del #487 contra el clon TS/Bun

Audiencia: un modelo o humano **con GUI real** (puede manejar la app
TikTools con clicks y OBS Studio abierto). Todo lo que no necesita GUI
ya está ejecutado y verificado el 2026-12-23; este documento lleva la
verificación hasta el render en OBS.

## Ya verificado (no repetir)

- Clon TS/Bun completo pusheado en la rama `feat/typescript-bun-backend`
  (commit `48258b5` y siguientes): `bun test` 38/38, typecheck limpio.
- El `cloud-client` exacto que distribuye la app (rev `8eacc62` de
  RemakeLive/RemakeBackend) pasa `real_backend_epoch_contract` contra
  Bun+SQLite. También pasa con el cliente HEAD.
- La app compila (`cargo build -p tiktools-desktop`) y arranca contra el
  origen local: WebView `frontend-ready`, IPC restaurado (log
  `tiktools.log`). Detalle de staging abajo: sin `target/debug/web`
  la app muere con "TikTools frontend assets were not found".
- Generación firmada de punta a punta por API: publisher → key →
  upload → release → moderación → promote con sidecar Rust →
  `manifest.sig` válido (ed25519 sobre el manifiesto, verificado).

## 0. Construir sidecar y clave raíz (una vez)

```bash
# En RemakeBackend
cargo build -p signer-sidecar --locked

# Clave raíz de firma de generaciones (persistir el archivo entre corridas)
printf '{"op":"generate","keyId":"root-test"}\n' \
  | SIGNER_ALLOW_GENERATE=1 ./target/debug/signer-sidecar \
  | python3 -c "import sys,json; d=json.loads([l for l in sys.stdin if l.strip()][0]); open('/tmp/accept/signer.key','w').write(json.dumps(d['keyFile']))"
```

Anotar el `fingerprint`/`publicKey` que devuelve `{"op":"pubkey"}` con
`SIGNER_KEY_FILE=/tmp/accept/signer.key`: es la clave contra la que la
app verificará la firma instalada. Si se regenera la clave, hay que
re-promocionar (ver paso 2).

## 1. Levantar el backend Bun en el puerto 3000

La app en debug acepta `TIKTOOLS_CLOUD_ORIGIN=local`, que resuelve a
`http://127.0.0.1:3000` hardcodeado. Por eso el backend va en `:3000`
(o exportar el origen explícito `TIKTOOLS_CLOUD_ORIGIN=http://127.0.0.1:<puerto>`).

```bash
# En RemakeBackend/apps/cloud-api (instalar deps la primera vez)
mkdir -p /tmp/accept && rm -f /tmp/accept/db.sqlite
PORT=3000 \
DATABASE_URL=file:/tmp/accept/db.sqlite \
ALLOW_TEST_SEED=1 \
SIGNER_SIDECAR_BIN=$PWD/../../target/debug/signer-sidecar \
SIGNER_KEY_FILE=/tmp/accept/signer.key \
SIGNER_ALLOW_GENERATE=1 \
bun src/index.ts
# → "cloud-api (ts/bun) listening on http://0.0.0.0:3000"
```

Seed de usuarios para tests de epoch (opcional):

```bash
curl -s -X POST http://127.0.0.1:3000/test/seed-users \
  -H 'content-type: application/json' -d '{"count":2}'
```

## 2. Sembrar una generación **firmada** con un plugin real

No usar bytes de juguete para la aceptación: la app va a cargar el
paquete. Elegir un `.plugin` real del repo de la app y leer su
manifiesto (id/version/target) del zip:

```bash
# En Tiktok-Live-APPv3
ls dist/plugins/
unzip -l dist/plugins/<archivo>.plugin | head
unzip -p dist/plugins/<archivo>.plugin plugin.json   # o manifest.json
```

Después correr el flujo completo (script al final de este documento):
sign-up owner+admin → rol admin en DB → publisher → approve → step-up
password → challenge+registro de key ed25519 → approve de key → upload
del archivo real (sha256/size del archivo) → release con el
`pluginId`/`version`/`target` del manifiesto → decisión de moderación
`approve` → `POST /api/v1/admin/registry/promote` (firma con el sidecar).

Verificar antes de seguir:

```bash
curl -s http://127.0.0.1:3000/api/v1/registry/current
# → {"generation":N,...} 
curl -s http://127.0.0.1:3000/api/v1/registry/generations/N/files/manifest.sig
curl -s http://127.0.0.1:3000/api/v1/registry/generations/N/files/manifest.json -o /tmp/accept/manifest.json
curl -s http://127.0.0.1:3000/api/v2/catalog/plugins
# → items[0] con el plugin sembrado y generation N
```

Y la firma, exacta, con Bun:

```bash
bun -e '
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
const manifest = readFileSync("/tmp/accept/manifest.json");
const sig = Buffer.from(readFileSync("/tmp/accept/manifest.sig","utf8").trim(), "base64");
const raw = Buffer.from(process.env.ROOT_PUBKEY_B64, "base64");
const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100","hex"), raw]), format: "der", type: "spki" });
console.log("SIGNATURE_VALID:", verify(null, manifest, key, sig));'
# → true
```

Promote devuelve `{"signed":true,"indexKeyId":"root-test",...}`.
Si `signed:false`, el sidecar no está configurado: revisar
`SIGNER_SIDECAR_BIN`/`SIGNER_KEY_FILE` del proceso Bun (paso 1), no de
este shell.

## 3. Compilar la app con su frontend junto al ejecutable

El shell busca `web/index.html` **al lado del ejecutable**:

```bash
# En Tiktok-Live-APPv3 (node_modules ya instalado en esta máquina)
bun run build            # puede tardar >280s; NO usar timeout corto.
                         # Deja dist/web/index.html aunque el script se corte en cargo.
bun scripts/sync-web-assets.ts target/debug/web
cargo build -p tiktools-desktop
ls target/debug/web/index.html   # debe existir, si no: frontend assets error
```

Error típico si falta: "TikTools frontend assets were not found …
Expected web directory: …/target/debug/web". Arreglo: repetir el
`sync-web-assets` con destino `target/debug/web` (sin argumento
sincroniza a `target/release/web`).

## 4. Lanzar la app contra el clon (perfil desechable)

```bash
mkdir -p /tmp/accept/home
HOME=/tmp/accept/home TIKTOOLS_CLOUD_ORIGIN=local \
  /home/meme/Documentos/GitHub/Tiktok-Live-APPv3/target/debug/tiktools-desktop
```

- `TIKTOOLS_CLOUD_ORIGIN=local` solo aplica en builds debug. En release
  hay que compilar con el origen o usar el feature `e2e-cloud-origin`
  con `TIKTOOLS_E2E_CLOUD_ORIGIN=http://127.0.0.1:3000` (solo loopback).
- Un `HOME` aislado por corrida = perfil desechable, como pide el #487.
- Log de la app: `~/.local/share/TikTools/logs/tiktools.log`. Debe
  aparecer `WebView frontend-ready: page Ready, IPC delivery restored`.
- Dejar OBS Studio cerrado en este paso; se abre en la casilla 2.

## 5. Checklist del #487, casilla por casilla

Para cada casilla: acción en la UI → resultado esperado → evidencia
(mínimo: captura + línea de log o respuesta de API).

### 5.1 Backup y revisiones Cloud

1. Crear/abrir un documento overlay en la app y guardar (revisión v1).
2. Hacer backup Cloud desde la app (owner-confirmed) y listar backups:
   debe aparecer el backup con su revisión.
3. Borrar o renombrar el documento local; restaurar el backup
   confirmando en el diálogo.
4. Verificar: mismo ID de documento que antes de borrar, y la misma
   URL de OBS sigue abriendo el documento (pegar la URL en un browser
   o en OBS: debe cargar, no 404).
5. Evidencia: capturas de listado de backups, del restore y de la URL
   cargando; log de la app sin errores de sync.

### 5.2 Recuperar salida OBS faltante o stale

1. Con OBS abierto, agregar la URL del overlay recuperado como fuente
   de navegador.
2. Borrar el artefacto local de salida en la app (o dejarlo stale) y
   regenerar desde la app.
3. Verificar: OBS vuelve a renderizar en la **misma URL**, sin tocar
   la fuente en OBS. Captura de OBS con el overlay visible.

### 5.3 Ranking / competencia

1. Abrir el setup de ranking y usar find-or-create con un `rankingId`
   nuevo; crear la competición/reveal.
2. Copiar el flujo completo (no solo el ID): el destino debe quedar
   creado y vinculado.
3. Verificar: la URL de OBS devuelta corresponde a los IDs pedidos
   (comparar contra el documento en la app: mismo rankingId).

### 5.4 Aceptación de release (la crítica)

1. En la app, ir al Catálogo e **instalar el plugin firmado** de la
   generación del paso 2. Esperado: instala y la verificación de firma
   pasa (si falla "signature", revisar paso 2: clave raíz distinta o
   generación sin firmar; no seguir con una instalación forzada).
2. Verificar grants: acción protegida del publisher (p. ej. aprobar
   key o enroll) debe pedir step-up; completar step-up por password y,
   si está configurado Google, por OAuth. Esperado: grant emitido y
   acción permitida solo con grant fresco de la misma sesión.
3. Abrir un documento existente (o el del plugin), editar, guardar,
   cerrar, reabrir: el contenido persiste (revisión incrementada).
4. Clipboard nativo: copiar desde la app y pegar en otra aplicación.
5. Preview nativo del documento sin abrir OBS.
6. Backup + restore del perfil completo y re-verificar 5.1–5.3.
7. Evidencia: capturas de instalación, del diálogo de grants, de
   preview y de OBS renderizando el overlay del plugin instalado.

## 6. Cierre del issue

Al terminar, dejar en el #487:

- Generación promovida (`generation`, `signed:true`, `indexKeyId`),
  fingerprint de la raíz y salida `SIGNATURE_VALID: true`.
- Capturas de 5.1–5.4 con el log de la app (sin tokens).
- System info: commit del clon (`48258b5` o el posterior), commit de
  la app, y versión de OBS.
- Recién entonces tildar las casillas y cerrar.

## Troubleshooting

| Síntoma | Causa probable | Arreglo |
| --- | --- | --- |
| "frontend assets were not found" | Falta `target/debug/web` | `bun scripts/sync-web-assets.ts target/debug/web` |
| App no encuentra Cloud / login falla | Origen distinto a :3000 o build release | `TIKTOOLS_CLOUD_ORIGIN=local` solo debug; verificar `curl :3000/test/seed-users` |
| Instalación rechazada por firma | Generación sin firmar o clave raíz distinta | Re-promocionar con sidecar (paso 2) y verificar `manifest.sig` |
| Promote devuelve `signed:false` | `SIGNER_SIDECAR_BIN` no llegó al proceso Bun | Exportarlo en el paso 1 y reiniciar el server |
| `sync-web` sincronizó a `release/` | Destino por defecto | Pasar `target/debug/web` explícito |

## Apéndice A — script de seeding firmado (Bun)

Guardar como `seed-flow.ts` dentro de `apps/cloud-api` (para resolver
`@libsql/client`) y correr con `bun seed-flow.ts`. Reemplazar el
contenido de juguete por el archivo `.plugin` real y su
`pluginId`/`version`/`target` reales.

```ts
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";

const BASE = "http://127.0.0.1:3000";
const PW = "correct horse battery";
const CONTENT = readFileSync(process.env.PLUGIN_FILE!);
const PLUGIN = { id: process.env.PLUGIN_ID!, version: process.env.PLUGIN_VERSION!, target: process.env.PLUGIN_TARGET ?? "any" };

async function req(path: string, opts: any = {}, expectStatus?: number) {
  const r = await fetch(BASE + path, opts);
  const text = await r.text();
  if (expectStatus !== undefined && r.status !== expectStatus)
    throw new Error(`${path} -> ${r.status}: ${text.slice(0, 300)}`);
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const post = (path: string, body: unknown, token?: string, expectStatus = 201, extra: any = {}) =>
  req(path, { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    body: JSON.stringify(body) }, expectStatus);
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const signUp = async (email: string) => {
  const r = await post("/api/auth/sign-up/email", { email, password: PW, name: email }, undefined, 200);
  return { id: r.body.user.id as string, token: r.body.token as string };
};

const owner = await signUp("accept-owner@example.test");
const admin = await signUp("accept-admin@example.test");
const db = createClient({ url: "file:/tmp/accept/db.sqlite" });
await db.execute({ sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?,'admin') ON CONFLICT DO NOTHING", args: [admin.id] });
db.close();

const publisher = (await post("/api/v1/publishers", { namespace: "acme" }, owner.token)).body;
await req(`/api/v1/admin/publishers/${publisher.id}/approve`, { method: "POST", headers: auth(admin.token) }, 204);

const grantId = (await post("/api/v1/step-up/password", {
  action: "publisher.key.enroll", publisherId: publisher.id, password: PW }, owner.token, 200)).body.grantId;
const ch = (await post(`/api/v1/publishers/${publisher.id}/keys/challenges`, { stepUpGrant: grantId }, owner.token, 200)).body;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
const publicKeyB64 = der.subarray(der.length - 32).toString("base64");
const message = `tiktools-cloud-publisher-key-v1\n${publisher.id}\n${ch.challengeId}\n${ch.nonce}\nacme-main-1\n${publicKeyB64}`;
const signature = sign(null, Buffer.from(message), privateKey).toString("base64");
const key = (await post(`/api/v1/publishers/${publisher.id}/keys`, {
  challengeId: ch.challengeId, keyId: "acme-main-1", publicKey: publicKeyB64, signature, stepUpGrant: grantId }, owner.token)).body;

const approveGrant = (await post("/api/v1/step-up/password", {
  action: "publisher.key.approve", publisherId: publisher.id, keyId: key.id, password: PW }, admin.token, 200)).body.grantId;
await post(`/api/v1/admin/publishers/${publisher.id}/keys/${key.id}/approve`, { stepUpGrant: approveGrant }, admin.token, 204);

const sha = createHash("sha256").update(CONTENT).digest("hex");
const up = (await post("/api/v1/plugins/uploads", {
  publisherId: publisher.id, size: CONTENT.length, sha256: sha },
  owner.token, 200, { "idempotency-key": "accept-upload-0001" })).body;
await req(up.url.startsWith("http") ? new URL(up.url).pathname : up.url, { method: "PUT", body: CONTENT }, 200);
await post(`/api/v1/plugins/uploads/${up.id}/complete`, {}, owner.token, 200);

const release = (await post("/api/v1/plugins/releases", {
  uploadId: up.id, publisherKeyId: key.id, pluginId: PLUGIN.id, version: PLUGIN.version, target: PLUGIN.target }, owner.token)).body;
// La decisión de moderación responde 204 sin body.
await post(`/api/v1/moderation/releases/${release.id}/decision`, {
  decision: "approve", reasonCode: "policy_reviewed" }, admin.token, 204);

const promoted = (await post("/api/v1/admin/registry/promote", {}, admin.token, 200)).body;
console.log("PROMOTED", JSON.stringify(promoted));
console.log("CATALOG", JSON.stringify((await req("/api/v2/catalog/plugins")).body).slice(0, 400));
console.log("SEED_FLOW_OK");
```
