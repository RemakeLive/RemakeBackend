# Why this service is small

The experimental branch targets a small operator-controlled instance. It replaces the server on this branch only. It cannot serve a deployed desktop's existing v2 or v3 traffic. No old database is opened and no production state is migrated. The [last combined checkout](https://github.com/RemakeLive/RemakeBackend/tree/86e45f7bb92e06cf753efcf83daf2a72ac7b34e9) retains the previous service, operational guides, tests, migrations and measurements.

## What the app actually consumes

The inventory was taken from [RemakeLive Studio 52b72ad](https://github.com/RemakeLive/remakelive-studio/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889/crates). [RemakeLive Studio PR #529](https://github.com/RemakeLive/remakelive-studio/pull/529) adds the SDK. The [opt-in client](https://github.com/RemakeLive/remakelive-studio/tree/7dc733b6f18a898a2529296e01c9f1fca1c74806/crates/tiktools-minimal-cloud) exercises the new wire format independently.

| Consumer | Boundary retained or deferred |
|---|---|
| tiktools-core/src/control/cloud_sync/projection.rs | Its value-visible allowlist is preferences, plugin selections and variables. These are the three product kinds. Notes and tasks remain ordinary user data. |
| tiktools-cloud-sync/src/portable_adapters.rs | Retain theme and reduced motion. The client maps reducedMotion to reduced_motion. Keep locale, update channel and unknown native fields local. Omit plugin-settings because projecting arbitrary native maps can expose private values. |
| tiktools-core/src/tests/v2_variables_sync.rs | Only explicit non-secret values belong in the API. No host variable discovery. Exclude secret and fractional values and bound strings and lists. |
| tiktools-cloud-sync/src/workspace and coordinator | Replace epoch, cursor and outbox protocols with explicit reads and compare-and-write. Do not reconnect old queues or infer consent. |
| tiktools-cloud-auth/src/account.rs and tiktools-core/src/control/cloud_account.rs | Private single-owner access and hosted Better Auth sessions replace browser handoff for this experiment. One authenticated envelope replaces named server backups. Desktop login, account administration and legacy recovery stay with the previous service. |
| tiktools-core/src/control/cloud_catalog.rs and tiktools-control-api/src/modules/registry.rs | Display reviewed references. A selection cannot publish, fetch, activate or confer trust. Installer and package verification remain independent. |

## Disposition

- **Retain** owner isolation, fail-closed verification, portable user IDs, local recovery and explicit review. Keep SDK execution in a separately built opt-in test. A clean core has no provider-specific route, dependency, credentials or default package.
- **Consolidate** one tagged Rust enum, one bounded authenticated envelope per owner, one database bootstrap, one reviewed catalog and seven data operations plus three hosted session operations. A single deletion revision floor prevents stale edits after recreation without accumulating deleted document contents.
- **Deprecate for new work** the prototype's single slot, unconditional writes, anonymous backup/v1, inline catalog configuration and storage version 1. Preserve the durable prototype's HTTP shapes and backup/v2. Add the two product variants, individual GET and conditional DELETE. Fresh restore refuses a previously used owner even after the final deletion.
- **Retire from this checkout** the legacy ten-crate workspace, database migration tree, browser panels, embedded signers, hosted publication pipeline, remote control, relays, media, overlays, billing, old deployment files and CI jobs. The new service does not provide those capabilities. The old test inventory remains [pinned by target and ID](https://github.com/RemakeLive/RemakeBackend/blob/86e45f7bb92e06cf753efcf83daf2a72ac7b34e9/docs/minimal/evidence/original.tsv). Test totals from different services are separate.

## Storage and authentication decision

Use [Drizzle RS 0.5.0](https://docs.rs/drizzle/0.5.0/drizzle/) for the four typed tables. Both drivers share models and transactional edits. The run and atomic macros bridge synchronous and async execution. Reviewed SQL preserves strict checks beyond the ORM models. Review models and migrations together.

SeaORM 2.0.4 in the original service provides SQLx SQLite. We found no first-party libSQL driver there. Drizzle supports both drivers. Its rusqlite constraint is >=0.36 and <0.41. The pinned [Better Auth manifest](https://github.com/RemakeLive/better-auth-rs/blob/a2bfb5d8a06e28cfb9bd09c40925a0470078586c/Cargo.toml) requires rusqlite 0.43 for its SQLite adapter. These native link constraints are incompatible. Choose one engine per binary.

- Default uses bundled SQLite via rusqlite 0.40.2. It compiles no Better Auth runtime and rejects hosted config.
- Hosted uses libsql 0.10.0 for Drizzle and Better Auth, with separate connections to the same database. Embedded files remain the default. [Explicit remote mode](remote.md) uses both remote adapters over HTTPS. It stores the schema version and binding in a row because file-header pragmas are unavailable on remote sqld. Replica synchronization remains out of scope.
- PostgreSQL needs Drizzle PostgreSQL models and dialect migrations, row locking or conditional updates, and Better Auth's SQLx PostgreSQL adapter. Reuse the bounded document and backup contracts. Run contention, isolation, crash and restore tests before claiming support.

Automation retains the previous native SDK fixture and explicit machine access. It has no session endpoint. A profile mismatch stops the process. The service never retries using another method. The private local profile trusts native processes on a single-user host. Use hosted for shared machines.

## Cutover boundaries

There is no default desktop switch. Keep the app's existing consent, auth, sync, recovery and installation paths pointed at their existing service. The new native SDK is opt-in. Test on a separate origin with separate identities, then stop the experimental process to roll back. Retain exported files, keys and review policy. Do not send backup/v2 to older restore tools. An operator with an earlier experimental backup/v2 may test explicit import into a fresh instance. In-place conversion and arbitrary DDL are unsupported.

Before public hosting, decide identity enrollment and recovery, transport security, disk encryption, rate limits, audit and reviewer separation. Before client cutover, decide conflict UX, secret classification, restore freshness and whether additional product domains justify new contracts. Before raising capacity, measure SQLite contention. Native processes need OS isolation. Nothing here authorizes deployment or a production migration.

## Prioritized follow-up

1. **Before any shared use**, review enrollment, lost-key behavior, backup freshness, credential storage, transport, resource limits and recovery drills. Keep the listener local until these controls are approved.
2. **Before desktop adoption**, decide which local values are safe to upload, show consent and conflict resolution, and verify export and restore in the native UI. Keep existing queues separate. The app SDK test proves transport interoperability only.
3. **Independent demo work in RemakeLive Studio**, outside this repository, can proceed without a server. [App #528](https://github.com/RemakeLive/remakelive-studio/pull/528) and plugin #30 expose gift and follow templates after simulated installation. The [browser test](https://github.com/RemakeLive/remakelive-studio/blob/52b72ad2dfa64d1029eb18cb37073e97c1a67889/tests/demo-browser/plugin-install.spec.ts) stops at visibility. Add one test that initializes an isolated memory host with test-only assets, selects a target, emits one synthetic follow and asserts one preview on that target only. A fresh page resets the host. Stay in the same session or hand off that fixture explicitly to the preview tab. Require no official signing, provider, backend or production state.
4. **Only on demonstrated demand**, consider extra typed domains, reviewed migrations, a controlled artifact backup policy or a different runtime. Re-run the same client and recovery workflow before comparing runtimes. Keep artifact verification independent of storage location.
