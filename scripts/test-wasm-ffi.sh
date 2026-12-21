#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/port/emsdk/upstream/emscripten:$PATH"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
emcc "$ROOT/test/wasm-ffi-high-address.c" \
  -I"$ROOT/port/wasm-target/include" -L"$ROOT/port/wasm-target/lib" -lffi \
  -pthread -sWASM_BIGINT=1 -sALLOW_TABLE_GROWTH=1 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=67108864 -sMAXIMUM_MEMORY=4294967296 \
  -sENVIRONMENT=node -sWASM_ASYNC_COMPILATION=0 -sSINGLE_FILE=1 \
  -sEXIT_RUNTIME=1 -o "$TEST_DIR/ffi.cjs"
node "$TEST_DIR/ffi.cjs"
