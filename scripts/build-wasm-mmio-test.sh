#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLVM="$ROOT/port/emsdk/upstream/bin"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
"${AARCH64_CC:-clang}" --target=aarch64-none-elf -c "$ROOT/test/aarch64-mmio.S" -o "$TEST_DIR/mmio.o"
"$LLVM/lld" -flavor gnu -Ttext=0x40080000 -e _start "$TEST_DIR/mmio.o" -o "$TEST_DIR/mmio.elf"
"$LLVM/llvm-objcopy" -O binary "$TEST_DIR/mmio.elf" "$ROOT/public/ios-qemu/mmio.bin"
