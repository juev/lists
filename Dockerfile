# syntax=docker/dockerfile:1
# lists-web: the self-hosted web interface. Build from the repository root.
# The binary is linked statically against musl, so the image holds nothing
# but it and a minimal init.

# The builder toolchain is shared by the default and CI-only builds below.
# Pinned by digest as well: a tag can be pushed again. Dependabot raises both.
FROM rust:1.100.1-alpine@sha256:18f976945a72e7862f00f6aa3b3c96e4abb0db4316dbb098498b0eb1b936c915 AS toolchain
# tini forwards SIGTERM: lists-web installs no signal handlers and would
# otherwise ignore `docker stop` as PID 1.
RUN apk add --no-cache musl-dev tini-static
WORKDIR /src

# Default build for Compose and published images: original sources, commands and
# BuildKit cache mounts.
FROM toolchain AS build
COPY core core
COPY web web
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/web/target,sharing=locked \
    cargo build --release --locked --manifest-path web/Cargo.toml \
    && cp web/target/release/lists-web /lists-web \
    && mkdir -p /data/tmp

# Opt-in CI dependency layer (#522), selected only by the docker job's target
# in .github/workflows/ci.yml. Compile registry dependencies once against stub
# local targets. Cargo still builds every dependency of both manifests, but the
# stubs keep this layer independent of the real core/ and web/ sources. Then
# remove the local crate artifacts and the stub executable so the real build
# cannot reuse them. Keep Cargo data in this layer: the GHA exporter does not
# persist cache mounts.
FROM toolchain AS build-cargo-cache
COPY core/Cargo.toml core/Cargo.lock core/
COPY web/Cargo.toml web/Cargo.lock web/
RUN set -eu; \
    mkdir -p core/src/bin web/src; \
    printf '%s\n' 'pub fn stub() {}' > core/src/lib.rs; \
    printf '%s\n' 'fn main() {}' > core/src/bin/uniffi-bindgen.rs; \
    printf '%s\n' 'pub fn stub() {}' > web/src/lib.rs; \
    printf '%s\n' 'fn main() {}' > web/src/main.rs; \
    cargo build --release --locked --manifest-path web/Cargo.toml; \
    cargo clean --release --manifest-path web/Cargo.toml -p lists-core -p lists-web; \
    if [ -e web/target/release/lists-web ] || [ -e web/target/release/uniffi-bindgen ] || \
       [ -d web/target/release/build/lists-core ] || [ -d web/target/release/build/lists-web ]; then \
      echo 'stub Cargo artifacts survived cargo clean' >&2; \
      exit 1; \
    fi; \
    rm -f core/src/lib.rs core/src/bin/uniffi-bindgen.rs web/src/lib.rs web/src/main.rs
COPY core core
COPY web web
RUN cargo build --release --locked --manifest-path web/Cargo.toml \
    && test -s web/target/release/lists-web \
    && cp web/target/release/lists-web /lists-web \
    && mkdir -p /data/tmp

# Runtime metadata and init shared by both images.
FROM scratch AS runtime-base
COPY --from=toolchain /sbin/tini-static /tini
# scratch has no /tmp, and the root filesystem may be read-only: uploads and
# imports are written to temporary files on the data volume instead (#334).
# A volume made by an older image has no tmp/; the server creates it.
ENV LISTS_WEB_LISTEN=0.0.0.0:8080 \
    LISTS_WEB_DATA=/data \
    TMPDIR=/data/tmp
EXPOSE 8080
# R144: the image has no shell or curl, so the server asks itself.
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD ["/lists-web", "healthcheck"]
ENTRYPOINT ["/tini", "--", "/lists-web"]

# CI image with the dependency layer; only built when this target is named.
FROM runtime-base AS runtime-cargo-cache
COPY --from=build-cargo-cache /lists-web /lists-web
COPY --from=build-cargo-cache --chown=10001:10001 /data /data
USER 10001:10001
WORKDIR /data
VOLUME /data

# Default image: keep this as the last stage, so compose and releases build it.
FROM runtime-base AS runtime
COPY --from=build /lists-web /lists-web
COPY --from=build --chown=10001:10001 /data /data
USER 10001:10001
WORKDIR /data
VOLUME /data
