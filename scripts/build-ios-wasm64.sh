#!/usr/bin/env bash
# Build the isolated memory64 runtime; IOS_WASM64_JIT=1 selects the custom JIT.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/ios-wasm64-env.sh"
ROOT="$IOS_WASM64_ROOT"
bash "$ROOT/scripts/build-wasm64-binaryen.sh"
export EM_BINARYEN_ROOT="$ROOT/port/wasm64-binaryen"
if [[ "${IOS_WASM64_DIAGNOSTIC:-0}" == 1 ]]; then
  IOS_WASM64_CACHED=1
fi
if [[ "${IOS_WASM64_CACHED:-0}" == 1 ]]; then
  IOS_WASM64_PERF=1
fi
if [[ "${IOS_WASM64_PERF:-0}" == 1 ]]; then
  IOS_WASM64_JIT=1
fi
if [[ "${IOS_WASM64_JIT:-0}" == 1 ]]; then
  BUILD="$ROOT/port/qemu-wasm/build-wasm64-jit"
  OUT="$ROOT/public/ios-qemu64-jit"
  TCG_OPTION=--disable-tcg-interpreter
else
  BUILD="$ROOT/port/qemu-wasm/build-wasm64"
  OUT="$ROOT/public/ios-qemu64"
  TCG_OPTION=--enable-tcg-interpreter
fi
MEMORY_VIEW_LINK_ARGS=""
MODULE_CACHE_LINK_ARGS=""
if [[ "${IOS_WASM64_PERF:-0}" == 1 ]]; then
  # Reuse compiled objects, while publishing to a separate runtime directory.
  OUT="$ROOT/public/ios-qemu64-perf"
  MEMORY_VIEW_LINK_ARGS="'-sGROWABLE_ARRAYBUFFERS=2',"
fi
if [[ "${IOS_WASM64_CACHED:-0}" == 1 ]]; then
  OUT="$ROOT/public/ios-qemu64-cached"
  MODULE_CACHE_LINK_ARGS="'--pre-js=$ROOT/public/ios/wasm-module-cache.js',"
fi
if [[ "${IOS_WASM64_DIAGNOSTIC:-0}" == 1 ]]; then
  OUT="$ROOT/public/ios-qemu64-diagnostic"
fi
# Keep a running boot's runtime files immutable while testing a new build.
OUT="${IOS_WASM64_OUT:-$OUT}"
SDK="$ROOT/port/emsdk64/upstream/emscripten"
PREFIX="$ROOT/port/wasm64-target"
export CC="$ROOT/port/wasm64-build/bin/emcc"
export CXX="$ROOT/port/wasm64-build/bin/em++"
export AR="$SDK/emar"
export RANLIB="$SDK/emranlib"
export NM="$ROOT/port/emsdk64/upstream/bin/llvm-nm"
export CFLAGS="-O2 -I$PREFIX/include"
export LDFLAGS="-L$PREFIX/lib"
mkdir -p "$BUILD"
LINK_ARGS="['-L$PREFIX/lib', '-pthread', '-O2', '--profiling-funcs',
 $MEMORY_VIEW_LINK_ARGS
 $MODULE_CACHE_LINK_ARGS
 '-sASYNCIFY=1', '-sASYNCIFY_IMPORTS=ffi_call_js', '-sPROXY_TO_PTHREAD=1',
 '-sFORCE_FILESYSTEM=1', '-sALLOW_TABLE_GROWTH=1',
 '-sALLOW_MEMORY_GROWTH=1', '-sINITIAL_MEMORY=536870912',
 '-sMAXIMUM_MEMORY=8589934592', '-sMEMORY_GROWTH_LINEAR_STEP=67108864',
 '-sSTACK_SIZE=2097152', '-sDEFAULT_PTHREAD_STACK_SIZE=2097152',
 '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createIosQemu',
 '-sENVIRONMENT=worker', '-sPTHREAD_POOL_SIZE=8',
 '-sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,ENV,callMain',
 '-sEXPORTED_FUNCTIONS=_main', '-lworkerfs.js',
 '--post-js=$ROOT/scripts/ios-wasm-memory.js']"
if [[ ! -f "$BUILD/build.ninja" ]]; then
  (cd "$BUILD"
   ../configure --static --target-list=aarch64-softmmu --cpu=wasm64 \
     --python="$ROOT/port/wasm-venv/bin/python" --cross-prefix= \
     --without-default-features --enable-system --with-coroutine=fiber \
     "$TCG_OPTION" --enable-lzfse --enable-pixman \
     --disable-werror --disable-docs --disable-tools --disable-guest-agent)
fi
"$BUILD/pyvenv/bin/meson" configure "$BUILD" "-Dc_link_args=$LINK_ARGS"
ninja -C "$BUILD" -j "${JOBS:-6}" qemu-system-aarch64
if [[ "${IOS_WASM64_JIT:-0}" == 1 ]]; then
  # Refuse to publish a runtime whose optimizer discarded the TCI barrier.
  python3 - "$ROOT/port/emsdk64/upstream/bin/llvm-objdump" "$BUILD/qemu-system-aarch64.wasm" <<'PY'
import subprocess, sys
code = subprocess.check_output([
    sys.argv[1], '-d', '--no-show-raw-insn',
    '--disassemble-symbols=tcg_qemu_tb_exec_tci', sys.argv[2],
], text=True)
if 'atomic.fence' not in code:
    raise RuntimeError('Final WASM interpreter lost its memory fence')
PY
fi
mkdir -p "$OUT"
python3 - "$BUILD/qemu-system-aarch64" "$OUT/qemu-system-aarch64.mjs" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
# QEMU links an extensionless executable; the browser serves its ES module
# with .mjs. Emscripten 7 embeds the output basename in pthread worker URLs.
before = 'new URL("qemu-system-aarch64",import.meta.url)'
after = 'new URL("qemu-system-aarch64.mjs",import.meta.url)'
if source.count(before) != 1:
    raise RuntimeError('Unexpected memory64 pthread worker URL')
Path(sys.argv[2]).write_text(source.replace(before, after))
PY
cp "$BUILD/qemu-system-aarch64.wasm" "$OUT/"
# Newer Emscripten uses the main ES module for its pthread workers.
if [[ -f "$BUILD/qemu-system-aarch64.worker.js" ]]; then
  cp "$BUILD/qemu-system-aarch64.worker.js" "$OUT/"
fi
