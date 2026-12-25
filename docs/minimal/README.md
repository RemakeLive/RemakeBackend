# ADR 1 — Fresh, local Rust core

**Current decision** — [ADR 2 and durable test results](durable.md) supersede the single-record and memory-only behavior below.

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

## Initial implementation and original priorities

[Run the new core](../../minimal/README.md) · [Read first-slice evidence](results.md) · [Separate TikTools-app backlog](TikTools-app.md)

The two Vite demo scripts in this repository already use demo mode independently of Rust ([existing instructions](../demo/README.md)). Neither they nor the TikTools memory host need the provider bridge. The new server has no default provider selection, publisher, signing key or catalog item. The bridge is an independent opt-in command. No changes to the app checkout, its providers.lock, old service or database are needed.

1. **P0, owner decision before real hosting.** Choose single-user versus multiple principals, identity recovery policy and whether offline edits can race. The experiment uses local static bearer digests, stable owner IDs and per-owner recovery keys. There is no identity enrollment or merge protocol. For a production trial, specify token/key rotation, quotas, TLS, audit and throttling before enabling traffic.
2. **Implemented locally in ADR 2.** A fresh SQLite volume now provides atomic revision checks, crash recovery and cross-instance restore. Keep backup identity separate from credentials. Explicit restore currently accepts a valid older snapshot into an empty destination. Consider rollback policy and recovery key escrow before use with real data.
3. **P1, schema evolution.** Keep a small reviewed definition per document. For a proposed preferences/v2, preserve the preferences/v1 decoder and backup/v2 authenticated bytes, validate and verify before converting, map explicitly in Rust, validate the new value and stage a new export without overwriting the source. Check golden schema, forward conversion, corrupt/unknown rejection, repeatability and recovery before activation. No v2 converter or DDL is needed for this empty baseline.
4. **P1, publication.** Choose approved hosts, reviewer authority and withdrawal freshness. A versioned link may disappear. Pins detect substitutions but cannot ensure availability. Require existing installer provenance, revocation and package verification at any eventual install boundary. For optional copies require an explicit operator action, scoped storage, size limits, verification, expiry and deletion policy. No background fetch. Decide whether official generations and review separation belong in an independent service.
5. **P1, provider boundary.** Decide whether providers stay client-side. The opt-in synthetic lane demonstrates the existing SDK without exposing IPC to the server. Before real native workloads define an isolated OS identity and profile per trust domain, resource and network policy, session ownership, replay and revocation handling. A trusted executable is still native code.
6. **P2, client cutover.** Decide which omitted product domains earn APIs. Require independent client acceptance and rollback for each. No migration of existing users or backups is planned. Compare Bun/Hono or Nuxt/Nitro only on the same chosen contract and fixtures.
