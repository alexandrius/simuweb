#!/usr/bin/env python3
"""Inspect/patch the libdispatch words in the ext4 dyld-cache image.

The shared cache lives in .simuweb-x86/unkernel/cache.img as
/dyld_sim_shared_cache_arm64. Apple's image is mapped at 0x1c0000000, so a
runtime address A is at file offset A - 0x1c0000000.

Two independent patch families exist:

  call sites  five ``bl`` instructions in voucher_activity_create_with_data_2
              (0x1e674f3bc/3dc/3f0/3f4/404) that are changed to ``nop``.
              Keep these: they skip the cold assertion path that killed
              launchctl/configd_sim/metalhostd.
  helpers     the five assertion-helper entries
              (0x1e675f1a0/1c8/1f0/218/240).  These were once overwritten with
              ``ret``; that is global and corrupts unrelated libdispatch
              initialization (SpringBoard stopped in mldr).  Restore them.

Usage:
  scripts/patch-cache-image.py --state
  scripts/patch-cache-image.py --restore-helpers
  scripts/patch-cache-image.py --nop-call-sites
  scripts/patch-cache-image.py --restore-call-sites
  scripts/patch-cache-image.py --apply-helper-rets   # debugging only, not safe

Requires e2fsprogs ``debugfs`` (brew install e2fsprogs).
"""
import argparse
import os
import shutil
import struct
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE_IMG = os.path.join(REPO, ".simuweb-x86/unkernel/cache.img")
RUNTIME_CACHE = os.path.join(
    REPO,
    ".simuweb-x86/unkernel/runtime/System/Library/Caches/com.apple.dyld/"
    "dyld_sim_shared_cache_arm64",
)
CACHE_NAME = "/dyld_sim_shared_cache_arm64"
CACHE_BASE = 0x1C0000000
BLOCK = 4096
NOP = 0xD503201F
RET = 0xD65F03C0

CALL_SITES = [0x1E674F3BC, 0x1E674F3DC, 0x1E674F3F0, 0x1E674F3F4, 0x1E674F404]
HELPERS = [0x1E675F1A0, 0x1E675F1C8, 0x1E675F1F0, 0x1E675F218, 0x1E675F240]


def debugfs_bin():
    for p in (shutil.which("debugfs"), "/opt/homebrew/opt/e2fsprogs/sbin/debugfs"):
        if p and os.path.exists(p):
            return p
    sys.exit("debugfs not found (brew install e2fsprogs)")


def logical_block(addr):
    return (addr - CACHE_BASE) // BLOCK


def physical_block(lb):
    out = subprocess.run(
        [debugfs_bin(), "-R", f"bmap {CACHE_NAME} {lb}", CACHE_IMG],
        capture_output=True,
        text=True,
    )
    nums = [line.strip() for line in out.stdout.splitlines() if line.strip().isdigit()]
    if not nums:
        raise SystemExit(f"bmap failed for logical block {lb}: {out.stdout}{out.stderr}")
    return int(nums[-1])


def read_word(f, addr):
    fo = addr - CACHE_BASE
    pb = physical_block(fo // BLOCK)
    f.seek(pb * BLOCK + fo % BLOCK)
    return struct.unpack("<I", f.read(4))[0]


def original_word(f, addr):
    f.seek(addr - CACHE_BASE)
    return struct.unpack("<I", f.read(4))[0]


def write_words(words):
    """words: list of (addr, value). Groups by physical fs block and writes."""
    by_block = {}
    for addr, value in words:
        fo = addr - CACHE_BASE
        by_block.setdefault(physical_block(fo // BLOCK), []).append((fo % BLOCK, addr, value))
    with open(CACHE_IMG, "r+b") as f:
        for pb, edits in by_block.items():
            f.seek(pb * BLOCK)
            block = bytearray(f.read(BLOCK))
            for within, addr, value in edits:
                block[within : within + 4] = struct.pack("<I", value)
                print(f"  {addr:#x} -> {value:#010x}")
            f.seek(pb * BLOCK)
            f.write(block)
            os.fsync(f.fileno())


def show():
    with open(CACHE_IMG, "rb") as f, open(RUNTIME_CACHE, "rb") as g:
        print("call sites (want nop 0xd503201f):")
        for a in CALL_SITES:
            cur = read_word(f, a)
            orig = original_word(g, a)
            print(f"  {a:#x}: now={cur:#010x} original={orig:#010x} {'nop' if cur == NOP else 'NOT-NOP'}")
        print("helpers (want Apple original):")
        for a in HELPERS:
            cur = read_word(f, a)
            orig = original_word(g, a)
            state = "original" if cur == orig else ("ret" if cur == RET else "MODIFIED")
            print(f"  {a:#x}: now={cur:#010x} original={orig:#010x} {state}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", action="store_true")
    ap.add_argument("--restore-helpers", action="store_true")
    ap.add_argument("--apply-helper-rets", action="store_true")
    ap.add_argument("--nop-call-sites", action="store_true")
    ap.add_argument("--restore-call-sites", action="store_true")
    args = ap.parse_args()

    if args.state:
        show()
        return

    if args.restore_helpers:
        with open(RUNTIME_CACHE, "rb") as g:
            words = [(a, original_word(g, a)) for a in HELPERS]
        print("restoring helper entries from the runtime cache:")
        write_words(words)
    if args.apply_helper_rets:
        print("WARNING: helper rets are global and break SpringBoard init.")
        write_words([(a, RET) for a in HELPERS])
    if args.nop_call_sites:
        print("nop-ing libdispatch call sites:")
        write_words([(a, NOP) for a in CALL_SITES])
    if args.restore_call_sites:
        with open(RUNTIME_CACHE, "rb") as g:
            words = [(a, original_word(g, a)) for a in CALL_SITES]
        print("restoring call sites from the runtime cache:")
        write_words(words)
    show()


if __name__ == "__main__":
    main()
