# Catalog and providers

## Publish a local selection of metadata

The catalog is shared by callers within an instance. Fresh installations return an empty array. Only the operator can replace the selection through local stdin. Client documents and imports have no catalog privileges.

1. Establish publisher identity and pin the publisher’s Ed25519 public key through a trusted channel. Review the repository, source commit, artifact availability and provenance independently. Never accept a submitter's choice of trust anchor or approval.
2. Prepare a private JSON file with `publishers` mapping reviewed owner slugs to hexadecimal public keys, and `reviews` containing the Review objects from [the schema](../minimal/schemas.json). Each review contains release, signature and approved. An empty replacement is `{"publishers":{},"reviews":[]}`.
3. Run `minimal/target/debug/minimal-cloud review .local/store < .local/reviews.json`. The command validates the set before replacing the stored metadata and prints its SHA-256 pin. Duplicate publisher, plugin and version triples are rejected.
4. Put the digest in `catalog_sha256` and the trusted key map in `publishers` alongside the profile fields in the server config. Restart. Missing pins disable listings. A mismatched set or invalid signature fails startup. Changing the stored set causes existing servers with stale pins to return 503 on catalog reads. Withdraw by omitting a release or marking it unapproved in a replacement. Only approved metadata persists.

For signing compatibility, the message is ASCII `minimal-cloud/release/v1`, one zero byte, then compact JSON in this exact field order. This synthetic shape illustrates the serialization only.

```json
{"publisher":"fixture","plugin":"clock","version":[1,0,0],"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
```

The signature is hexadecimal Ed25519 over those bytes. Version components are unsigned 32-bit integers. Publisher and plugin are lowercase slugs using the record ID grammar. The commit and digest use lowercase hexadecimal. [The executable test](../minimal/tests/entry.py) signs an inert fixture independently and demonstrates rejection of modified metadata, URL injection, duplicate entries and stale approvals.

The service constructs GitHub source links at the exact commit and release links at the versioned tag. A tag or release asset can move or disappear. There is no downloader, mirror, scanner or installer. Reviews may include unsigned `targets` of `web` and/or `desktop`. Missing targets default to desktop-only. Browser catalog reads omit native artifact URLs for desktop-only plugins. For an independently obtained local file, use `minimal/target/debug/minimal-cloud verify .local/store SHA256 LOCAL_FILE < .local/config.json`. The command compares up to 64 MiB against a reviewed signed digest without installing, running or saving bytes. A positive result establishes only a byte match to that metadata. Real installation still requires the client's package trust, revocation, provenance and permission checks.

## Optional SDK test

The ordinary SQLite and hosted builds have zero providers. The optional `tiktok-live` feature adds only the official SDK frame and event contracts to the hosted dependency graph. Running the [fixed signed provider](../deploy/railway-web/README.md#tiktok-live) requires a separate operator opt-in. Neither catalog metadata nor a client request can install code, select a binary or supply upstream credentials.

The separate `minimal/providers` workspace needs Git access to the pinned app registry and host at 52b72ad and [provider SDK](https://github.com/RemakeLive/remakelive-studio-provider-sdk/tree/8354e07e3cda414eb6bd8e132d23af0c0d2f1bf7) at 8354e07.

Run `make provider-test` to build a synthetic executable and install it into a temporary registry using an ephemeral signing key. The test rejects a forged signature, altered bytes and missing capability. It then uses the native host for protocol v1 Hello, Subscribe and a bounded Ingest batch beginning with SessionStart and a synthetic follow. The test confirms EOF cancellation, disable and removal. It never seeds providers.lock.

The host checks the installed source and selected manifest through launch. It uses the existing length-prefixed JSON protocol and one process per request. Native code runs with OS privileges. Keep the host operator-only, use a dedicated profile and never grant catalog entries execution authority. Networked providers, real credentials and a production sandbox remain outside this branch.
