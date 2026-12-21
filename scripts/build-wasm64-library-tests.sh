#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/ios-wasm64-env.sh"
ROOT="$IOS_WASM64_ROOT"
PREFIX="$ROOT/port/wasm64-target"
OUT="$ROOT/public/ios-memory64-probe"
mkdir -p "$OUT"
FLAGS=(-m64 -O2 -pthread -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE=2
  -sASYNCIFY=1 -sASYNCIFY_IMPORTS=ffi_call_js -sALLOW_TABLE_GROWTH=1
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=67108864 -sMAXIMUM_MEMORY=8589934592
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker -sEXIT_RUNTIME=1)
emcc "$ROOT/test/wasm64-ffi.c" -I"$PREFIX/include" -L"$PREFIX/lib" -lffi \
  "${FLAGS[@]}" -o "$OUT/ffi.mjs"
emcc "$ROOT/test/wasm-glib-callbacks.c" \
  -I"$PREFIX/include/glib-2.0" -I"$PREFIX/lib/glib-2.0/include" \
  -L"$PREFIX/lib" -lglib-2.0 -lpcre2-8 "${FLAGS[@]}" -o "$OUT/glib.mjs"
