FROM rust:1-slim AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY schema.graphql ./
COPY src ./src
RUN if [ "$(uname -m)" = "x86_64" ]; then \
      RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C target-cpu=x86-64-v3" cargo build --release --locked; \
    else \
      cargo build --release --locked; \
    fi

FROM debian:trixie-slim
COPY --from=build /app/target/release/server /usr/local/bin/server
USER nobody
CMD ["server"]
