# ADR 2 — Durable local documents and reviewed catalog

[Runbook and API](../../minimal/README.md) · [Generated schemas](../../minimal/schemas.json) · [Logs](evidence/durable) · [Previous decision](README.md)

**Decision.** Start a new private SQLite store with a fixed bootstrap transaction. Use rusqlite 0.44 with default features off and bundled SQLite. No service, production credentials, environment database URL, dynamic DDL or old migrations are required. The database version is 1, the portable envelope is backup/v2 and each document has its own schema tag. These versions serve different purposes.

The Document enum is the registry for preferences/v1, note/v1 and task/v1. Serde rejects unknown tags and fields. Schemars projects those types and shared bounds into JSON Schema. Semantic rules cover whitespace, NUL, ID uniqueness, stable types, owner identity and MAC verification. Add a kind by reviewing its enum variant, constraints and fixtures, then regenerate schemas.json. A future change to a persisted shape requires an explicit decoder and tested offline conversion to a different store. No conversion is implemented or needed for the fresh baseline.

## What changed from c6f7d89

| Previous decision | Current contract and rationale |
|---|---|
| One volatile slot and unconditional PUT /v1/document | GET /v1/documents and PUT /v1/documents/{id} address typed records with expected revisions. Each owner can reuse another owner’s IDs without sharing data. |
| backup/v1 with a single anonymous document | backup/v2 authenticates owner, ordered records, IDs and revisions under a separate HMAC domain. Reject v1, unknown kinds, invalid fields and collisions. Retain empty-destination restore. |
| Inline reviews on every start | Explicit offline review atomically replaces a separate singleton of approved metadata. Server configuration pins the set digest and publisher keys. Running processes check for replacement on each catalog read. User imports cannot grant approval. |
| In-memory launch without a storage argument | init creates a new 0700 directory. serve, review and verify require the existing marked store. No fallback to memory or an inherited database. |

The original root service, tests and migrations remain independent. No data was migrated. To roll back, export v2 files, stop this process and retain the directory separately. The earlier executable cannot consume those exports. Never point the root service at this database.

## Transaction and trust boundaries

The owner primary key maps to one bounded JSON envelope. SQLite STRICT tables constrain types, byte budgets, envelope tag, embedded owner and count. Each read verifies the authenticated content. BEGIN IMMEDIATE serializes compare-and-write across processes. A successful response follows COMMIT with synchronous FULL. Restore validates all records before replacement and cannot overwrite any existing owner snapshot. Storing the envelope itself avoids a second mapping between backup and database rows. The tradeoff is rewriting up to 64 records per edit. SQLite calls are synchronous on this single-threaded local server. A busy file can delay unrelated owners.

Catalog metadata is operator-controlled and shared with authenticated users. The service derives URLs from restricted identifiers and never connects to them. The operator digest protects the selection and the publisher signature covers the referenced release. A stale pin fails closed. The local verify command checks a supplied file against approved metadata. No binary is retained or executed. No provider is enabled or bundled. The optional host remains a separate workspace.

## Measurements

Rerun `python3 docs/minimal/check.py` to audit the saved evidence, including the earlier original test inventory. Current logs are in [evidence/durable](evidence/durable). The original 467 successful IDs are historical results, excluded from this slice's pass count.

- [Core](evidence/durable/core.log) passed formatting, Clippy with warnings denied, one Rust validation test, build and schema comparison.
- [Eight executable tests](evidence/durable/entry.log) exercised all five explicit HTTP operations with successful requests and rejected missing credentials. They cover independent owners, process restart after SIGKILL, simultaneous stale writers, unsupported inputs with independently calculated MACs, quotas, corrupt storage, local artifact verification, pin changes and live withdrawal. The interrupted commit test holds a SQLite reader, observes the writer's rollback journal, kills the server before commit and verifies the prior value and subsequent write on restart. No power-loss or filesystem fault simulation was performed.
- [System-call trace](evidence/durable/entry.trace) showed only loopback connections initiated by the test harness and no child processes or outbound connections from the core. [Explicit SDK test](evidence/durable/host.log) passed separately with signed synthetic installation, Subscribe/Ingest and EOF. No external service tests ran.
- [Compile graph](evidence/durable/minimal-cloud.graph) has 64 unique normal/build package versions on Linux, up seven from 57. One direct dependency was added, for nine total. No provider SDK, signer or TikTok dependencies appear. The four core Rust files total 686 lines including the unit test, up from 399 in three files.

[Matched iteration script](iterations.py) runs the original contract crate, a temporary copy of the c6f7d89 core and the current core. Rust 1.101.0, Linux, same VM, offline locked dependencies, one warm-up followed by five pairs with alternating order. Each edit appends a comment to the integration test. [Commands and raw times](evidence/durable/iterations.log) include Cargo startup.

| Median | Original contract crate | Memory core | Durable core |
|---|---:|---:|---:|
| Check | 215.052 ms | 68.189 ms | 71.047 ms |
| Test | 311.307 ms | 140.707 ms | 143.220 ms |

The small change relative to the memory core is within the variability of these samples. This measures the same preferences validation task only. It does not measure SQL throughput, clean builds or service parity.

## Remaining decisions

1. Before real hosting, choose identity enrollment and recovery, key rotation, rollback policy, encryption at rest, transport, rate limits and operator permissions. The trusted directory and configuration must be protected. Losing the recovery key makes stored data unusable. A valid historical snapshot can be replayed into an empty destination.
2. Before increasing capacity, measure contention and per-write costs. Decide whether record deletion, tombstones, history, schema migration or pagination justify additional complexity. Keep this bounded representation until measurements require a change.
3. Before distribution, define reviewer separation, pin rotation and availability policy. Installation still requires the existing package trust chain. No automatic mirror, executable download, production provider selection or app client cutover is authorized by this experiment.
