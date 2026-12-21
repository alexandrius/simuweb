#!/usr/bin/env bash
# Build the pinned optimizer with atomic.fence preserved by Precompute,
# including the optimization passes nested inside Asyncify.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REV=a9141c8cc
SOURCE="$ROOT/port/wasm64-src/binaryen-$REV"
BUILD="$ROOT/port/wasm64-binaryen-build"
OUT="$ROOT/port/wasm64-binaryen"
STAMP="precompute-atomic-fence-$REV-v1"
if [[ -x "$OUT/bin/wasm-opt" && -f "$OUT/fence-fix.txt" ]] && [[ "$(cat "$OUT/fence-fix.txt")" == "$STAMP" ]]; then
  exit 0
fi
mkdir -p "$ROOT/port/wasm64-src" "$OUT/bin"
if [[ ! -f "$SOURCE/CMakeLists.txt" ]]; then
  ARCHIVE="$ROOT/port/wasm64-src/binaryen-$REV.tar.gz"
  curl --fail --location "https://codeload.github.com/WebAssembly/binaryen/tar.gz/$REV" -o "$ARCHIVE"
  python3 - "$ARCHIVE" <<'PY'
import hashlib, sys
from pathlib import Path
expected = 'e67fe7ca3eaf0ff562ff1fb0a4aa682857de16cc61ede27ff8ca4792cf2084ad'
if hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest() != expected:
    raise RuntimeError('Pinned Binaryen archive checksum mismatch')
PY
  tar -xzf "$ARCHIVE" -C "$ROOT/port/wasm64-src"
fi
python3 - "$SOURCE/src/passes/Precompute.cpp" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
text = path.read_text()
anchor = '  // TODO: Use immutability for values\n'
fix = '''  // A fence synchronizes workers even though it produces no value. The
  // base expression interpreter treats it as a no-op; Precompute must not.
  Flow visitAtomicFence(AtomicFence* curr) { return Flow(NONCONSTANT_FLOW); }
'''
if fix not in text:
    if text.count(anchor) != 1:
        raise RuntimeError('Unexpected pinned Binaryen Precompute source')
    path.write_text(text.replace(anchor, fix + anchor))
PY
cmake -S "$SOURCE" -B "$BUILD" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=/usr/bin/clang \
  -DCMAKE_CXX_COMPILER=/usr/bin/clang++ -DBUILD_TESTS=OFF \
  -DBUILD_LLVM_DWARF=ON -DBYN_ENABLE_ASSERTIONS=OFF -DBYN_ENABLE_LTO=OFF
cmake --build "$BUILD" --target wasm-opt -j "${JOBS:-3}"
# Keep the SDK's remaining tools available to Emscripten in the isolated prefix.
for TOOL in "$ROOT"/port/emsdk64/upstream/bin/wasm-*; do
  [[ "$(basename "$TOOL")" == wasm-opt ]] && continue
  ln -sf "$TOOL" "$OUT/bin/$(basename "$TOOL")"
done
ln -sf "$BUILD/bin/wasm-opt" "$OUT/bin/wasm-opt"
printf '%s\n' "$STAMP" > "$OUT/fence-fix.txt"
