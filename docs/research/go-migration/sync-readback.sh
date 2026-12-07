#!/usr/bin/env bash
set -euo pipefail
root=$(git rev-parse --show-toplevel)
reader=${1:?usage: sync-readback.sh RUST_LISTS_CLI RUST_DEMO_CLI}
demo=${2:?pass the compiled Rust demo example}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lists-sync.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/a" "$scratch/b" "$scratch/remote"
"$demo" "$scratch/a"
for device in a b; do
  "$reader" "$scratch/$device" folder "$scratch/remote"
  "$reader" "$scratch/$device" sync
  "$reader" "$scratch/$device" list > "$scratch/$device.before"
done
p="$root/docs/research/go-migration/sqlite"
CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm go -C "$p" build -trimpath -ldflags='-s -w' \
  -buildmode=c-shared -o "$scratch/bridge.wasm" ./wasm
node "$p/wasm/host.mjs" "$scratch/bridge.wasm" "$scratch/a" bridge
"$reader" "$scratch/b" list > "$scratch/b.offline"
"$reader" "$scratch/a" sync
"$reader" "$scratch/b" sync
for device in a b; do
  "$reader" "$scratch/$device" list > "$scratch/$device.after"
done
python3 - "$scratch" <<'PY'
import sys
from pathlib import Path

p = Path(sys.argv[1])
read = lambda name: sorted((p / name).read_text().splitlines())
before = read('a.before')
assert before == read('b.before') == read('b.offline'), 'different initial or offline projections'
assert sum(row.endswith('\tКвартальный отчёт') for row in before) == 1, 'missing original title'
expected = sorted(row + ' — WASM' if row.endswith('\tКвартальный отчёт') else row for row in before)
assert expected == read('a.after') == read('b.after'), 'Rust folder sync did not converge on the renamed task'
print('PASS: Rust folder sync propagated exactly one Go/WASM task rename to a second Rust device')
PY
