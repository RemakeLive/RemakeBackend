# Manager

One Vue build serves the standalone Manager and the RemakeLive Studio iframe. It uses the same published [Remake UI release](https://github.com/RemakeLive/remake-ui/releases/tag/v0.5.0-dev.5) as RemakeLive Studio. The two entry modes differ only in their data adapter.

| Section | Standalone backend | Embedded host |
| --- | --- | --- |
| Action templates | Unavailable | Version 1 rule template summaries |
| Condition templates | Unavailable | Built-in condition preset summaries |
| Profile templates | Unavailable | Version 1 portable profile summaries |
| Plugin recommendations | Operator-reviewed releases | Reviewed or published, according to the host source |

Select a recommendation to inspect its source metadata. Template application and installation use the relevant reviewed RemakeLive Studio flow. The standalone Manager also edits explicitly configured preference and task records. The iframe exposes catalog browsing and details through its existing read contract.

## Build and run

Use Node 24 and npm from this directory.

```sh
npm ci
npm run build
npm run serve -- --fixture
```

Open the printed loopback URL for a fictional catalog with all four sections. Fixture data never enters the backend.

For a disposable RemakeBackend instance, use the [private automation profile](../minimal/modes.md#automation) from the repository root. From this directory run `npm run serve < ../.local/manager.json`, using a private input file under the repository's ignored `.local` directory.

| Field | Value |
| --- | --- |
| `origin` | The exact `http://127.0.0.1:PORT` address printed by the backend |
| `token` | The isolated demo account's existing automation bearer, without the `Bearer ` prefix |
| `editable` | Optional list of up to sixteen existing record IDs and their schema tags |

The gateway binds an ephemeral IPv4 loopback port and serves the build alongside its same-origin Manager API. It holds the bearer in process memory. Its default operation is [GET /v1/catalog](../minimal/openapi.json). When the operator configures editable IDs, it can read and update those specific records through the existing owned document endpoints. The gateway accepts neither browser bearer credentials nor caller-supplied destinations. The browser receives projected release metadata without artifact links or signatures. A catalog trust failure clears the results on refresh. Use the gateway on a trusted single-user machine with disposable data. The gateway has no browser sign-in. Keep the input file outside version control, restrict it to the operator and avoid exposing this server through a proxy.

### Edit an existing record

Seed a disposable account with a `preferences/v1` or `task/v1` record through the [document API](../minimal/README.md). Add its exact ID and tag to the optional `editable` field in the gateway input.

```json
{
  "editable": [
    { "id": "display-settings", "schema": "preferences/v1" },
    { "id": "stream-task", "schema": "task/v1" }
  ]
}
```

Open **Edit documents**, select a configured record and change its fields. **Review changes** shows the original and draft values. **Save changes** submits the positive revision returned by GET as the backend's expected revision. A successful response supplies the new revision. A stale or unconfirmed write keeps the draft and requires a fresh saved copy for comparison. Loading that copy discards the old draft after explicit confirmation. Creation, deletion, variables, notes and plugin selections are outside this editor's scope.

The editor contract is exported as `@remakelive/manager/editor/v1` and uses `remakelive.manager-editor/v1` on the standalone gateway route. It has exact `targets`, `read` and `update` operations. The `remakelive.manager/v1` catalog bridge and its exports retain their existing shape. No iframe document editor is enabled because the current RemakeLive Studio integration has no mapped revision-aware source for these document kinds.

The existing automation profile is supported. The local and hosted profiles in the [native client guide](../minimal/modes.md) have separate native session requirements and are outside this web gateway's scope.

## Embed the same bundle

Build with `npm ci` and `npm run build`, then run `npm run pack:manager`. The pack command normalizes file permissions in a temporary staging directory. The CI artifact uses Node 24.22.3 and npm 11.19.1. The package includes the frontend in `dist/` and exports the bridge runtime and type declarations. Pin the source commit and the package SHA-256 in the consuming build. Package versions alone cannot identify experiment builds.

1. Serve `dist/index.html` and `dist/assets/` from a dedicated origin distinct from the RemakeLive Studio parent. For a loopback trial, use `localhost` for the parent and `127.0.0.1` for the iframe so host-scoped cookies stay separate. Serve `manager-embed.json` next to the index with exactly `{ "parentOrigin": "http://127.0.0.1:43100" }`, replacing the example with the exact trusted parent origin. Use `frame-ancestors` with that parent and a CSP limited to the bundled code and styles. The standalone web gateway is optional in this mode. For a local browser trial, `npm run serve -- --embed http://127.0.0.1:43100` serves the exact configuration and policy.
2. Use the existing RemakeLive Studio modal with a titled iframe and `sandbox="allow-scripts allow-same-origin"`. Keep the iframe on its dedicated origin. Attach the parent listener before assigning the exact pinned asset URL and dispose it when the modal closes. The packaged WebView must enforce that the iframe has no native IPC access. Verify that property on each supported native platform.
3. In RemakeLive Studio, implement the fixed `ManagerAdapter` using existing validated, capability-scoped data sources. The Manager displays only the domains the adapter enables.

```ts
import type { ManagerAdapter } from '@remakelive/manager/contract/v1';
import { attachManagerHost } from '@remakelive/manager/host/v1';

function mountManager(frame: HTMLIFrameElement, managerUrl: URL, adapter: ManagerAdapter, close: () => void) {
  // managerUrl comes from the packaged asset host configured by RemakeLive Studio.
  const dispose = attachManagerHost({ frame, managerOrigin: managerUrl.origin, adapter, onDismiss: close });
  frame.src = managerUrl.href;
  return dispose;
}
```

### Embed in a native WebView

The bridge also accepts one explicit native origin pair, with `tiktools://app` as the parent and `tiktools-manager://app` as the iframe. Both origins must be concrete in the running WebView. The native asset host registers the Manager's dedicated scheme and serves the same `dist/index.html` and `dist/assets/` with their content types. It pins the parent with `frame-ancestors tiktools://app`, and the parent allows only the intended Manager frame origin. For that exact pair, the bundle pins its parent internally. The `manager-embed.json` file configures HTTP(S) embedding only.

The built Vue bundle and shared host adapter exchanged catalog data through the exact native pair in a WebKitGTK 2.54.5 probe. The RemakeLive Studio desktop build must still enable this dedicated asset route and verify end-to-end owner IPC isolation and modal focus on its supported platforms before exposing it. Opaque frames and same-origin parent/frame pairs cannot use this bridge. A single-origin static demo needs a separate dedicated Manager origin.

## Shared schema and adapter API

[`contract/v1.ts`](contract/v1.ts) defines the schemas and inferred TypeScript types. [`contract/host-v1.ts`](contract/host-v1.ts) supplies the parent bridge. The renderer, browser gateway and parent bridge all validate against that same contract.

- `capabilities(): Promise<Capabilities>` reports four boolean domains, `actions`, `conditions`, `profiles` and `plugins`.
- `list(domain: Domain): Promise<List>` returns `{ domain, entries }` with unique opaque IDs per domain and at most 128 entries. The standalone gateway reads the full catalog within the backend publication bound. Search covers all reviewed releases, and the list shows them in batches of 128.
- Requests use `{ protocol: "remakelive.manager/v1", type: "request", requestId, operation }`. Only `operation: "capabilities"` and `operation: "list"` are recognized. A list request adds a single `domain` key. Replies match a v4 UUID and contain either the matching successful operation and validated data or one fixed error code.
- The child can send the payload-free `{ protocol: "remakelive.manager/v1", type: "dismiss" }` after an unhandled Escape. Child dialogs and search controls consume Escape first. The host may handle the separately exported `DismissSchema` after the same origin and frame checks, then close its modal and restore focus. Hosts that only handle catalog requests can continue ignoring it.
- The parent checks the message origin and exact iframe window before validating a request. The child checks the pinned parent origin and exact parent window, correlates every response and times out after seven seconds. The source-level host adapter rechecks capabilities before each list read.

### Projection from existing sources

| Domain | Source | Shared fields after canonical validation |
| --- | --- | --- |
| `actions` | RemakeLive Studio `parseRuleTemplate` | Template ID, localized title and description, `templateVersion: 1`, action type IDs and event trigger |
| `conditions` | RemakeLive Studio `builtinConditionTemplates` | Preset ID, localized title and description, trigger IDs |
| `profiles` | RemakeLive Studio `parseRuleProfile` | Profile ID, name, description, `profileVersion: 1` and template count |
| `plugins` | RemakeLive Studio `parseCatalogItem` for published, non-yanked plugin releases, or minimal backend `Listing` for approved releases | Release ID, title, summary, publisher, version and `source: "published" \| "reviewed"` |

Source projections carry display metadata. The original action config, condition values, profile parameters and release references stay at the source. Apply the canonical source parser there. Reuse the shared summary validation when crossing either transport.

The source behavior was checked against [RemakeLive Studio `52b72ad`](https://github.com/RemakeLive/remakelive-studio/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889) and [RemakeBackend `462ce31`](https://github.com/RemakeLive/RemakeBackend/tree/462ce3119855e6247f858b76550b4068325d3f27).

## Verification

```sh
npm test
npm run build
npx playwright install chromium
MANAGER_BACKEND_BINARY="$PWD/../minimal/target/debug/minimal-cloud" npm run test:browser
```

The browser suite writes screenshots at 320, 768 and 1280 pixels, a cross-origin iframe capture, a live minimal backend capture, and the editor review and conflict states. Use `MANAGER_CHROMIUM` to target an installed Chromium executable. Build the Rust binary with `make build` at the repository root before running the real backend test. That test uses a fresh store and temporary synthetic credentials and verifies a reviewed release, invalid credentials, catalog invalidation, preference and task edits, stale revisions, and rejection of unconfigured record IDs.
