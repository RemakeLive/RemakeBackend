FROM rust:1.100.1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang libclang-dev cmake pkg-config g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY minimal ./minimal
RUN cd minimal && cargo build --release --locked --no-default-features --features hosted

FROM caddy:2.10.2 AS caddy
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash python3 ca-certificates libgcc-s1 libstdc++6 && rm -rf /var/lib/apt/lists/* && useradd --system --uid 10001 --create-home remake
WORKDIR /app
COPY --from=build /src/minimal/target/release/minimal-cloud /usr/local/bin/minimal-cloud
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy
COPY deploy/railway-test/start.sh /app/start.sh
COPY deploy/railway-test/Caddyfile /app/Caddyfile
RUN chown remake:remake /app && chmod 755 /app/start.sh
USER remake
EXPOSE 8080
CMD ["/app/start.sh"]
