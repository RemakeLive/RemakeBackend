# Auditoría contra el issue #487 de TikTools-app

Fecha: 2026-12-23. Repo auditado: `RemakeLive/TikTools-app` issue #487
("Restore overlay recovery, Cloud revisions, and OBS setup after the
Event Gateway cutover"), estado **OPEN** al momento de auditar.

Este documento separa, por cada casilla del issue, qué cubre la réplica
Bun+SQLite de `apps/cloud-api` (verificado por ejecución) y qué ningún
backend puede cerrar desde este repo.

## Casilla 1 — Cloud backup and revision management

> Preserve private revisioned backups and owner-confirmed listing,
> restore, and deletion where Cloud supports them. Verify a restore
> preserves the existing local document ID and OBS URL.

Backend: **cubierto y verificado**.

- Revisionado: library v2 (create/update CAS, versions, submit/withdraw)
  y overlays v3 (revisions, prune a 100, submit/withdraw, moderación).
- Backups: `GET /api/v2/me/backup`, `POST /api/v2/me/backups`
  (stored con cuotas), `GET/DELETE /api/v2/me/backups/:id`, restore
  `replace|merge` con dry-run, secciones legacySync + workspaceSync +
  library + mediaLibrary (overlays/packages anidados) + assets con
  contenido. El restore preserva IDs de documento y de asset
  (probado: `test/overlay-backup.test.ts` borra y restaura).
- El `OBS URL` es un artefacto de la app (la URL local del documento):
  la réplica preserva el ID del que la app deriva la URL; verificar
  que la URL renderice es paso de la app.

## Casilla 2 — Recover missing or stale OBS output

> reopen and verify regeneration... Confirm real OBS renders again at
> the same URL.

Backend: **parcial por construcción**. La réplica sirve los documentos
overlay (v2 library kind `overlay` y v3 `/api/v3/overlays`), revisions
y el catálogo público; la regeneración de artefactos y el render en
OBS son de la app nativa y no se pueden probar acá. El entry point de
recuperación (reabrir el documento restaurado) tiene contrato backend
completo.

## Casilla 3 — Ranking and competition reveal setup

> subject-aware find-or-create and copy flow... Verify that the
> returned OBS URL corresponds to the requested IDs.

Backend: **cubierto en lo que es del backend**. Los behaviors
`ranking`/`reveal` validan `rankingId`/`competitionId` (≤128) en la
misma validación cerrada de overlays v3, y los documents viajan en
library/backups/packages con sus IDs intactos. Find-or-create, copy y
la URL de OBS son flujos de la app/plugin.

## Casilla 4 — Release acceptance

> install the officially signed and approved plugin, verify grants,
> open/save/reopen an existing document, test native clipboard output,
> and confirm real OBS renders... native preview and owner-confirmed
> backup/restore.

Backend: **cubierto salvo la corrida nativa**.

- Catálogo v3 + generaciones del registry con manifiesto firmado
  cuando `SIGNER_SIDECAR_BIN` apunta al sidecar Rust
  (`crates/signer-sidecar`); sin sidecar, la generación se almacena
  marcada sin firmar y la verificación nativa debe rechazarla — no
  sirve como aceptación firmada.
- Grants: step-up por password y publisher keys ed25519 con proof;
  login-code y handoff PKCE de escritorio.
- Open/save/reopen: library v2 y overlays v3 con CAS por `revision`
  (probado por los tests y por el e2e del SDK Rust
  `real_backend_epoch_contract` contra Bun+SQLite, epoch fencing
  incluido).
- Clipboard, preview nativo y render OBS: app nativa, fuera de este
  repo.

## Paridad de rutas (diff mecánico Rust vs Bun)

184 paths Rust vs 191 Bun normalizados al cierre de esta auditoría. Los únicos paths declarados solo en Rust son artefactos del diff mecánico (fragmentos del wildcard de archivos del registry, literales de capabilities y el prefijo `/api/auth/callback/{provider}` que en la réplica es `/callback/google`); los paths extra de Bun son las rutas de auth por email/username (en Rust las sirve la librería better-auth), `/test/*` con seed apagado por defecto, y los desvíos documentados de promote/uploads directos. Sin réplica,
por diseño o por superficie externa:

| Superficie | Estado |
| --- | --- |
| `/api/auth/sign-in/social`, `/api/auth/callback`, `/api/v1/step-up/oauth/*` | Implementado: Google social (PKCE, sesión+link) y step-up OAuth (token exchange, ID token RS256/JWKS, auth_time ≤300 s, cuenta vinculada); endpoints sobreescribibles por env para fixtures locales |
| `/api/v3/remote/*` | Parcial: `peer-config`, `rtc-config` y `people` implementados; `devices`/`hosts`/`peers`/`challenges` implementados con prueba de posesión ed25519; el socket de relay está implementado (tickets de un solo uso, leases/fencing, comandos con admisión y receipts, estado por HTTP); el túnel relay.* está implementado (apertura firmada, data/close con secuencias estrictas); no queda ninguna superficie remote fuera |
| `/api/v3/integrations/*` | Implementado: provider webhook firmado (secreto sellado AES-256-GCM, HMAC + ventana 5 min, dedupe); operations responde `unsupported` como en Rust |
| `/api/v1/admin/temporary-log-approvals*` | Implementado: `TEMPORARY_LOG_APPROVALS=true`, código de 8 dígitos por log del servidor (uso único, 5 intentos, 5 min, atado a sesión) |
| `/api/v1/local-objects/quarantine/*`, `/local-inspection/*` | Implementado: capabilities firmadas HMAC sobre `STORAGE_LOCAL_DIR` (upload 300 s, inspección 60 s, objeto inmutable verificado por sha256) |
| `/desktop/login*`, `/` (web) | Implementado: sirve los assets de `crates/cloud-api/web/dist` con los headers de seguridad de Rust |
| Storage S3 | La réplica guarda blobs en SQLite (assets, uploads, archivos de generación) |
| Workers (scanner, publicación, snapshots) | Sin workers: verificación marcada al subir y publicación manual por admin (`/promote`) |

Desvíos menores documentados en `apps/cloud-api/README.md`: entrega de
login-code por seed (sin transporte remoto), hash de contraseñas
interno de Bun, validación de substrato overlay/packages como subconjunto
estructural fiel (sin el toolchain pinned de Rust), y límites de plan
compartidos entre tiers (el nombre del plan sí se asigna por admin).

## Verificación ejecutada para esta auditoría

```text
$ bun test            → 38 pass / 0 fail (26 archivos)
$ bun run typecheck   → exit 0
$ real_backend_epoch_contract (SDK Rust, binario real)
                      → 1 passed; exit=0 contra Bun+SQLite
```
