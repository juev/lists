#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: run-lists-macos.sh OUT_DIR}
p=$(cd "$(dirname "$0")" && pwd)
# The runner's disposable checkout gets one Debug-only hook in the real app target.
cp "$p/macos.swift" apple/App/WasmMigrationProbe.swift
python3 - <<'PY'
from pathlib import Path
p = Path('apple/App/ListsApp.swift')
s = p.read_text()
line = '        MainActor.assumeIsolated { DebugScript.runIfAsked() }'
assert s.count(line) == 1
p.write_text(s.replace(line, line + '\n        MainActor.assumeIsolated { WasmMigrationProbe.runIfAsked() }'))
PY
LISTS_SIGN_IDENTITY=- bash scripts/build-apple-app.sh Debug
app=apple/build/Build/Products/Debug/Lists.app
open -g -j -n -W --env "LISTS_DEBUG_DIR=$out/after" --env LISTS_DEBUG_QUIET=1 \
    --env "LISTS_DEBUG_WASM_PAGE=$out/probe.html" --stdout "$out/lists.log" --stderr "$out/lists.err" "$app"
if ! grep -Fx 'PASS: macOS Lists store read the Go/WASM rename' "$out/lists.log"; then
    cat "$out/lists.log" "$out/lists.err" >&2
    exit 1
fi
python3 "$p/check-rename.py" "$out/before" "$out/after" "$out/rust/debug/examples/lists"
