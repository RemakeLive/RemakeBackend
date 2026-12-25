# Local client contract 1.0.0

[Setup](../README.md) · [OpenAPI 3.1](openapi.json) · [JSON Schema](schemas.json) · [Storage](../docs/storage.md)

SDK implementers can pin [the exact contract](https://github.com/RemakeLive/RemakeBackend/blob/181b447a3479302e49c88ff9d9bcaca41bda3eab/minimal/openapi.json). Use [86e45f7](https://github.com/RemakeLive/RemakeBackend/commit/86e45f7bb92e06cf753efcf83daf2a72ac7b34e9) or a later tested server for execution. The contract was published before the handlers.

| File | SHA-256 |
|---|---|
| openapi.json | `0dd60481f95b1c1325bb32ab7bc56774ecf32cb5f5d2ed9172ae334b812e026d` |
| schemas.json | `ca14e129330a9273e6d97905c713d9ba0ed0f39b8419bd746e7537fce5f56539` |

## Transport

Use the exact IPv4 loopback origin printed by the server. Keep the bearer token in the native host. Disable redirects, remote origins, proxying, body logging and token logging. Send `Authorization: Bearer <64 lowercase hexadecimal characters>` on every request. PUT and POST require `Content-Type: application/json`. Successful JSON replies use no-store. Error bodies are unspecified. Branch on HTTP status.

| Request | Success | Client behavior |
|---|---|---|
| GET /v1/documents | 200 Record[] | All live records for this owner in insertion order. Empty means []. |
| GET /v1/documents/{id} | 200 Record | Missing or another owner's record returns 404. |
| PUT /v1/documents/{id} | 200 Record | Use expected_revision 0 to create, or the observed positive revision to update. Body limit 8 KiB. |
| DELETE /v1/documents/{id}?expected_revision=N | 204 empty | Send exactly one positive decimal revision. A missing record returns 404. |
| GET /v1/backup | 200 Backup | Copy the entire envelope as opaque JSON. Empty account returns 404. |
| POST /v1/backup | 201 empty | Same owner and recovery key, fresh destination, maximum 512 KiB. |
| GET /v1/catalog | 200 Listing[] | Approved references only. The default response is []. |

A 409 means stale revision, attempted type change or occupied restore destination. Refetch before presenting a conflict. After a timeout read back state before deciding whether the request succeeded. Never force a retry using a newer revision without reviewing the intervening edit. A 401 requires a valid credential. Correct malformed requests (400), size (413), media type (415) and schema or integrity errors (422) locally. Stop using a listing on 503. On 500 keep local edits and ask the operator to check storage.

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

Use integer JSON syntax for integers. Text lengths count Unicode scalar values. NUL is forbidden in document text. Never submit secrets, executable settings or session data. The server cannot identify a secret disguised as ordinary text. A producer must exclude secret variables **before serialization**.

The [Document enum](src/lib.rs) defines the kinds once. Generated JSON Schema describes structural constraints. Runtime checks additionally enforce semantic versioning, text rules, owner binding, unique IDs, revisions and MACs. The OpenAPI backup example uses a fixed public test key purely for interoperability testing. Never use it as an operator credential.

To extend the contract, review a versioned enum variant, semantic tests and recovery fixtures together. Build from this directory, run `python3 tests/contract.py --write` and review the generated diff. Each schemas.json top-level value resolves its own definitions. An incompatible persisted format needs a separately reviewed offline converter. There is no schema upload panel or runtime DDL.
