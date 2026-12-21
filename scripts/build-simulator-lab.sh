#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
llvm="$root/port/emsdk/upstream/bin"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
out="$root/public/simulator"
mkdir -p "$out"

clang --target=aarch64-none-elf -c "$root/src/simulator/monitor.S" -o "$work/monitor.o"
"$llvm/lld" -flavor gnu -Ttext=0x40080000 -e _start "$work/monitor.o" -o "$work/monitor.elf"
"$llvm/llvm-objcopy" -O binary "$work/monitor.elf" "$work/monitor.bin"
test "$(wc -c < "$work/monitor.bin")" -le 65536

sdk_version="$(xcrun --sdk iphonesimulator --show-sdk-version)"
xcrun --sdk iphonesimulator clang --target=arm64-apple-ios17.0-simulator \
  -c "$root/src/simulator/sample.S" -o "$work/sample.o"
xcrun ld -arch arm64 -platform_version ios-simulator 17.0 "$sdk_version" \
  -static -e _start -image_base 0x41000000 -pagezero_size 0x4000 \
  -o "$work/sample-static.macho" "$work/sample.o"
# ld omits the platform load command for static executables. Preserve the SDK target.
xcrun vtool -set-build-version iossim 17.0 "$sdk_version" -replace \
  -output "$work/sample.macho" "$work/sample-static.macho"
cp "$work/monitor.bin" "$work/sample.macho" "$out/"
chmod 644 "$out/monitor.bin" "$out/sample.macho"
xcrun vtool -show-build "$out/sample.macho"
