#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/port/emsdk/upstream/emscripten:$PATH"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
emcc "$ROOT/test/wasm-glib-callbacks.c" \
  -I"$ROOT/port/wasm-target/include/glib-2.0" \
  -I"$ROOT/port/wasm-target/lib/glib-2.0/include" \
  -L"$ROOT/port/wasm-target/lib" -lglib-2.0 -lpcre2-8 -pthread \
  -sENVIRONMENT=node -sWASM_ASYNC_COMPILATION=0 -sSINGLE_FILE=1 \
  -sEXIT_RUNTIME=1 -o "$TEST_DIR/callbacks.cjs"
node "$TEST_DIR/callbacks.cjs"
