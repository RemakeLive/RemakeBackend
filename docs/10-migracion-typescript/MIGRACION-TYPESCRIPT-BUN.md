# Migración a TypeScript/Bun

> Sección 10 · Migración TypeScript/Bun — [Índice de docs](../README.md)

Rama `feat/typescript-bun-backend`. Objetivo: dejar de pagar el costo de
desarrollo de Rust (compilación larga, ~825 crates en el árbol, `cargo` en
cada cambio) manteniendo los contratos externos: rutas `/api/v1/*`, el schema SQLite
que ya usa el modo local de Rust, y el admin Vue de `web/admin`. Postgres
queda fuera de esta rama: las migraciones SQL de `migrations/` son DDL de
Postgres y solo las sigue usando el backend Rust de `master`.

Lo que ya corría en Bun/Node no se toca: el frontend Vue+TS y los scripts
quedan como están. Lo que no tiene equivalente TS probado queda como sidecar
binario Rust interno, sin HTTP propio, invocado por el proceso Bun.

## 1. Decisiones

- Runtime: Bun (dev con `--watch`, tests con `bun test`, server con
  `Bun.serve` vía Hono para no atar el código a una sola API).
- HTTP: Hono. Portable a Node si Bun dejara de servir para producción.
- DB: SQLite con libsql (`@libsql/client`) (built-in de Bun, cero dependencias de
  runtime para el driver) + Drizzle como ORM. El schema Drizzle
  (`src/db/schema.ts`) es la fuente de verdad y se arma portando los
  `CREATE TABLE` de los módulos `sqlite_*` de `cloud-persistence`, con el
  mismo ledger `cloud_sqlite_migrations` y los mismos nombres de
  migración. Nada de Postgres, ni Docker de base de datos para desarrollar.
- Auth: spike antes de tocar código (ver slice 2).
- Sidecars Rust: signer TikTok (`ttl-sign-*`), runtime de plugins
  (`tiktools-plugin-*`) y relay iroh (`cloud-peer-relay`) se quedan en Rust.
  Son crates Git pinneados sin equivalente JS; reescribirlos pone en riesgo
  la firma byte a byte. El trabajo es extraer binarios CLI chicos desde
  `cloud-api`/`cloud-verifier` y definir un contrato local (stdin/stdout JSON
  o HTTP loopback) por slice, no un rewrite.

## 2. Slices, en orden

Estado al 2026-12-23: slices 0–1 hechos. DB Turso/libsql por defecto
(`libsql://`+token o `file:` local), schema Drizzle espejo de los stores
SQLite de Rust, y el contrato de sync v2 replicado con su e2e real
(`real_backend_epoch_contract` del SDK Rust en verde contra Bun+SQLite).
Pendiente: auth email/password, catálogo, library/backups (issue #487 de
TikTools-app), storage y workers.

0. **Skeleton** (este cambio): `apps/cloud-api` con config, envelope de error
   v3 (`code`, `requestId`, `messageKey`, `retryable`, `x-request-id`), y
   `/health/live` + `/health/ready` compatibles con Rust.
1. **DB y migrations**: equivalente TS de `migrate_local`
   (`sqlite_local.rs`): mismo ledger `cloud_sqlite_migrations`, mismo orden,
   DDL generado desde el schema Drizzle. Readiness completo por dominio —
   el check actual verifica migración `0020_*` y tablas de auth; el ping
   del slice 0 no alcanza para producción.
2. **Auth spike, después auth**: `better-auth` TS contra el `better-auth-rs`
   actual. Verificar formato de hash (scrypt, parámetros), cookies de sesión
   y tablas `_better_auth_*` contra una DB creada por Rust. Si no es
   compatible, auth queda como sidecar Rust y el resto migra igual.
3. **Catálogo, library, publishers**: portar handlers de `cloud-api` y las
   queries de `cloud-persistence` por módulo (`catalog_*`, `library*`,
   `publishers`, `workspace`, `sync*`), con tests contra SQLite real
   (archivo temporal o `:memory:`) usando Drizzle.
4. **Uploads, storage, snapshots y workers**: S3 con AWS SDK JS v3 (reemplaza
   `aws-sdk-s3`), `publication_worker`/`worker_daemon` como procesos Bun,
   verificación de plugins vía sidecar.
5. **Admin y superficie restante**: `admin`, `moderation`, `plans`,
   `notifications`, `integrations`; servir el dist de Vue vía
   `ADMIN_DIST_DIR` como hace `admin_static.rs`, y el relay de
   WebRTC/señalización contra el binario iroh existente.

## 3. Fuera de alcance

- `crates/cloud-client` (cliente desktop Rust) y `crates/devtools*` (CLI
  Rust que gestiona pgrust): el cliente no forma parte del servidor; el
  devtool se reemplaza recién cuando el server TS sea el camino principal.
  `pgrust`/submódulo: decisión separada; el server TS solo necesita un
  archivo SQLite por `DATABASE_URL`, sin Postgres ni pgrust para desarrollar.

## 4. Deploy y CI al llegar a paridad

- `Dockerfile` TS multistage: `oven/bun` para deps/build, imagen final
  `oven/bun:slim` + binarios sidecar Rust + dist del admin, con volumen
  persistente para el archivo SQLite (backup = copia del archivo + WAL).
- Job CI nuevo con `bun install --frozen-lockfile`, `bun test`,
  `tsc --noEmit`; el job Rust sigue cubriendo sidecars y cliente.
- Corte: recién cuando el server TS lea las bases SQLite creadas por el
  modo local Rust y pase los tests de integración equivalentes se
  reemplaza la imagen de producción. Hasta entonces ambos backends
  conviven en ramas distintas.
