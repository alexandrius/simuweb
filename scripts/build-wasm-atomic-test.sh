#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLVM="$ROOT/port/emsdk/upstream/bin"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
mkdir -p "$ROOT/public/ios-qemu"
for variant in atomic atomic-high; do
  defines=(-DTEST_HIGH_MEMORY=0)
  if [[ "$variant" == atomic-high ]]; then defines=(-DTEST_HIGH_MEMORY=1); fi
  "${AARCH64_CC:-clang}" --target=aarch64-none-elf "${defines[@]}" \
    -c "$ROOT/test/aarch64-atomic.S" -o "$TEST_DIR/atomic.o"
  "$LLVM/lld" -flavor gnu -Ttext=0x40080000 -e _start "$TEST_DIR/atomic.o" -o "$TEST_DIR/atomic.elf"
  "$LLVM/llvm-objcopy" -O binary "$TEST_DIR/atomic.elf" "$ROOT/public/ios-qemu/$variant.bin"
done
