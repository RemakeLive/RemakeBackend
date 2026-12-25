# Manager

One Vue build serves the standalone Manager and the TikTools iframe. It uses the same published [Remake UI release](https://github.com/RemakeLive/remake-ui/releases/tag/v0.5.0-dev.5) as TikTools. The two entry modes differ only in their data adapter.

| Section | Standalone backend | Embedded host |
| --- | --- | --- |
| Action templates | Unavailable | Version 1 rule template summaries |
| Condition templates | Unavailable | Built-in condition preset summaries |
| Profile templates | Unavailable | Version 1 portable profile summaries |
| Plugin recommendations | Operator-reviewed releases | Reviewed or published, according to the host source |

This build supports browsing and search. Creating, editing, applying and deleting templates, editing the owner's workspace, installing plugins and executing providers require additional reviewed operations. A published plugin row has no installation or approval meaning.

## Build and run

Use Node 24 and npm from this directory.

```sh
npm ci
npm run build
npm run serve -- --fixture
```

Open the printed loopback URL for a fictional catalog with all four sections. Fixture data never enters the backend.

For a disposable RemakeBackend instance, follow [the repository setup](../README.md) from the repository root. From this directory run `npm run serve < ../.local/manager.json`, using a private, untracked input file with two fields.

| Field | Value |
| --- | --- |
| `origin` | The exact `http://127.0.0.1:PORT` address printed by the backend |
| `token` | The isolated demo account's existing automation bearer, without the `Bearer ` prefix |

The gateway binds an ephemeral IPv4 loopback port and serves the build alongside its same-origin Manager API. It holds the bearer in process memory and calls exactly [GET /v1/catalog](../minimal/openapi.json). It neither accepts browser session credentials nor proxies a caller-supplied address or path. The browser receives projected release metadata without artifact links or signatures. A catalog trust failure clears the results on refresh. Use the gateway on a trusted single-user machine with disposable data. The gateway has no browser sign-in. Keep the input file outside version control, restrict it to the operator and avoid exposing this server through a proxy.

The existing automation profile is supported. The additional private and hosted profiles in [RemakeBackend #26](https://github.com/RemakeLive/RemakeBackend/pull/26) have separate native session requirements and are outside this web gateway's scope.

## Embed the same bundle

Build once and archive it with `npm pack`. The package includes the frontend in `dist/` and exports the bridge runtime and type declarations. Pin the source commit and the package SHA-256 in the consuming build. Package versions alone cannot identify experiment builds.

1. Serve `dist/index.html` and `dist/assets/` from a dedicated origin distinct from the TikTools parent. Serve `manager-embed.json` next to the index with exactly `{ "parentOrigin": "http://127.0.0.1:43100" }`, replacing the example with the exact trusted parent origin. Use `frame-ancestors` with that parent and a CSP limited to the bundled code and styles. The standalone web gateway is optional in this mode. For a local browser trial, `npm run serve -- --embed http://127.0.0.1:43100` serves the exact configuration and policy.
2. Use the existing TikTools modal with a titled iframe and `sandbox="allow-scripts allow-same-origin"`. Keep the iframe on its dedicated origin. Attach the parent listener before assigning the exact pinned asset URL and dispose it when the modal closes. The packaged WebView must enforce that the iframe has no native IPC access. Verify that property on each supported native platform.
3. In TikTools, implement the fixed `ManagerAdapter` using existing validated, capability-scoped data sources. The Manager displays only the domains the adapter enables.

```ts
import type { ManagerAdapter } from '@remakelive/manager/contract/v1';
import { attachManagerHost } from '@remakelive/manager/host/v1';

function mountManager(frame: HTMLIFrameElement, managerUrl: URL, adapter: ManagerAdapter) {
  // managerUrl comes from the packaged asset host configured by TikTools.
  const dispose = attachManagerHost({ frame, managerOrigin: managerUrl.origin, adapter });
  frame.src = managerUrl.href;
  return dispose;
}
```

The protocol accepts concrete HTTP(S) origins. Hosts with opaque serialized origins must find an isolated deployment with stable web origins before enabling the iframe. This build was tested with a cross-origin browser iframe. In particular, the packaged Linux app currently uses a custom scheme, so native integration must verify the serialized origin and IPC isolation before enabling the Manager there.

## Shared schema and adapter API

[`contract/v1.ts`](contract/v1.ts) defines the schemas and inferred TypeScript types. [`contract/host-v1.ts`](contract/host-v1.ts) supplies the parent bridge. The renderer, browser gateway and parent bridge all validate against that same contract.

- `capabilities(): Promise<Capabilities>` reports four boolean domains, `actions`, `conditions`, `profiles` and `plugins`.
- `list(domain: Domain): Promise<List>` returns `{ domain, entries }` with unique opaque IDs per domain and at most 128 entries. Hosts with longer collections need a separately versioned paging contract.
- Requests use `{ protocol: "remakelive.manager/v1", type: "request", requestId, operation }`. Only `operation: "capabilities"` and `operation: "list"` are recognized. A list request adds a single `domain` key. Replies match a v4 UUID and contain either the matching successful operation and validated data or one fixed error code.
- The parent checks the message origin and exact iframe window before validating a request. The child checks the pinned parent origin and exact parent window, correlates every response and times out after seven seconds. The source-level host adapter rechecks capabilities before each list read.

### Projection from existing sources

| Domain | Source | Shared fields after canonical validation |
| --- | --- | --- |
| `actions` | TikTools `parseRuleTemplate` | Template ID, localized title and description, `templateVersion: 1`, action type IDs and event trigger |
| `conditions` | TikTools `builtinConditionTemplates` | Preset ID, localized title and description, trigger IDs |
| `profiles` | TikTools `parseRuleProfile` | Profile ID, name, description, `profileVersion: 1` and template count |
| `plugins` | TikTools `parseCatalogItem` for published, non-yanked plugin releases, or minimal backend `Listing` for approved releases | Release ID, title, summary, publisher, version and `source: "published" \| "reviewed"` |

Source projections carry display metadata. The original action config, condition values, profile parameters and release references stay at the source. Apply the canonical source parser there. Reuse the shared summary validation when crossing either transport.

The source behavior was checked against [TikTools-app `52b72ad`](https://github.com/RemakeLive/TikTools-app/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889) and [RemakeBackend `3207d86`](https://github.com/RemakeLive/RemakeBackend/tree/3207d868e5ae123abbb005b65a2f0cf9f9105d22).

## Verification

```sh
npm test
npm run build
npx playwright install chromium
MANAGER_BACKEND_BINARY="$PWD/../minimal/target/debug/minimal-cloud" npm run test:browser
```

The browser suite writes screenshots at 320, 768 and 1280 pixels, a cross-origin iframe capture and a capture from the live minimal backend. Use `MANAGER_CHROMIUM` to target an installed Chromium executable. Build the Rust binary with `make build` at the repository root before running the real backend test. That test uses a fresh store and temporary synthetic credentials and verifies a reviewed release, invalid credentials and catalog invalidation.
