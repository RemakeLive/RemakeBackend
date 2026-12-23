# Documentación — TikTools Cloud

Empezá por el [README raíz](../README.md) para el arranque rápido. Esta
carpeta está ordenada por tema, en el orden en que se recomienda leerla:
producto → API → identidad → publicación → sync → datos → desarrollo local
→ admin web → estado → migración TS.

Convenciones:

- Cada documento declara alcance y límites al principio; «experimental»
  significa probado pero limitado, y «ausente» significa alcance nombrado
  sin implementación. El vocabulario de estados está en
  [FEATURE-MATRIX.md](09-estado-auditoria/FEATURE-MATRIX.md) y la evidencia
  verificada en [IMPLEMENTATION-STATUS.md](09-estado-auditoria/IMPLEMENTATION-STATUS.md).
- Los nombres de archivo se mantienen en `MAYÚSCULAS` por compatibilidad con
  los enlaces históricos; las carpetas numeradas dan el orden.
- Todo enlace nuevo debe apuntar a la ruta real dentro de estas carpetas.

## 01 · Producto y plan

- [CLOUD-REDESIGN.md](01-producto/CLOUD-REDESIGN.md) — Plan cloud de instancia única y límites del repositorio.
- [SPECS.md](01-producto/SPECS.md) — Especificación: cuentas, login Google, publishers verificados, publicación en registry, sync opt-in.
- [PLAN.md](01-producto/PLAN.md) — Desglose de trabajo para agentes; el avance se sigue en el estado de implementación.
- [ROADMAP.md](01-producto/ROADMAP.md) — Hitos con criterios de salida marcados y pendientes.

## 02 · API

- [CLOUD-API-V2.md](02-api/CLOUD-API-V2.md) — Catálogo de producto, plantillas/perfiles revisados, sync de workspace, SDK y operaciones.
- [CLOUD-API-V3.md](02-api/CLOUD-API-V3.md) — Catálogo visual, relay de control remoto, prueba de dispositivo, grants e integraciones.
- [CLOUD-API-V3-DEPLOYMENT.md](02-api/CLOUD-API-V3-DEPLOYMENT.md) — Entorno, migraciones, réplicas del relay, verificación y recuperación de v3.

## 03 · Identidad y cuentas

- [DESKTOP-AUTH.md](03-identidad/DESKTOP-AUTH.md) — Handoff navegador→nativo PKCE, reglas loopback, rate limits, política de keychain.
- [STEP-UP-AUTH.md](03-identidad/STEP-UP-AUTH.md) — Step-up atado a la sesión (password y métodos asociados).
- [LOGIN-TOKENS-PLAN.md](03-identidad/LOGIN-TOKENS-PLAN.md) — Plan: códigos temporales de login y tipos de token.
- [SYNC-CREDENTIALS.md](03-identidad/SYNC-CREDENTIALS.md) — Credenciales nativas de sync con alcance acotado.
- [ACCOUNT-PLANS.md](03-identidad/ACCOUNT-PLANS.md) — Planes de cuenta y cuotas.
- [PUBLISHER-APPROVAL.md](03-identidad/PUBLISHER-APPROVAL.md) — Aprobación de namespace, roles Cloud, grant/revoke de operador, transferencia de propiedad y bloqueos de borrado.

## 04 · Publicación y registry

- [PUBLISHER-KEYS.md](04-publicacion/PUBLISHER-KEYS.md) — Ciclo de vida de claves de firma; alta y aprobación pendientes de step-up por sesión.
- [PUBLISHER-PORTAL.md](04-publicacion/PUBLISHER-PORTAL.md) — Portal de autoservicio del publisher.
- [PACKAGE-VERIFICATION.md](04-publicacion/PACKAGE-VERIFICATION.md) — Qué verifica `cloud-verifier` y qué explícitamente no establece.
- [RELEASE-VERIFICATION.md](04-publicacion/RELEASE-VERIFICATION.md) — Binding de envío de release y worker de integridad.
- [MODERATION.md](04-publicacion/MODERATION.md) — Cola de revisión, decisiones independientes, URLs de inspección, yanks, advisories, auditoría.
- [REGISTRY-OPERATIONS.md](04-publicacion/REGISTRY-OPERATIONS.md) — Bootstrap del registry, fixtures, candidatos de snapshot, checks de promoción, worker de publicación.
- [OBJECT-STORAGE.md](04-publicacion/OBJECT-STORAGE.md) — Storage S3 de cuarentena, captura de versiones, checks de digest, API de uploads.
- [PREBUILT-WIDGET-TOOLCHAIN.md](04-publicacion/PREBUILT-WIDGET-TOOLCHAIN.md) — Compilador de widgets prebuilt.

## 05 · Sync

- [SYNC.md](05-sync/SYNC.md) — API de sync de selección de plugins: precondiciones, tombstones, rebuild de cursores y límites.

## 06 · Datos y operación

- [SQLITE-LOCAL.md](06-datos-operacion/SQLITE-LOCAL.md) — Matriz de compatibilidad Postgres/SQLite, contextos local-first, reglas de migración y estado del driver Turso.
- [DATABASE-RECOVERY.md](06-datos-operacion/DATABASE-RECOVERY.md) — Guardas de upgrade, backup antes de migrar, evidencia de restore.
- [OPERATIONAL-PROCEDURES.md](06-datos-operacion/OPERATIONAL-PROCEDURES.md) — Runbook: migración, backup, restore, rollback de DB y de registry.
- [PRODUCTION-READINESS.md](06-datos-operacion/PRODUCTION-READINESS.md) — Gate de confianza y preparación para producción.
- [RAILWAY-STAGING.md](06-datos-operacion/RAILWAY-STAGING.md) — Staging en Railway: configuración, migración y límites actuales de storage.

## 07 · Desarrollo local

- [LOCAL-PGRUST.md](07-desarrollo-local/LOCAL-PGRUST.md) — Histórico (superseded): base local pgrust vía submódulo, hoy eliminado; el default es Turso/SQLite.
- [LOCAL-TESTING.md](07-desarrollo-local/LOCAL-TESTING.md) — Tests locales sin servicios externos.
- [PGRUST-EVALUATION.md](07-desarrollo-local/PGRUST-EVALUATION.md) — Histórico (superseded): harness de evaluación de compatibilidad de pgrust.

## 08 · Admin web

- [ADMIN-WEB-PLAN.md](08-admin-web/ADMIN-WEB-PLAN.md) — Plan del dashboard web (PRs A–D), stack y límites. Implementado.
- [ADMIN-WEB-DEPLOYMENT.md](08-admin-web/ADMIN-WEB-DEPLOYMENT.md) — Tests de contrato DTO, CSRF/cookies/proxy/rate-limit, reverse proxy, CSP, política de secretos, deploy/rollback y smoke tests. Ejemplo: `../deploy/admin-reverse-proxy.example.conf`.
- [demo/](08-admin-web/demo/README.md) — Propuesta visual, capturas versionadas del PR y cómo regenerar la evidencia local.

## 09 · Estado y auditorías

- [FEATURE-MATRIX.md](09-estado-auditoria/FEATURE-MATRIX.md) — Estado por superficie (stable / experimental / absent) con límites.
- [IMPLEMENTATION-STATUS.md](09-estado-auditoria/IMPLEMENTATION-STATUS.md) — Qué se verificó, cómo, y qué queda pendiente.
- [AUDIT-2026-12-09.md](09-estado-auditoria/AUDIT-2026-12-09.md) — Auditoría completa del 2026-12-09 (overlays/scripts, signer, gaps del backend, dashboard).

## 10 · Migración TypeScript/Bun

- [MIGRACION-TYPESCRIPT-BUN.md](10-migracion-typescript/MIGRACION-TYPESCRIPT-BUN.md) — Rama paralela TS/Bun: decisiones, slices en orden, sidecars Rust y criterio de corte. Código en [`apps/cloud-api`](../apps/cloud-api/README.md).
- [AUDITORIA-487.md](10-migracion-typescript/AUDITORIA-487.md) — Matriz casilla por casilla del issue #487 de TikTools-app contra la réplica Bun: qué está cubierto, qué es de la app y qué superficies quedan fuera.
- [ACEPTACION-NATIVA-487.md](10-migracion-typescript/ACEPTACION-NATIVA-487.md) — Runbook paso a paso para ejecutar la aceptación nativa del #487 (app + OBS) contra el clon Bun, con el seeding firmado listo.
