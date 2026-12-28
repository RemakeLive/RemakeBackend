# RemakeBackend

Run a small Rust service for RemakeLive Studio documents, authenticated exports and reviewed plugin references. Start with a new private directory on a trusted Linux host. Storage defaults to local files. No providers, downloads, signup page or background services start by default.

| Choose a profile | Who can access it | Build |
|---|---|---|
| Local | One owner, no login. Any native process on this machine can act as that owner. | `make build` |
| Hosted | Better Auth users with revocable bearer sessions. Registration and guest LIVE are separately opt-in. | `make build MODE=hosted` |
| Automation | Preconfigured machine tokens on a separate private instance | Either build |

**Experimental.** Each listener binds only to 127.0.0.1. Never proxy the local or automation profiles. Hosted public access requires a separately managed TLS gateway. No production cutover or in-place upgrade from another service is supported.

## First run

Use Rust 1.101, Cargo, Git, make, a C compiler, Python 3.11+ and curl. The hosted driver additionally needs a C++ toolchain, CMake, pkg-config and libclang. Cargo may fetch the pinned optional Better Auth Git dependency even for the default build. Only the hosted build compiles it. Use separate copies of the executable if running both builds.

From the repository root in a fresh shell run the following. Keep the generated configuration private. Losing it can make the data unrecoverable.

```sh
make build
umask 077
mkdir .local
bin=minimal/target/debug/minimal-cloud
"$bin" config local > .local/config.json
"$bin" init .local/store local < .local/config.json
"$bin" status .local/store
"$bin" check .local/store < .local/config.json
"$bin" serve .local/store < .local/config.json
```

Copy the printed address to a second terminal. Replace the example port and use a fresh ID.

```sh
origin=http://127.0.0.1:49152
curl --noproxy '*' --fail-with-body -X PUT --json '{"expected_revision":0,"document":{"schema":"preferences/v1","theme":"dark","reduced_motion":true}}' "$origin/v1/documents/desktop"
curl --noproxy '*' --fail-with-body "$origin/v1/documents"
```

Stop the server with Ctrl-C. Run the same serve command to reopen the data. Follow the [restore exercise](docs/storage.md) before keeping anything valuable.

## Operator guide

- [Shared Manager UI](manager/README.md) covers the standalone editor and RemakeLive Studio iframe.
- [Profiles, signup by the operator and public gateway configuration](minimal/modes.md)
- [Optional signed TikTok guest relay](deploy/railway-web/README.md#tiktok-live)
- [Optional hosted libSQL and Turso transport](docs/remote.md) uses explicit HTTPS credentials and a separate database binding.
- [CLI, migrations, backup and restore](docs/storage.md)
- [Client examples](minimal/README.md), [OpenAPI contract](minimal/openapi.json) and [data schemas](minimal/schemas.json)
- [Reviewed catalog and isolated provider SDK](docs/extensions.md)
- [Architecture and cutover decisions](docs/decisions.md)
- [Tests, feedback time and limits](docs/testing.md)

Use `minimal/target/debug/minimal-cloud --help` for command syntax. Keep JSON inputs out of shell arguments, logs and version control. Use separate credentials and directories for every profile.
