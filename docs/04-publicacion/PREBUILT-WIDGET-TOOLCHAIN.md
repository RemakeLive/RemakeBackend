# Prebuilt widget compiler

> Sección 04 · Publicación y registry — [Índice de docs](../README.md)

RemakeBackend validates widget source using the same versioned process protocol
as TikTools. The backend links only the toolchain contract, not Vize or
UtilityCSS. The prebuilt compiler returns diagnostics and compiled output;
the backend never executes that output. For a missing, timed-out, or malformed
compiler reply the API returns a temporary failure rather than accepting the
document or treating valid user input as invalid.

Linux x86-64 CI and the Docker image install the reviewed tools-v0.1.3 asset
and verify its SHA-256. For local overlay tests use:

    bash scripts/install-widget-toolchain.sh "$PWD/target/tools/tiktools-toolchain"
    REMAKE_TOOLCHAIN_BIN="$PWD/target/tools/tiktools-toolchain" \
      cargo test --locked -p cloud-api overlays::tests

The environment override must name an absolute path to a trusted local binary.
The Docker image uses /usr/local/bin/tiktools-toolchain. Other architectures
require a separately reviewed artifact; do not silently build or fetch a
different compiler. Update the contract revision and prebuilt pin together.

The signing service, plugin runtime trust checks and deployment source are
unchanged. This does not replace the Rust cloud-client with a binary or alter
how native addons execute.
