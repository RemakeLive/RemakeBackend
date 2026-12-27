# Native keyring experiment

This branch intentionally uses the Rust cloud-client baseline `1115a86f` consumed by TikTools, not the newer TypeScript backend default branch. Do not merge into that backend. The client preserves the existing service `TikTools Cloud v1` and SHA-256 origin/account identity. Host Runtime supplies the implementation; the public cloud-client Keychain API and identity check stay the same.

## Dependency comparison

Cargo tree (normal edges, unique package/version identities, same baseline and os-keychain feature):

| Target | Before | After | Net |
|---|---:|---:|---:|
| Linux x86_64 | 140 | 114 | -26 |
| Windows x86_64 MSVC | 119 | 115 | -4 |
| macOS ARM64 | 117 | 116 | -1 |

Linux removes the D-Bus crate, vendored libdbus build, and the legacy AES/HKDF/DH dependency graph selected by Keyring; libsecret supplies system credential storage and session negotiation instead. The gain is fewer Rust packages and build units, not a measured latency improvement. System libsecret runtime deployment must be tested in the packaged desktop app. New MSRV is Rust 1.100, consistent with host-runtime and TikTools.

## Verification

```sh
cargo tree --locked -p cloud-client --features os-keychain --target x86_64-unknown-linux-gnu -e normal
cargo test --locked -p cloud-client --features os-keychain --lib
```

86 unit tests passed in cloud Linux; the native credential roundtrip in cloud-client is opt-in and ignored by default. A dedicated native host-runtime CI suite tests synthetic entries only, including cross-adapter read/write/delete in both directions (Linux GNOME Secret Service and Windows Credential Manager passed in Host run 52144710109; macOS remains manual). No real credential migration or production changes.

Before integration: require exact-head CI, verify bidirectional compatibility with the prior adapter on Linux and Windows (macOS manual), locked and absent stores, package runtime requirements, and a disposable app profile. Do not fall back to plaintext or silently lose stored sessions.
