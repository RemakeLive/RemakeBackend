# Hosted libSQL transport

The hosted binary can put both documents and Better Auth in one dedicated remote database. This is an operator setting. Clients still use the [same HTTP API](../minimal/openapi.json). The local single-owner and automation profiles cannot connect to remote databases.

## Choose the destination

Use a **fresh empty database** belonging to your organization and a dedicated, scoped database credential. This experimental path needs read and write access plus DDL during initialization. Verify the host and token provenance independently. Never accept a client-supplied destination. Do not use a production database for evaluation.

Add the following object to a private configuration generated with `config hosted`. Keep the existing secret and recovery_key independent. If the application has a public_origin, configure it before initialization. The application origin and database URL have separate roles.

```json
{
  "remote": {
    "url": "libsql://<database>-<organization>.turso.io",
    "token": "<private database access token>"
  }
}
```

- A single lowercase DNS label under turso.io is accepted with libsql or HTTPS scheme. The libsql scheme is normalized to HTTPS before either adapter sees it.
- For a self-hosted test gateway use HTTPS on 127.0.0.1 with an explicit nonzero, non-default port such as 9443 and a trusted certificate valid for that IP. The URL parser normalizes HTTPS port 443 away, so both 443 and an omitted port are rejected. The same certificate verification applies. Plain HTTP, arbitrary domains, paths, trailing slashes, embedded credentials, fragments and query parameters are refused.
- Keep tokens in private JSON on stdin. They must contain 32–8192 visible ASCII characters. The backend uses the pinned libSQL client's native TLS trust store. Trust only an operator-reviewed database service and its Hrana routing. The driver can use a server-provided base URL. Enforce trusted HTTPS destinations with network egress policy. There is no independent application-level pin on the server's routing responses.

## Initialize and run

The commands below document the workflow for an operator-approved **experimental** destination. They will write to that destination. For a disposable test without cloud access use [the loopback fixture](testing.md#remote-transport-scope) instead.

```sh
make build MODE=hosted
umask 077
bin=minimal/target/debug/minimal-cloud
# Prepare the private hosted configuration with the remote object first.
"$bin" init --remote hosted < .hosted/config.json
"$bin" status --remote < .hosted/config.json
"$bin" migrate --remote < .hosted/config.json
"$bin" check --remote < .hosted/config.json
"$bin" serve --remote < .hosted/config.json
```

Both the --remote target and the remote configuration are required. A directory cannot silently select the network. No local replica or database is created. Database connection failures and identity mismatches never switch to anonymous access or local storage.

Use the [same provisioning input](../minimal/modes.md) with `user-add --remote`. Use `backup-export --remote` and `backup-import --remote` with the authenticated [CLI payloads](storage.md). The outer token is the user's active session. The nested config.remote.token is the database credential. A document export contains no account database. Restores still require the original UUID, matching recovery material and an unused workspace.

For catalog replacement use `review --remote` with an object containing config and reviews. Publisher pins come from config.publishers. Save the returned digest in config.catalog_sha256. Use `verify --remote SHA256 FILE` with the config on stdin to verify independently obtained local bytes. No package download occurs.

## Migration and failures

1. Initialization checks sqlite_schema for an empty database inside an immediate transaction. It installs the reviewed application tables and an instance binding at version 3. This step refuses to adopt existing or unmarked databases.
2. Explicit migration runs Better Auth's pinned migration plan and secondary storage setup while the application remains pending. The catalog, overlay token table, overlay event log and version 6 marker commit together. Auth setup uses its own connection and may have partially completed if interrupted. Check status and retry migrate with unchanged credentials. Use one migration operator at a time and stop serving during maintenance.
3. Startup checks the marker, engine and profile. The remote marker binds the canonical endpoint, hosted keys and application origin. Each HTTP request rechecks the marker before session handling. Rotating only the database token is supported. Restart every process with the new credential. Do not move the endpoint to a different database behind running connections.
4. Transactional edits share the Drizzle models used by the local builds. An interrupted response can leave commit outcome unknown. Re-read records and revisions before retrying. Never automatically replay a mutation. No offline queue, replica synchronization or remote failover is provided.

## Verification boundary

[Runtime logs](evidence/sqld.log) cover the actual executable against authenticated loopback sqld behind an ephemeral TLS gateway. The runner checks rejection of untrusted certificates, wrong credentials, configuration drift and unbound stores. It interrupts migration and writes, checks retry behavior, rotates a token, races two processes and verifies session revocation. Managed Turso, WAN behavior, regional routing and a public application gateway have not been tested.
