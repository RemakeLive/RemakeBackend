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

- A single lowercase DNS label under `turso.io` or the regional endpoint `aws-us-east-2.turso.io` is accepted with libsql or HTTPS scheme. The libsql scheme is normalized to HTTPS before either adapter sees it.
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

## Railway staging check

The [Railway entry point](../deploy/railway-web/start.sh) continues to open its volume. The following procedure checks a separate staging database from a trusted operator host. It does not change the deployment, migrate data or start a server.

1. Use a dedicated staging Railway hostname, independent staging keys and a fresh Turso database. Load `RAILWAY_PUBLIC_DOMAIN`, `REMAKE_WEB_SECRET` and `REMAKE_WEB_RECOVERY_KEY` from protected operator settings. Leave commissioning disabled. Match the intended registration and LIVE settings. Checking a LIVE-enabled profile requires the corresponding provider installation.
2. For a new database, use the hosted profile produced by the `config` function in [config.sh](../deploy/railway-web/config.sh) with the remote object added privately. Follow [initialization and migration](#initialize-and-run) through the migration step only. These are separate, explicit writes with a provisioning credential. For an already provisioned database, skip initialization.
3. Prepare a private JSON file containing just the `url` and `token` fields of the remote object. Use the same endpoint and a short-lived [read-only Turso token](https://docs.turso.tech/cli/db/tokens/create). Keep the file outside source control and protect it with owner-only permissions.
4. With Bash, jq and a trusted hosted binary, run the following from the repository root.

```sh
PATH="$PWD/minimal/target/debug:$PATH" bash deploy/railway-web/check-turso.sh < .hosted/turso-read.json
```

The wrapper sends the generated Railway profile by pipe to `status --remote`, then to `check --remote` only if the schema is current. It suppresses raw diagnostics. An invalid profile, mismatched instance, network error or pending migration stops the check. It never selects a directory. A pass confirms the checks supported by that binary. Exercise sign-in, document updates, owner isolation, overlay revocation and restart recovery with fictional data in an isolated staging service before considering cutover.

### Existing accounts and future Google sign-in

A volume-to-Turso migration still needs an identity-preserving transfer and a rehearsed rollback. Stop writes, keep a verified offline checkpoint of the original service and reconcile revisions before switching traffic. [Document backups](storage.md) omit accounts. Re-registering an email creates a different owner. Retain Better Auth UUIDs and recovery keys, and plan session revocation before restoring any checkpoint. Do not switch production storage based on this check alone.

Google sign-in remains unconfigured. A future hosted integration should handle the [OpenID Connect flow](https://developers.google.com/identity/openid-connect/openid-connect) on the backend, validate the callback and ID token, and bind the verified issuer and subject to the existing Better Auth user. Require authenticated confirmation to link an existing account. Never merge accounts by email. The app should continue to use its revocable hosted session and stable owner ID. Keep database credentials and Google client secrets outside the browser and demo.

## Verification boundary

[Runtime logs](evidence/sqld.log) cover the actual executable against authenticated loopback sqld behind an ephemeral TLS gateway. The runner checks rejection of untrusted certificates, wrong credentials, configuration drift and unbound stores. It interrupts migration and writes, checks retry behavior, rotates a token, races two processes and verifies session revocation. Managed Turso, WAN behavior, regional routing and a public application gateway have not been tested.
