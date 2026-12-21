#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLVM="$ROOT/port/emsdk64/upstream/bin"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
mkdir -p "$ROOT/test/generated"
for fixture in parallel-cpu parallel-casp parallel-clock parallel-barrier; do
  "${AARCH64_CC:-clang}" --target=aarch64-none-elf -march=armv8.1-a \
    -c "$ROOT/test/fixtures/$fixture.S" -o "$TEST_DIR/$fixture.o"
  "$LLVM/lld" -flavor gnu -Ttext=0x40080000 -e _start \
    "$TEST_DIR/$fixture.o" -o "$TEST_DIR/$fixture.elf"
  "$LLVM/llvm-objcopy" -O binary "$TEST_DIR/$fixture.elf" "$ROOT/test/generated/$fixture.bin"
done
