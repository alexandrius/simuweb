#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/ios-wasm64-env.sh"
ROOT="$IOS_WASM64_ROOT"
RUNTIME="${IOS_STORAGE_RUNTIME:-ios-qemu64}"
case "$RUNTIME" in
  ios-qemu64|ios-qemu64-perf) ;;
  *) echo "Unsupported memory64 storage-test runtime: $RUNTIME" >&2; exit 1 ;;
esac
EXTRA=()
if [[ "$RUNTIME" == ios-qemu64-perf ]]; then
  EXTRA=(-sGROWABLE_ARRAYBUFFERS=2)
fi
OUT="$ROOT/public/$RUNTIME"
mkdir -p "$OUT"
emcc -m64 "$ROOT/test/wasm-local-disk.c" -O2 -pthread -sPROXY_TO_PTHREAD=1 \
  -sASYNCIFY=1 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=67108864 \
  -sMAXIMUM_MEMORY=8589934592 -sENVIRONMENT=worker -sMODULARIZE=1 \
  -sEXPORT_ES6=1 -sPTHREAD_POOL_SIZE=2 -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,WORKERFS -lworkerfs.js \
  "${EXTRA[@]}" -o "$OUT/storage-test.mjs"
