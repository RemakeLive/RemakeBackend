# Build with the repository root and the allowlist in Dockerfile.dockerignore.
FROM rust:1.100.1-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends clang libclang-dev cmake pkg-config g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /src/minimal
COPY minimal/Cargo.toml minimal/Cargo.lock ./
COPY minimal/src/ src/
COPY minimal/migrations/ migrations/
RUN cargo build --locked --release --no-default-features --features hosted --bin minimal-cloud

FROM caddy:2.10.2 AS caddy
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates jq gosu libgcc-s1 libstdc++6 && rm -rf /var/lib/apt/lists/* && useradd --create-home --system --uid 10001 remake
COPY --from=builder /src/minimal/target/release/minimal-cloud /usr/local/bin/
COPY --from=caddy /usr/bin/caddy /usr/local/bin/
COPY deploy/railway-web/start.sh deploy/railway-web/config.sh deploy/railway-web/Caddyfile /app/
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["bash", "/app/start.sh"]
