#!/usr/bin/env bash
# Build mallocshim.dylib (the low-address malloc + TBI/LDAPR/CRASH shim).
#
# It is the first dylib in Bootstrap.Child.DYLD_INSERT_LIBRARIES. The build
# needs -Wl,-undefined,dynamic_lookup because it calls into symbols provided by
# libsimshim / the runtime at load time (e.g. _soft_icr).
#
# The crash handler prints the receiver's isa/class (MALLOCSHIM-CRASH x0isa= /
# x0class=) to help identify null-method-list msgSend crashes.
set -euo pipefail
cd "$(dirname "$0")"

out="${1:-mallocshim.dylib}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"

xcrun --sdk iphonesimulator clang -arch arm64 -dynamiclib \
    -target arm64-apple-ios17.0-simulator \
    -isysroot "$sdk" \
    -Wl,-undefined,dynamic_lookup \
    -install_name /tmp/mallocshim-guard.dylib \
    -o "$out" mallocshim.c

echo "built $out"
