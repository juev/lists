#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: make-fixture.sh OUT_DIR}
export CARGO_TARGET_DIR="$out/rust"
mkdir -p "$out/before" "$out/after"
rustup toolchain install
cargo build --locked --manifest-path core/Cargo.toml --example demo --example lists
"$CARGO_TARGET_DIR/debug/examples/demo" "$out/before"
test ! -e "$out/before/lists.sqlite-wal"
cp "$out/before/lists.sqlite" "$out/after/"
