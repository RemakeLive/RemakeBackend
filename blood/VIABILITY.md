# Can a native Blood service replace RemakeBackend?

**No-go for a full replacement today.** A standalone native process serves 15 loopback routes over a disposable SQLite database. It runs without Rust, a proxy or FFI. The original authenticated API, publishing pipeline and transaction semantics remain critical gaps. The branch changes no production defaults.

## Evidence and test parity

[Reference implementation](https://github.com/RemakeLive/RemakeBackend/tree/cfa05cee6e5b82bd93f90935e144b9b9f36123bb) · [Initial HTTP implementation](https://github.com/RemakeLive/RemakeBackend/commit/d105faba537a82b6def1a648200e68e70f52be50) · [Measured source](https://github.com/RemakeLive/RemakeBackend/commit/9557df496ed84df01b7c910259567fd54c313d38) · [Final tested source](https://github.com/RemakeLive/RemakeBackend/tree/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood)

[Module map](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/modules.csv) covers 248 Rust files. 24 have partial counterparts. [Default test map](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/tests.csv) gives original locations, corresponding Blood test lines, scope and gaps. A ported assertion may use different models and persistence. No complete crate has been replaced. “Without Blood equivalent” counts cases with no mapped native test, even when an integration check exercises part of the behavior.

| Crate | Rust files with overlap / total | Default cases | Passed by default | Additional Rust cases covered | Blood adaptations | Without Blood equivalent |
|---|---:|---:|---:|---:|---:|---:|
| cloud-api | 11 / 87 | 258 | 132 | 123 | 18 | 240 |
| cloud-client | 5 / 34 | 85 | 84 | 1 | 13 | 72 |
| cloud-contracts | 1 / 2 | 9 | 9 | 0 | 3 | 6 |
| cloud-peer-relay | 0 / 4 | 1 | 1 | 0 | 0 | 1 |
| cloud-persistence | 6 / 93 | 47 | 46 | 0 | 3 | 44 |
| cloud-snapshot | 0 / 1 | 6 | 6 | 0 | 0 | 6 |
| cloud-storage | 0 / 3 | 7 | 7 | 0 | 0 | 7 |
| cloud-verifier | 1 / 4 | 8 | 8 | 0 | 4 | 4 |
| devtools | 0 / 3 | 8 | 8 | 0 | 0 | 8 |
| devtools-core | 0 / 17 | 41 | 41 | 0 | 0 | 41 |
| **Total** | **24 / 248** | **470** | **342** | **124** | **41** | **429** |

The [additional runs](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/extra-rust.log) include 123 direct Rust passes and the SDK child covered by its parent contract. Four reference cases still require live JWKS, independent staging infrastructure, ClamAV with the nine packages, or a separate loopback sqld service. In [86 further cases](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/other-tests.csv), 84 passed on the reference side, including the mock keychain, embedded Turso and 81 UI, script and supervisor cases. Two require a separate native app checkout. None has a Blood equivalent. [Suite output](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/other-suites.log).

Blood passed 52/52 native tests in both development and release mode, including 11 additional experiment checks. [Build and native output](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/native.log) · [25 CLI requests](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/cli.json) · [Persistence and HTTP integration](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/integration.log). The primary executable uses the official Blood 0.0.22 toolchain and Clang 19 on Linux x86-64. No cross-target runtime was verified.

## What actually ran

* [Route map](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/routes.csv) has 214 explicit method and service registrations, excluding dynamically merged authentication endpoints. Liveness and pagination capabilities match directly. Thirteen routes provide public projections for plugin summaries, versions, documents, overlays, v3 items and batch resolution. All [199 unimplemented samples](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/absent.csv) returned 404. Full readiness is unavailable.
* [Raw responses](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/wire.json) show the same six-release synthetic fixture on each backend. Four of ten comparison bodies match completely, including empty document and overlay lists. The other six match only the fields checked in [the comparison code](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/contract.py). Signed references, publication and approval flags, metadata file contents, media and other trust fields are absent. No installation or publication decision can be made from these responses.
* [Schema probe](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/schema.json) accepted all 106 explicit table and index statements reconstructed from a fresh Rust migration. The database reopened in independent SQLite with integrity_check returning ok. This is evidence of DDL compatibility. The running server uses its own four-table snapshot schema. Generation pinning, transactional rollback after a mid-import conflict, cursor expiry and restart were tested. Production migrations, upgrades, concurrency, repository semantics and recovery remain unverified.
* Other ordinary logic includes exact JSON numeric comparison, selection conflicts, presentation, package pin shapes, library record decoding, feed continuity, SDK page validation and plan display. These are synthetic or offline operations.

## Five alternating pairs

Medians on the same four-CPU VM. Compiler installation and data preparation are excluded. The build series uses the initial HTTP implementation. The focused tests and HTTP workload use the measured revision before the last import validation change. The final revision repeats the functional checks in [dev](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/recheck-dev.csv) and [release](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/recheck-release.csv). The final incremental release build took 5.51 s with caches populated after native tests. The earlier [first release build after tests](https://github.com/RemakeLive/RemakeBackend/blob/9557df496ed84df01b7c910259567fd54c313d38/blood/results/native.log) took 44.63 s. Builds and some focused tests overlapped other validation workloads. The raw ranges matter. No engineer-time or deployment-time estimate was measured.

| Phase | Rust | Native Blood |
|---|---:|---:|
| Application rebuild with cached Rust dependencies versus fresh Blood project after fetch | 44.89 s | 22.21 s |
| Unchanged development build | 579 ms | 64 ms |
| Same capability string edit through verified changed HTTP response | 7.07 s | 2.50 s |
| Warm CLI test command for 41 corresponding cases | 2.22 s | 10.90 s |
| Prebuilt dev process through liveness | 17.95 ms | 2.83 ms |
| Prebuilt dev process through validated catalog response | 19.30 ms | 3.51 ms |
| 100 sequential dev HTTP requests including client checks | 83.15 ms | 21.24 ms |

The focused Blood command was slower than Cargo. This measures the tools as invoked, including the cost of filtering 41 test names. It cannot isolate the execution speed of the domain logic. The [build pairs](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/build-pairs.csv) also record one 177.05 s empty Cargo target build with cached sources, plus Blood package fetch separately. [Focused test pairs](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/times.csv) include test selection, engine startup and compilation with verdict caching disabled. [Development HTTP pairs](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/http-dev.csv) measure client-observed readiness, not the missing production readiness check. [Additional release run](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/results/http-release-vs-rust-dev.csv) uses an unmatched Rust development reference. The Blood service executes fewer checks and returns smaller objects. These numbers cannot establish a whole-backend speedup.

## Blocking requirements

[Blood's own documentation](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) describes pre-alpha limitations and unaudited cryptography. No supported audited end-to-end replacement was established for Better Auth, privileged extractors, signing, TLS, authenticated PostgreSQL, relay or publication. Routing, streaming primitives and DDL support alone cannot preserve these guarantees. Other unported work includes SDK reconciliation, workers, storage, scanner and administrative workflows. A future attempt requires independent security review, exact migration and rollback comparisons, authenticated streaming and cancellation tests, and the missing contract tests before any production evaluation.

[Reproduction and precise limitations](https://github.com/RemakeLive/RemakeBackend/blob/d655b0cc1c8d9129cceb62e916a6a3cc112b4387/blood/README.md). Research branch only. No merge or deployment.
