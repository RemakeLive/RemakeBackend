# TikTools Cloud

Backend cloud de TikTools: identidad, publicación firmada de plugins,
plantillas/perfiles revisados y sync de workspace opcional.

**Estado: no listo para producción.** La confianza de producción, la
operación de escaneo, el despliegue y los gates de release todavía necesitan
validación. La integración desktop v2 es un paso autorizado separado.
El estado por superficie está en la
[matriz de features](docs/09-estado-auditoria/FEATURE-MATRIX.md) y la evidencia
verificada en el
[estado de implementación](docs/09-estado-auditoria/IMPLEMENTATION-STATUS.md).
Toda la documentación está ordenada en [docs/README.md](docs/README.md);
esta rama además trae la migración a TypeScript/Bun en
[apps/cloud-api](apps/cloud-api/README.md) (ver
[MIGRACION-TYPESCRIPT-BUN.md](docs/10-migracion-typescript/MIGRACION-TYPESCRIPT-BUN.md)).

## 1. Requisitos

- **Rust 1.100 o superior** (los crates pinneados de widget-template/vize lo
  exigen; la imagen Docker y CI usan 1.100). Mínimos verificados con
  `cargo +1.100.0 check --workspace --locked`; CI repite los checks del
  workspace y de `cloud-client` en ese toolchain.
- **Una base compatible con PostgreSQL.** En desarrollo local se usa pgrust
  (ver §2); una PostgreSQL 18 limpia también pasa las smoke tests de
  migración y de autorización de uploads. La suite completa no está validada
  en todos los proveedores. Para una base administrada se recomienda
  [Neon](https://neon.tech) (PostgreSQL serverless): variables libpq
  estándar (`PGHOST`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`) y las mismas
  migraciones explícitas. Neon es compatible, no un objetivo validado:
  corré las smoke tests de migración contra una rama descartable antes de
  apoyarte en él.
- **Better Auth** pinneado a `c6940517155ff9a123221789b1efc89ef48cb19c` con
  solo features `axum` y `sqlx`; retención de tokens de proveedor
  deshabilitada. Las credenciales de Google son opcionales y van juntas. El
  JWKS de Google se carga al inicio con la política de refresh de la
  librería (default: refresh 1 h, stale máximo 24 h, reintento mínimo 1 min;
  valores inválidos detienen el arranque). Setup de producción y revisión
  de seguridad independiente siguen pendientes.

## 2. Arranque rápido (desarrollo local)

Con Docker (PostgreSQL 18 de control en `127.0.0.1:5432`):

```sh
docker compose up -d
cp .env.example .env            # completar valores privados
export $(grep -v '^#' .env | xargs)
cargo run -p cloud-api -- migrate   # migraciones de Better Auth + Cloud
cargo run -p cloud-api
```

Sin Docker en Linux/macOS: `cargo run -p devtools -- db install` una sola
vez y después `cargo run -p devtools -- db up` — el CLI `remake-dev`
instala pgrust una vez y después solo lo ejecuta. Ver la
[guía de desarrollo local](docs/07-desarrollo-local/LOCAL-PGRUST.md).

Para evaluación lado a lado de motores,
`docker compose --profile pgrust up -d` suma el servicio experimental
pgrust en `127.0.0.1:5433` con volumen propio; `postgres` sigue siendo el
control PostgreSQL 18 en el puerto 5432.

Con object storage y ClamAV configurados, `cargo run -p cloud-api -- run-workers`
corre en un proceso supervisado separado la verificación continua y la
preparación de publicaciones. La firma y la promoción de generaciones
siguen siendo operaciones explícitas del operador. Contrato completo en la
[API v2](docs/02-api/CLOUD-API-V2.md).

Las migraciones son explícitas y nunca corren al arrancar el servidor.
Hacé backup antes de migrar; no hay rollback automático: se restaura el
backup. Nunca uses credenciales de ejemplo fuera de desarrollo local ni
loguees URLs de base, secretos de auth, cookies o credenciales OAuth.

Para Railway staging (imagen multistage y hosting same-origin del admin),
ver [RAILWAY-STAGING.md](docs/06-datos-operacion/RAILWAY-STAGING.md). El
sistema de publicación sigue siendo staging-only hasta verificar sus gates.

## 3. Superficie de la API

- **Publishers** — `POST /api/v1/publishers` pide un namespace pendiente
  (sin autoridad de publicación ni de firma); `GET /api/v1/publishers` lista
  los propios. El owner administra miembros con
  `PUT/DELETE /api/v1/publishers/{id}/members/{user_id}` (`admin`,
  `publisher`, `viewer`); solo el owner cambia membresía, la propiedad se
  transfiere por oferta aceptada y con vencimiento, y un no-owner puede
  irse. La membresía nunca saltea el estado pendiente ni otorga claves de
  firma. Detalle: [aprobación de publishers](docs/03-identidad/PUBLISHER-APPROVAL.md).
- **Uploads y releases** — uploads de cuarentena a S3 o a volumen privado
  de instancia única ([object storage](docs/04-publicacion/OBJECT-STORAGE.md)),
  verificación de integridad con ClamAV
  ([package verification](docs/04-publicacion/PACKAGE-VERIFICATION.md),
  [release verification](docs/04-publicacion/RELEASE-VERIFICATION.md)). Lo
  subido se revisa y se prepara para publicación firmada en el registry.
- **Moderación** — decisiones de revisión independientes, yanks de releases
  y advisories de seguridad ([moderation](docs/04-publicacion/MODERATION.md)).
  Las claves de publisher se enrolan por prueba de posesión basada en
  challenge con step-up atado a la sesión
  ([publisher keys](docs/04-publicacion/PUBLISHER-KEYS.md)).
- **Registry** — publicación firmada de generaciones, serving y rollback,
  más un catálogo v2 sobre el inventario publicado. El operador provisiona
  el material de confianza; los fixtures descartables nunca establecen
  confianza oficial ([registry operations](docs/04-publicacion/REGISTRY-OPERATIONS.md)).
- **Templates y perfiles** — library privada versionada, revisión
  independiente, descubrimiento público y retiro
  ([API v2](docs/02-api/CLOUD-API-V2.md)).
- **Sync y desktop** — las selecciones de plugins v1 siguen compatibles; el
  sync v2 separado cubre templates, perfiles, settings portables y
  preferencias. La integración desktop v2 es un paso autorizado separado y
  el sign-in nativo sigue experimental
  ([desktop authentication](docs/03-identidad/DESKTOP-AUTH.md)).
- **Admin web** — `web/admin` (login, dashboard de revisión, moderación,
  portal de publishers) con APIs de admin read-only
  ([plan](docs/08-admin-web/ADMIN-WEB-PLAN.md),
  [deployment](docs/08-admin-web/ADMIN-WEB-DEPLOYMENT.md)).

### Salud e identidad

- `GET /health/live` — liveness del proceso.
- `GET /health/ready` — acceso a la DB, versiones y checksums de migraciones
  Cloud, columnas requeridas de auth/Cloud. Devuelve 503 si la DB no
  está, falta/falló/cambió una migración, o faltan columnas o permisos
  CRUD. No prueba índices, constraints, datos, proveedores ni operación;
  migraciones más nuevas dejan un binario viejo en not-ready — tenelo en
  cuenta al desplegar versiones.
- `GET /api/v1/me` — requiere cookie de sesión de Better Auth. Las rutas de
  auth viven bajo `/api/auth/*`.

## 4. Tests

Sin Docker ni servicios externos: [LOCAL-TESTING.md](docs/07-desarrollo-local/LOCAL-TESTING.md).

```sh
cargo remake test --all           # unitarios + integración, suite local por defecto
cargo test --workspace --locked   # sin servicios externos
```

Tests de base de datos contra un PostgreSQL (o pgrust) descartable:

```sh
CLOUD_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/cloud_test cargo test --workspace --locked -- --include-ignored --skip google_jwks_live_refresh_smoke --skip staging_official_packages_install_with_pinned_client --skip real_clamav_scans_staging_packages --skip actual_app_sdk_epoch_contract_against_postgres
```

o con `cargo run -p devtools -- test --integration`, que provisiona todo.
`--test-threads=1` ya no hace falta: cada test recibe una base privada
clonada desde una plantilla ya migrada (`CREATE DATABASE … TEMPLATE …`,
borrada al terminar) y el rol necesita `CREATEDB`. La plantilla se
reconstruye cuando cambian las migraciones, `Cargo.lock` o el builder.
`CLOUD_TEST_ISOLATE=0` usa la base de la URL tal cual (compartida: correr
con `--test-threads=1`). `CLOUD_TEST_FAST_HASH=1` (lo pone `remake-dev test`,
apagado por defecto) baja los parámetros de scrypt en fixtures y recorta la
suite cerca de un tercio; CI mantiene los reales. El hashing se compila
optimizado en el perfil dev (`[profile.dev.package.scrypt]` y amigos); sin
eso, un build debug tarda segundos por sign-up.

Los tests aplican migraciones de Better Auth e insertan fixtures: nunca
contra producción. CI provisiona un servicio pgrust separado. El fixture no
reemplaza un e2e real de Google o desktop; los tests de red/staging salteados
requieren servicios e inputs separados (ver
[RAILWAY-STAGING.md](docs/06-datos-operacion/RAILWAY-STAGING.md)).

Tests del server TS/Bun de esta rama:

```sh
cd apps/cloud-api && bun test && bun run typecheck
```

## 5. Documentación

Índice completo y orden de lectura en [docs/README.md](docs/README.md):
01 producto y plan · 02 API · 03 identidad y cuentas · 04 publicación y
registry · 05 sync · 06 datos y operación · 07 desarrollo local ·
08 admin web · 09 estado y auditorías · 10 migración TypeScript/Bun.
