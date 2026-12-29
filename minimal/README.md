# Native client contract 1.8.0

[Setup](../README.md) · [OpenAPI 3.1](openapi.json) · [JSON Schema](schemas.json) · [Storage](../docs/storage.md)

Pin the server commit and both contract files together. The [published 1.1 contract](https://github.com/RemakeLive/RemakeBackend/blob/fbcdd257fd427dbc9acd12c07d0913cf2b3bdad9/minimal/openapi.json) is available for clients targeting [server 2426b4e](https://github.com/RemakeLive/RemakeBackend/tree/2426b4eb70168214370a7b61aed1dbe36b128b47/minimal). Update strict document readers before writing the new kind to a shared owner account.

## Transport

Select the [profile](modes.md) explicitly. The private local owner sends no Authorization header. Automation uses its preconfigured bearer. Hosted users exchange credentials via POST /v1/session, check identity via GET /v1/session and sign out via DELETE /v1/session. Keep credentials in the native host. Restrict the origin to the exact loopback address or the explicitly approved hosted HTTPS origin. Disable redirects and sensitive logging. Never retry with a different identity or mode. PUT and POST require `Content-Type: application/json`. Successful JSON replies use no-store. Error bodies are unspecified unless documented below. Branch on HTTP status.

| Request | Success | Client behavior |
|---|---|---|
| POST /v1/register | 200 SignedIn | Hosted only, disabled by default (404). When enabled, submit email and a new password of 8 to 128 Unicode scalar values. |
| GET /v1/auth/providers | 200 AuthProviders | Hosted only. Show Google if `google` is true and recovery if `password_reset` is true. |
| POST /v1/google/challenge | 200 GoogleChallenge | Send `{}` without a bearer. Initialize Google Identity Services with the returned client ID and nonce. |
| POST /v1/google/session | 200 GoogleSignedIn or GoogleDesktopGrant | Submit the credential and nonce from the same origin within five minutes. Use a new nonce after each attempt. On 409, offer linking only if a `link_token` is present. |
| POST /v1/google/link | 200 GoogleSignedIn or GoogleDesktopGrant | Ask for the existing account password. Send `link_token` and `password` from the same origin within two minutes. Keep the token in memory only and restart Google sign-in after a failed attempt. |
| POST /v1/google/desktop/exchange | 200 GoogleSignedIn | Redeem the [desktop code](#desktop-google-sign-in) with the original verifier. Omit Origin and Authorization. |
| GET /v1/plan | 200 HostedPlan | Use the session bearer to read the owner, address, sign-in methods, verification and beta status, grant source, expiration and alert history limits. |
| POST /v1/password/reset/request | 202 | When enabled, send `email` without credentials. Always show the same acknowledgement. |
| POST /v1/password/reset/confirm | 204 | Send `email`, `code` and `new_password` without credentials. See [password recovery](#password-recovery). |
| POST /v1/account/password | 204 | Send `current_password` and `new_password` with the current bearer if `has_password` is true. Sign in again on success. |
| POST /v1/account/delete/challenge | 200 GoogleChallenge | Send `{}` with the session bearer for a fresh, single-use Google deletion nonce. |
| POST /v1/account/delete | 204 | Confirm permanent [account deletion](#account-deletion) with the session bearer and a fresh proof. |
| POST /v1/email/verification/request | 200 EmailCodeSent | When verification is enabled and the address is unverified, send `{}` with the session bearer. The server chooses the recipient. Wait at least 60 seconds between requests. |
| POST /v1/email/verification/confirm | 200 EmailVerified | Send `{"code":"01234567"}` from the same session and origin within ten minutes. A code expires after five failed attempts, on successful verification, on replacement or on server restart. Refresh the plan after success. |
| GET /v1/documents | 200 Record[] | All live records for this owner in insertion order. Empty means []. |
| GET /v1/documents/{id} | 200 Record | Missing or another owner's record returns 404. |
| PUT /v1/documents/{id} | 200 Record | Use expected_revision 0 to create, or the observed positive revision to update. Body limit 8 KiB. |
| POST /v1/documents/{id} | 200 Record | After owner confirmation, restore one record from an intact owned backup. Body limit 1 MiB. |
| DELETE /v1/documents/{id}?expected_revision=N | 204 empty | Send exactly one positive decimal revision. A missing record returns 404. |
| GET /v1/backup | 200 Backup | Copy the entire envelope as opaque JSON. Empty account returns 404. |
| POST /v1/backup | 201 empty | Same owner and recovery key, fresh destination. Body limit 1 MiB. |
| GET /v1/catalog | 200 Listing[] | Approved references only. The default response is []. Each listing includes `targets` and `web`. |
| GET /v1/capabilities | 200 Capabilities | Plugin selection is intent only. No execution or binary distribution. |
| GET /v1/live | 200 LiveRelay | External LIVE relay origin and overlay SSE paths. |
| POST /v1/overlays/{id}/tokens | 200 IssuedOverlayToken | Read-only overlay token for a stored overlay/v1 record. |
| GET /overlay/{token} | 200 HTML | Public player for browser sources. |

For document operations, a 409 means stale revision, attempted type change or occupied restore destination. Refetch before presenting a conflict. After a timeout read back state before deciding whether the request succeeded. Never force a retry using a newer revision without reviewing the intervening edit. A 401 requires a valid credential. A 413 means the HTTP body or the resulting compact signed checkpoint exceeds its limit. Each owner's stored checkpoint is capped at 256 KiB, including its signature and JSON encoding. An oversized edit, restore or import leaves stored data intact. Correct malformed requests (400), media type (415) and schema or integrity errors (422) locally. Stop using a listing on 503. On 500 keep local edits and ask the operator to check storage.

## Password recovery

Delivery requires hosted email configuration. A request returns 202 before lookup or delivery.
Only a password account with a verified mailbox can receive a reset code. Google-only
users recover through Google. Use the latest 32-character lowercase hexadecimal code
within ten minutes. Keep codes out of URLs, logs and persistent client storage. The
eight-digit address verification code is a separate proof and cannot reset a password.
Resends share the verification mail budget of one per minute and five per hour per user.
Restarting the single hosted instance invalidates pending codes.

Choose a different password of 8–128 Unicode scalar values. A 422 means invalid input
or a reused password. A 400 on confirmation indicates a malformed request or invalid,
replaced or expired code. On successful change or recovery, clear local credentials.
The server revokes all bearer sessions and pending proofs. Sign in again to access the
same workspace. Existing read-only overlay URLs are independent and can be rotated separately.

## Desktop Google sign-in

1. Generate 32 random bytes with the system CSPRNG. Keep their lowercase hexadecimal representation (64 characters) in native memory as the verifier. Hash this **text** with SHA-256 and encode the result as lowercase hex. Open the official sign-in page in the system browser with only that public challenge in the fragment.
2. The browser uses the normal Google nonce flow and includes the public challenge as `desktop_challenge` in `POST /v1/google/session`. If linking is required, use the usual password proof. The server preserves the original binding. Never submit a second challenge to `/v1/google/link`.
3. On success the browser receives only `code` (32 lowercase hex characters) and `email`. Show the account and ask the user to paste the code only into the desktop app where they started sign-in. Keep codes out of URLs and logs.
4. Within five minutes the native client sends `code` and `verifier` to `POST /v1/google/desktop/exchange`. The server consumes the grant, checks the proof and confirms the Google subject still belongs to the same verified user before issuing a revocable bearer. Discard both inputs after use and restart sign-in after failure.

The single hosted replica keeps up to 64 pending grants in memory. Restarting it invalidates pending grants. Exchange attempts have a separate 60-per-minute budget. Multiple replicas would require shared atomic consumption.

## Account deletion

Use `GET /v1/plan` to offer the available sign-in methods. Explain what will be erased and offer a download before requesting confirmation. Send `confirm` set to the literal string `DELETE` with exactly one of the following proofs.

- For `has_password`, include the current `password`.
- For `google_linked` with Google enabled, obtain a deletion challenge, pass the returned client ID and nonce to Google Identity Services, then include `credential` and `nonce` within two minutes. Keep the same bearer and origin. The Google subject must match the linked account. Sign-in challenges cannot authorize deletion.

The service allows five combined challenge and confirmation attempts per user per minute. Password attempts also use the shared sign-in budget. Never automatically retry deletion after a timeout. Check the session and require explicit confirmation again if necessary.

A 204 permanently removes the hosted identity, credentials, sessions, workspace documents, deleted revisions, overlay tokens and replay history in one database transaction. Clear local session data and caches on success. Operator backups follow their own retention policy. Deletion leaves external Google and donor accounts, operator-managed supporter configuration and local exports unchanged.

## Example workflow

Create a selection by sending this JSON to PUT /v1/documents/clock.

```json
{"expected_revision":0,"document":{"schema":"plugin-selection/v1","plugin_id":"acme.clock","version":"1.2.3","enabled":true}}
```

A new account receives this response.

```json
{"id":"clock","revision":1,"document":{"schema":"plugin-selection/v1","plugin_id":"acme.clock","version":"1.2.3","enabled":true}}
```

To disable the selection, send the complete document with enabled false and expected_revision 1. Use the returned revision in the DELETE query, for example `/v1/documents/clock?expected_revision=2`. A later recreation can start above 1. Never infer the next revision. A selection stores intent only and grants no execution authority.

## Registry

The path ID is a client-chosen stable key matching `^[a-z][a-z0-9-]{0,63}$`. Keep the native identity inside the value. For instance, the plugin ID acme.clock is distinct from the record ID clock. Only record IDs are unique. Clients should retain a mapping and flag ambiguous duplicate native identities. There are at most 64 records per owner. Positive revisions end at 9007199254740991. All object fields are required unless explicitly optional. Unknown document fields and unknown tags are rejected.

| schema | Payload fields and limits |
|---|---|
| preferences/v1 | theme is light, dark or system. reduced_motion is boolean. |
| plugin-selection/v1 | plugin_id matches `^[a-z][a-z0-9._-]{1,127}$`. version is a SemVer string of at most 128 bytes. enabled is boolean. |
| variable/v1 | name matches `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$`. value is a boolean, integer in ±9007199254740991, string up to 512 characters or up to 16 strings of at most 32 characters each. |
| note/v1 | text contains 1–512 characters and some non-whitespace. |
| task/v1 | title follows note text limits. done is boolean. |
| overlay/v1 | Immutable local_id, plus a portable stage with version 1, canvas dimensions, scenes and layers. |

Use integer JSON syntax for integers. Text lengths count Unicode scalar values. NUL is forbidden in document text. Never submit secrets, executable settings or session data. The server cannot identify a secret disguised as ordinary text. A producer must exclude secret variables **before serialization**.

The [Document enum](src/lib.rs) defines the kinds once. Generated JSON Schema describes structural constraints. Runtime checks additionally enforce semantic versioning, text rules, owner binding, unique IDs, revisions and MACs. The OpenAPI backup example uses a fixed public test key purely for interoperability testing. Never use it as an operator credential.

## Overlay relay

An overlay token can select an existing scene. The player uses the first scene when the token has no selection. The browser reconnects with its native EventSource cursor, and the relay replays retained events after `Last-Event-ID`. Servers sharing the same database retain the latest 128 events per owner and overlay, or 512 for hosted Pro. After Pro expires, the next publication trims the history to 128. The event history and tokens are separate from document backups. Open streams check token access on each poll, normally once per second, and close when the token is revoked or rotated. Each server bounds its rate-limit state and concurrent streams. Public requests using unknown or revoked tokens do not allocate limiter entries.

## Overlay recovery

Keep a native mapping from the Cloud record ID to the overlay's existing local ID. The `local_id` field accepts 1–64 ASCII letters, digits, underscores or hyphens and stays fixed while the Cloud record exists. Use the existing local ID and browser URL when saving, reopening or rebuilding output.

An `overlay/v1` stage is a declarative subset for version 1. It has integer dimensions from 1 to 16384, up to 16 scenes and up to 32 layers per scene, with at least one scene and one layer in each scene. Scene IDs are unique within the stage and layer IDs are unique within their scene. A layer names a host-approved component and can include plain text and a lowercase SHA-256 asset reference. Resolve components and verify asset bytes against the digest in the native host. Treat text as text. Templates, scripts, styles, asset URLs and bytes stay in the appropriate owner-local or reviewed component workflow. A host adapter maps the supported fields into a renderable document.

1. Save the live document with PUT and take a checkpoint with GET /v1/backup. Keep the complete signed response in owner-private storage. It includes all of the owner's live documents. List, read and delete retained checkpoints in that private store. The service retains the live records and exports checkpoints on demand.
2. Select the document and source revision in a retained checkpoint. Read the live record and show the owner the target and the revision being replaced. Require explicit confirmation before sending the restore request.
3. POST to the same document ID with `backup` set to the intact checkpoint, `source_revision` set to the selected record's revision, and `expected_revision` set to the observed live revision. An incompatible, future or stale revision returns 409. A missing live or selected record returns 404. An invalid or foreign checkpoint returns 422. Successful restore advances the live revision by one and leaves other records intact.
4. Use the returned record to rebuild the existing local publication from trusted components and verified assets. Confirm that the original browser URL renders. After a timeout, read the live record before offering another restore.

Confirm a live deletion separately and send its current revision. A deleted record cannot be restored in place through POST. Use the account recovery procedure for a fresh destination when recovering a whole checkpoint.

To extend the contract, review a versioned enum variant, semantic tests and recovery fixtures together. Build from this directory, run `python3 tests/contract.py --write` and review the generated diff. Each schemas.json top-level value resolves its own definitions. An incompatible persisted format needs a separately reviewed offline converter. There is no schema upload panel or runtime DDL.

## Browser automations

The signed-in browser saves one `automation/v2` document named `automations` with the revision-checked document API. The required `workspace.profiles` catalog keeps the active profile and up to 32 named packs in the same revision as the rules. Each pack owns explicit action and event IDs. The implicit `default` profile owns all unassigned records. Events can only reference actions in their own profile. Variables, point rates and the Stage installation apply to the account.

Older clients can still create or update `automation/v1` documents without profiles. To upgrade, read the current revision, preserve any existing catalog or add `{"activeId":"default","packs":[]}`, then write the workspace as `automation/v2`. A stale revision or an attempt to downgrade a profiled record returns 409. A v1 PUT carrying a catalog or a v2 PUT missing one returns 422.

Reads, restore and recovery verify each original signed snapshot before upgrading any transitional v1 catalog to v2. The service signs the upgraded snapshot for the same owner. Profile-free v1 records retain their original format.

The service never executes the stored rules. The browser evaluates them only during an active session and sends selected text to the cloud overlay API. Scripts, private variables, local files and credentials are outside this document format. The existing 8 KiB write limit applies to the entire request.

Profiled workspaces also support three browser actions. Each takes exactly one string field.

| Type | Config | Effect in the signed-in tab |
| --- | --- | --- |
| `web.speak` | `text` template, up to 512 characters | Speak up to 240 rendered characters with a local voice. |
| `web.bonus` | `amount` of `1`, `5`, `10`, `25`, `50` or `100` | Add points to the triggering viewer for this session. |
| `web.moderate` | `mode` of `hide` or `mute` | Drop the comment before processing or suppress speech only. |

Moderation requires a `live.chat` event with at least one nonblank text condition, `runMode` set to `all` and zero cooldown. A hidden comment earns no points and triggers no other effects. These decisions affect the local workspace only.
