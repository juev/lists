#!/usr/bin/env bash
set -euo pipefail
root=$(git rev-parse --show-toplevel)
out=${1:?usage: build-page.sh OUT_DIR}
mkdir -p "$out"
CGO_ENABLED=0 GOOS=js GOARCH=wasm go -C "$root" build -trimpath -ldflags='-s -w' -o "$out/probe.wasm" ./core/cmd/wasm-probe
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/wasm_exec.mjs"
cp "$root/docs/research/go-migration/platform/probe.mjs" "$out/"
python3 - "$out" <<'PY'
import base64
import sys
from pathlib import Path
p = Path(sys.argv[1])
script = (p / 'wasm_exec.mjs').read_text() + '\n' + (p / 'probe.mjs').read_text()
encoded = base64.b64encode((p / 'probe.wasm').read_bytes()).decode()
(p / 'probe.html').write_text('''<!doctype html><meta charset="utf-8"><title>RUNNING</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'">
<script type="module">\n''' + script + f'''
try {{
  const go = new Go();
  const bytes = Uint8Array.from(atob('{encoded}'), c => c.charCodeAt(0));
  const {{ instance }} = await WebAssembly.instantiate(bytes, go.importObject);
  void go.run(instance);
  verifyRename(globalThis.prepareRename);
  document.title = 'PASS';
}} catch (error) {{
  document.title = 'FAIL: ' + error.message;
}}
</script>
''')
PY
