#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QEMU="$ROOT/port/qemu-wasm"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
"$ROOT/port/emsdk/upstream/emscripten/emcc" "$ROOT/test/wasm-nvme-offsets.c" \
  -iquote "$QEMU/build-wasm" -iquote "$QEMU" -iquote "$QEMU/include" \
  -iquote "$QEMU/host/include/generic" \
  -I"$ROOT/port/wasm-target/include" -I"$ROOT/port/wasm-target/include/glib-2.0" \
  -I"$ROOT/port/wasm-target/lib/glib-2.0/include" \
  -pthread -O2 -sENVIRONMENT=node -sWASM_ASYNC_COMPILATION=0 -sSINGLE_FILE=1 \
  -sEXIT_RUNTIME=1 -o "$TEST_DIR/nvme.cjs"
node "$TEST_DIR/nvme.cjs"
