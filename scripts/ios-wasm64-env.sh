#!/usr/bin/env bash
# Source this only for the separate memory64 build.
IOS_WASM64_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
export EM_CONFIG="$IOS_WASM64_ROOT/port/emsdk64/.emscripten"
export EM_CACHE="$IOS_WASM64_ROOT/port/emsdk64/upstream/emscripten/cache"
export PATH="$IOS_WASM64_ROOT/port/emsdk64/upstream/emscripten:$PATH"
export PKG_CONFIG_LIBDIR="$IOS_WASM64_ROOT/port/wasm64-target/lib/pkgconfig"
export PKG_CONFIG_PATH=""
