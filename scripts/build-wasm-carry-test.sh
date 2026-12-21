#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLVM="$ROOT/port/emsdk/upstream/bin"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
mkdir -p "$ROOT/public/ios-qemu"
"${AARCH64_CC:-clang}" --target=aarch64-none-elf -c "$ROOT/test/aarch64-carry.S" -o "$TEST_DIR/carry.o"
"$LLVM/lld" -flavor gnu -Ttext=0x40080000 -e _start "$TEST_DIR/carry.o" -o "$TEST_DIR/carry.elf"
"$LLVM/llvm-objcopy" -O binary "$TEST_DIR/carry.elf" "$ROOT/public/ios-qemu/carry.bin"
