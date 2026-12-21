#!/usr/bin/env bash
# Rebuild the patched x86Sim host shims used by the lean browser runner from
# the original sources in $WORK/x86sim-payload/host and the patches in
# docs/patches/:
#   metalhostd      streaming vkmtl buffer sync (no per-frame malloc/realloc)
#   SimFramebuffer  synced rotating display surfaces + dirty-rect accumulation
#
#   scripts/build-x86sim-host-shims.sh [OUT_DIR] [WORK_DIR]
#
# The resulting binaries replace:
#   $WORK/x86sim-payload/host/metalhostd/arm64/metalhostd
#   $WORK/x86sim-payload/host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer
# (A snapshot only picks them up after a fresh cold boot from the base; the
# running metalhostd/backboardd processes already loaded the old code.)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-/tmp/opencode/x86sim-host-build}"
WORK="${2:-/tmp/opencode/simuweb-smp4}"
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
CC=(xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -isysroot "$SDK" -O2 -fno-objc-arc -fblocks
    -Wno-deprecated-declarations -Wno-unguarded-availability-new -Wno-initializer-overrides)

rm -rf "$OUT/metalhostd" "$OUT/simfb"
mkdir -p "$OUT/metalhostd" "$OUT/simfb"

cp "$WORK/x86sim-payload/host/metalhostd/"{metalhostd.m,vkmtl.m,vkmtl_proto.h} "$OUT/metalhostd/"
(cd "$OUT/metalhostd" && patch -p1 --quiet < "$REPO/docs/patches/x86sim-metalhostd-stream-sync.patch")
"${CC[@]}" -o "$OUT/metalhostd/metalhostd" "$OUT/metalhostd/metalhostd.m" "$OUT/metalhostd/vkmtl.m" \
  -framework Foundation -framework Metal -framework IOSurface -framework CoreFoundation

cp "$WORK/x86sim-payload/host/simfb/simfb.c" "$OUT/simfb/"
(cd "$OUT/simfb" && patch -p1 --quiet < "$REPO/docs/patches/x86sim-simfb-sync-surfaces.patch")
"${CC[@]}" -dynamiclib -install_name /System/Library/PrivateFrameworks/SimFramebuffer.framework/SimFramebuffer \
  -o "$OUT/simfb/SimFramebuffer" "$OUT/simfb/simfb.c" \
  -framework CoreFoundation -framework CoreGraphics -framework IOSurface

echo "built:"
ls -l "$OUT/metalhostd/metalhostd" "$OUT/simfb/SimFramebuffer"
