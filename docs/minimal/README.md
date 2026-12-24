# ADR 1 — Fresh, local Rust core

Status: experimental. Start from cfa05cee6e5b82bd93f90935e144b9b9f36123bb. No existing account import, protocol compatibility, schema upgrade, release or traffic switch. Use an independent Cargo workspace so building the default server never needs a provider, desktop checkout, database or signing service.

## Evidence before the cut

The root workspace has ten members. cloud-api assembles auth, HTTP, workers, signer and repository state in main.rs. cloud-contracts owns portable validation. cloud-persistence pairs Postgres repositories with SQLite implementations. cloud-storage, cloud-verifier and cloud-snapshot separate quarantine, verification and publication. cloud-client consumes the API. cloud-peer-relay and devtools/core are separate operations concerns.

The 47 SQL files under migrations are history, not bootstrap inputs for the new service. November 2 covers identity, legacy sync, moderation, publication, recovery checks and step-up. November 8–9 introduces workspace/library, digest repair and mandatory epochs. November 10–13 adds remote control, media, integrations, variables, fork provenance and device binding. November 19–22 adds plans, tier conversion, named backups (cf3e3bc), API keys, notifications and asset owner constraints. SQLite has a separate ordered cloud_sqlite_migrations ledger in sqlite_local.rs. A portable user manifest is distinct from operator database and object recovery. Never replay either into a new instance implicitly.

cloud-client/src/backup.rs consumes named and inline v2 backups. workspace and selection clients rely on cursor, epoch, tombstones and the exact five core collections plus optional variables. web/admin/src/api consumes auth, publishers, moderation and registry operations. web/desktop and desktop login depend on the browser handoff. Existing pinned installers rely on signed generations. None can point at the new server without an explicit client change.

[evidence/original.tsv](evidence/original.tsv) records target, exact ID, lane and baseline location. IDs and [215 method/path references](evidence/routes.tsv) come from the comparison inventory at 42feeb1, checked against baseline function names and route paths, with the auth wildcard delegated to Better Auth. Registrations do not measure requests. The 470 IDs include 342 default, 121 PostgreSQL, one recovery, two SDK roles, one sqld and three external cases. Native peer feature tests are extra. Bun parity.json there reports 251 passed and 23 partial. Blood 3526ab9 reports 219 passed and 15 partial. No implementation or pass credit transfers.

## Decision and compatibility

| Action | Scope and reason | Transition |
|---|---|---|
| Retain | authenticated owner isolation, versioned validation, integrity and trust, explicit export and restore | test independently on synthetic records, never reinterpret v2 backups |
| Consolidate | one bounded preferences document per owner and its exact snapshot replace collection dispatch and five backup sections for this slice | a new schema revision needs reviewed conversion and golden fixtures |
| Deprecate for new clients | named server backups, sync history, merge modes, implicit defaults | use portable authenticated files and empty destinations, leave old recovery tools operational |
| Retire from this process | embedded provider code, hosted binaries, remote relay, media, admin, plans, social login and workers | no equivalent behavior claimed, keep original service and tests for these consumers |
| Separate | reviewed metadata and optional provider processes | no downloads or execution from catalog, no package or provider credentials in the core |

Original IDs are regression tests for the retained root, including comparable security invariants. Every old HTTP test targets a superseded interface. Tests of omitted domains remain out of scope for the fresh service. No old test counts as a new pass. Rollback means stopping this process and retaining its exported files, with no database action.
