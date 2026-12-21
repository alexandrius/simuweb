#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$ROOT/port/emsdk/upstream/emscripten:$PATH"
mkdir -p "$ROOT/public/ios-qemu"
emcc "$ROOT/test/wasm-local-disk.c" -O2 -pthread -sPROXY_TO_PTHREAD=1 \
  -sASYNCIFY=1 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=67108864 -sMAXIMUM_MEMORY=4294967296 \
  -sENVIRONMENT=worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sWASM_BIGINT=1 \
  -sPTHREAD_POOL_SIZE=2 -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,WORKERFS -lworkerfs.js \
  -o "$ROOT/public/ios-qemu/storage-test.mjs"
