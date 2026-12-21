#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLVM="$ROOT/port/emsdk64/upstream/bin"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
mkdir -p "$ROOT/test/generated"
for high in 0 1; do
  "${AARCH64_CC:-clang}" --target=aarch64-none-elf -D"HIGH_MEMORY=$high" -c "$ROOT/test/aarch64-graphics16k.S" -o "$TEST_DIR/graphics.o"
  "$LLVM/lld" -flavor gnu -Ttext=0x40080000 -e _start "$TEST_DIR/graphics.o" -o "$TEST_DIR/graphics.elf"
  "$LLVM/llvm-objcopy" -O binary "$TEST_DIR/graphics.elf" "$ROOT/test/generated/graphics16k-$high.bin"
done
