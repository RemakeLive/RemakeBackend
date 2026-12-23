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

Slice 0: servidor, `x-request-id`, envelope de error v3 y health checks
compatibles. Las rutas `/api/v1/*` todavía no están portadas y responden 404
con el envelope `notFound`.
