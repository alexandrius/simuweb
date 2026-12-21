#!/usr/bin/env bash
# Build qemu-system-aarch64 for WebAssembly from ktock/qemu-wasm.
#
# This is the upstream build used by SimuWeb Stage 1. It produces the runtime
# (out.js + .wasm + worker). The guest data package is separate; for the demo
# image use scripts/fetch-qemu-assets.sh instead.
#
# Requirements:
#   - Docker (the qemu-wasm Dockerfile compiles glib/pixman with Emscripten)
#   - ~15 GB free disk, 8 GB RAM, 30-60 minutes
#
# Usage:
#   bash scripts/build-qemu-wasm.sh
#   BUILD_DIR=/path/to/build bash scripts/build-qemu-wasm.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${BUILD_DIR:-$ROOT/.build}"
REPO="$BUILD_DIR/qemu-wasm"
CONTAINER="simuweb-qemu-build"
IMAGE="simuweb-qemu-build:latest"

command -v docker >/dev/null 2>&1 || {
  echo "docker is required. Install Docker Desktop, colima, or podman-docker." >&2
  exit 1
}

mkdir -p "$BUILD_DIR"
if [[ ! -d "$REPO/.git" ]]; then
  echo "Cloning qemu-wasm into $REPO"
  git clone --depth 1 https://github.com/ktock/qemu-wasm.git "$REPO"
fi

echo "Building the Emscripten toolchain image (this takes a while)…"
docker build -t "$IMAGE" - < "$REPO/Dockerfile"

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker run --rm -d --name "$CONTAINER" -v "$REPO":/qemu:ro "$IMAGE" >/dev/null

EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"

echo "Configuring qemu-system-aarch64…"
docker exec "$CONTAINER" emconfigure /qemu/configure \
  --static --target-list=aarch64-softmmu --cpu=wasm32 --cross-prefix= \
  --without-default-features --enable-system --with-coroutine=fiber --enable-virtfs \
  --extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
  --extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

echo "Compiling (this is the long part)…"
docker exec "$CONTAINER" emmake make -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc)" qemu-system-aarch64

OUT="$ROOT/public/qemu-build"
mkdir -p "$OUT"
for artifact in qemu-system-aarch64.wasm qemu-system-aarch64.worker.js out.js; do
  docker cp "$CONTAINER:/build/$artifact" "$OUT/$artifact"
done

docker rm -f "$CONTAINER" >/dev/null

echo
echo "Built runtime copied to $OUT"
echo "Rename/copy the files into public/qemu/ and update the checksums in the fetch script."
