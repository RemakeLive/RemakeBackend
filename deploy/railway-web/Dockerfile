# Build with the repository root and the allowlist in Dockerfile.dockerignore.
FROM rust:1.100.1-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends clang libclang-dev cmake pkg-config g++ curl && rm -rf /var/lib/apt/lists/*
WORKDIR /src/minimal
COPY minimal/Cargo.toml minimal/Cargo.lock ./
COPY minimal/src/ src/
COPY minimal/migrations/ migrations/
RUN cargo build --locked --release --no-default-features --features tiktok-live --bin minimal-cloud
# The API accepts only the signed, digest-pinned release. No registry or
# client-supplied package can change what runs inside this image.
RUN set -eu; test "$(dpkg --print-architecture)" = amd64; \
    dir=target/release/providers/org.remakelive.tiktok; mkdir -p "$dir"; \
    for asset in provider.json provider.sig tiktools-provider-tiktok; do \
      curl --proto '=https' --proto-redir '=https' -fsSL --max-time 90 --retry 2 --max-filesize 67108864 \
        "https://github.com/RemakeLive/remakelive-studio-provider-tiktok/releases/download/v1.0.8/linux-x86_64-${asset}" \
        -o "$dir/${asset}"; \
    done; \
    target/release/minimal-cloud verify-tiktok; \
    chmod 0555 "$dir/tiktools-provider-tiktok"

FROM caddy:2.10.2 AS caddy
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates jq gosu libgcc-s1 libstdc++6 && rm -rf /var/lib/apt/lists/* && useradd --create-home --system --uid 10001 remake
COPY --from=builder /src/minimal/target/release/minimal-cloud /usr/local/bin/
COPY --from=builder /src/minimal/target/release/providers/ /usr/local/bin/providers/
COPY --from=caddy /usr/bin/caddy /usr/local/bin/
COPY deploy/railway-web/start.sh deploy/railway-web/config.sh deploy/railway-web/supervise.sh deploy/railway-web/Caddyfile /app/
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["bash", "/app/start.sh"]
