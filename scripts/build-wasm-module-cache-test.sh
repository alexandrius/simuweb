#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
mkdir -p "$ROOT/public/ios-qemu"
python3 - "$ROOT/test/wasm-module-cache.wat" "$TEST_DIR/9.wat" <<'PY'
from pathlib import Path
import sys
Path(sys.argv[2]).write_text(Path(sys.argv[1]).read_text().replace('i64.const 7', 'i64.const 9'))
PY
"$ROOT/port/emsdk64/upstream/bin/wasm-as" "$ROOT/test/wasm-module-cache.wat" --enable-threads -o "$ROOT/public/ios-qemu/module-cache-7.wasm"
"$ROOT/port/emsdk64/upstream/bin/wasm-as" "$TEST_DIR/9.wat" --enable-threads -o "$ROOT/public/ios-qemu/module-cache-9.wasm"
python3 - "$ROOT" <<'PY'
from pathlib import Path
import shutil, sys
root = Path(sys.argv[1])
source = root / 'public/ios-qemu64-cached'
out = root / 'public/ios-qemu64-cache-probe'
out.mkdir(exist_ok=True)
header = 'globalThis.__simuwebModuleCacheTrace=true;\n'
(out / 'qemu-system-aarch64.mjs').write_text(header + (source / 'qemu-system-aarch64.mjs').read_text())
shutil.copyfile(source / 'qemu-system-aarch64.wasm', out / 'qemu-system-aarch64.wasm')
PY
