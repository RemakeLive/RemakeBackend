# cloud-api — TypeScript/Bun (rama de migración)

Segunda implementación del backend en Bun + TypeScript. El backend Rust de
`crates/cloud-api` sigue siendo el que corre en producción en `master`; esta
rama lo reemplaza slice a slice manteniendo API `/api/v1`, migraciones SQL y
el frontend Vue de `web/admin` intactos. El plan completo está en
[docs/typescript-bun-migration.md](/home/meme/Documentos/GitHub/RemakeBackend/docs/10-migracion-typescript/MIGRACION-TYPESCRIPT-BUN.md).

## Correr

```sh
bun install
bun run dev        # bun --watch src/index.ts, sin compilar Rust
bun test
bun run typecheck
```

Por defecto escucha en `127.0.0.1:3000`; con `PORT` definido escucha en
`0.0.0.0:$PORT`, igual que el config Rust. La base es SQLite (libsql (`@libsql/client`) +
Drizzle como ORM) y es el único motor: `DATABASE_URL=sqlite:cloud.db` por
defecto, sin Postgres. Postgres/libsql se rechazan al arrancar.

## Estado

Slices 0–2: servidor, health checks, sync de workspace v2 (capabilities
exactas, `native/me` por Bearer, epoch/barrier/require con fencing
428/412, put/delete/list/changes/export), library privada con revisiones
(create/update/delete/versions/submit/withdraw), moderación y catálogo
público con fork, y backups con restore replace/merge que preserva los
IDs de documento — sobre SQLite vía libsql/Turso. El e2e
`real_backend_epoch_contract` del SDK Rust (`crates/cloud-client`) pasa
contra este server. Replicado además: login-code nativo (reserve/relay/redeem; la entrega por
relay remoto queda detrás de `ALLOW_TEST_SEED` hasta que exista el
transporte de control remoto), handoff desktop PKCE con invalidación por
generación al hacer logout, y catálogo v3 (items/resolve/library sobre
documentos publicados). Replicado además: publishers con membresías/transferencias, step-up por
password, claves de publisher con prueba ed25519, uploads a cuarentena
local, releases en staging y registry por generaciones sembradas.
Replicado además: moderación de releases (queue/decide/yank/advisory/
inspection con guardas de independencia) y assets media v3 (upload
PNG/JPEG/WebP validado por firma, list/read/rename/delete con cuotas).
Replicado además: sync legacy v1 nativo (collections/head/changes/export
con credenciales JWT Ed25519 de alcance limitado), lecturas admin
(overview/publishers/audit/generaciones), providers y borrado de cuenta
con chequeo de blockers, y notificaciones in-app. La promoción de generaciones firma el manifiesto con el sidecar Rust
`crates/signer-sidecar` (binario en `SIGNER_SIDECAR_BIN`, clave en
`SIGNER_KEY_FILE`) cuando está configurado; sin sidecar la generación
queda almacenada sin firmar y marcada como tal. Las rutas de firma
TikTok del signer responden 503 `temporaryFailure` en la réplica: la
firma byte-idéntica vive en los crates Rust `ttl-sign-*` y no se simula.
Pendiente (infraestructura, no contrato): storage S3 y workers en background.
