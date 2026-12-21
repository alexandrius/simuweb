#!/usr/bin/env bash
# Rebuild the locally ported t8030 tree; Stage 1 assets are not replaced.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="$ROOT/port/qemu-wasm/build-wasm"
MESON="$BUILD/pyvenv/bin/meson"
export PATH="$ROOT/port/emsdk/upstream/emscripten:$PATH"
export EM_CACHE="$ROOT/port/emsdk/upstream/emscripten/cache"

if [[ ! -f "$BUILD/build.ninja" ]]; then
  echo "Configure port/qemu-wasm/build-wasm with the local Emscripten dependencies first." >&2
  exit 1
fi

python3 "$ROOT/scripts/patch-wasm-ffi.py"
make -C "$ROOT/port/wasm-src/libffi" -j "${JOBS:-6}"
if ! cmp -s "$ROOT/port/wasm-src/libffi/.libs/libffi.a" "$ROOT/port/wasm-target/lib/libffi.a"; then
  cp "$ROOT/port/wasm-src/libffi/.libs/libffi.a" "$ROOT/port/wasm-target/lib/"
fi

python3 "$ROOT/scripts/patch-wasm-glib.py"
ninja -C "$ROOT/port/wasm-src/glib/_build" glib/libglib-2.0.a
if ! cmp -s "$ROOT/port/wasm-src/glib/_build/glib/libglib-2.0.a" "$ROOT/port/wasm-target/lib/libglib-2.0.a"; then
  cp "$ROOT/port/wasm-src/glib/_build/glib/libglib-2.0.a" "$ROOT/port/wasm-target/lib/"
fi

LINK_ARGS="['-L$ROOT/port/wasm-target/lib', '-pthread', '-O2',
 '--profiling-funcs',
 '-sASYNCIFY=1', '-sASYNCIFY_IMPORTS=ffi_call_js', '-sPROXY_TO_PTHREAD=1',
 '-sFORCE_FILESYSTEM=1', '-sALLOW_TABLE_GROWTH=1', '-sWASM_BIGINT=1',
 '-sALLOW_MEMORY_GROWTH=1', '-sINITIAL_MEMORY=536870912',
 '-sMAXIMUM_MEMORY=4294967296', '-sMEMORY_GROWTH_LINEAR_STEP=67108864',
 '-sSTACK_SIZE=2097152', '-sDEFAULT_PTHREAD_STACK_SIZE=2097152',
 '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createIosQemu',
 '-sENVIRONMENT=worker', '-sPTHREAD_POOL_SIZE=8',
 '-sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,ENV,callMain',
 '-sEXPORTED_FUNCTIONS=_main', '-lworkerfs.js',
 '--post-js=$ROOT/scripts/ios-wasm-memory.js']"
"$MESON" configure "$BUILD" "-Dc_link_args=$LINK_ARGS"
ninja -C "$BUILD" -j "${JOBS:-6}" qemu-system-aarch64

OUT="$ROOT/public/ios-qemu"
mkdir -p "$OUT"
cp "$BUILD/qemu-system-aarch64" "$OUT/qemu-system-aarch64.mjs"
cp "$BUILD/qemu-system-aarch64.wasm" "$OUT/"
cp "$BUILD/qemu-system-aarch64.worker.js" "$OUT/"
echo "Experimental t8030 runtime: $OUT"
