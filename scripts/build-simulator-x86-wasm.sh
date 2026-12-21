#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/ios-wasm64-env.sh"
root="$IOS_WASM64_ROOT"
build="$root/port/qemu-wasm/build-simulator-x86-wasm"
out="$root/public/simulator-x86-qemu"
sdk="$root/port/emsdk64/upstream/emscripten"
prefix="$root/port/wasm64-target"

bash "$root/scripts/build-wasm64-binaryen.sh"
export EM_BINARYEN_ROOT="$root/port/wasm64-binaryen"
export CC="$root/port/wasm64-build/bin/emcc"
export CXX="$root/port/wasm64-build/bin/em++"
export AR="$sdk/emar" RANLIB="$sdk/emranlib" NM="$root/port/emsdk64/upstream/bin/llvm-nm"
export CFLAGS="-O2 -I$prefix/include"
export LDFLAGS="-L$prefix/lib"

mkdir -p "$build"
if [[ ! -f "$build/build.ninja" ]]; then
  (cd "$build"
   ../configure --static --target-list=x86_64-softmmu --cpu=wasm64 \
     --python="$root/port/wasm-venv/bin/python" --cross-prefix= \
     --without-default-features --enable-system --with-coroutine=fiber \
     --disable-tcg-interpreter --enable-pixman --disable-werror \
     --disable-docs --disable-tools --disable-guest-agent)
fi

link_args="['-L$prefix/lib', '-pthread', '-O2', '-sGROWABLE_ARRAYBUFFERS=2',
 '-sASYNCIFY=1', '-sASYNCIFY_IMPORTS=ffi_call_js', '-sPROXY_TO_PTHREAD=1',
 '-sFORCE_FILESYSTEM=1', '-sALLOW_TABLE_GROWTH=1', '-sALLOW_MEMORY_GROWTH=1',
 '-sINITIAL_MEMORY=536870912', '-sMAXIMUM_MEMORY=12884901888',
 '-sMEMORY_GROWTH_LINEAR_STEP=67108864', '-sSTACK_SIZE=2097152', '-sDEFAULT_PTHREAD_STACK_SIZE=2097152',
 '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createSimulatorX86',
 '-sENVIRONMENT=worker', '-sPTHREAD_POOL_SIZE=8', '-sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,ENV,callMain',
 '-sEXPORTED_FUNCTIONS=_main', '-lworkerfs.js', '--post-js=$root/scripts/ios-wasm-memory.js']"
# An Emscripten fiber's rewind function belongs to the worker that suspended it.
# QEMU's shared coroutine pool can hand that fiber to another worker.
"$build/pyvenv/bin/meson" configure "$build" -Dcoroutine_pool=false "-Dc_link_args=$link_args"
ninja -C "$build" -j "${JOBS:-5}" qemu-system-x86_64

mkdir -p "$out/bios"
python3 - "$build/qemu-system-x86_64" "$out/qemu-system-x86_64.mjs" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1]).read_text()
before = 'new URL("qemu-system-x86_64",import.meta.url)'
after = '(Module["simuwebPthreadWorkerUrl"] || new URL("qemu-system-x86_64.mjs",import.meta.url))'
if source.count(before) != 1:
    raise RuntimeError('Unexpected x86 pthread worker URL')
Path(sys.argv[2]).write_text(source.replace(before, after))
PY
cp "$build/qemu-system-x86_64.wasm" "$out/"
for rom in bios-256k.bin vgabios-stdvga.bin kvmvapic.bin linuxboot_dma.bin efi-virtio.rom; do
  cp "$root/port/qemu-wasm/pc-bios/$rom" "$out/bios/"
done
