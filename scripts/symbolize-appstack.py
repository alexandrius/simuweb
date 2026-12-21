#!/usr/bin/env python3
"""Symbolize SpringBoard's high guest-stack capture.

Usage: symbolize-appstack.py nc-appstack.bin [start_hex]

The SpringBoard guest main-thread app stack is the fixed mapping
ffffcf000-fffffc000; scans 8-byte words for SpringBoard.framework text
pointers (0x52a000000-0x52aefc000) and symbolizes them with atos. Cache
pointers are mapped to image names via the runtime cache .map.
"""
import os
import re
import struct
import subprocess
import sys

RUNTIME = (
    "/private/var/run/com.apple.security.cryptexd/mnt/"
    "com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/"
    "Library/Developer/CoreSimulator/Profiles/Runtimes/"
    "iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
)
SB = RUNTIME + "/System/Library/PrivateFrameworks/SpringBoard.framework/SpringBoard"
CACHE = (
    RUNTIME + "/System/Library/Caches/com.apple.dyld/"
    "dyld_sim_shared_cache_arm64"
)
MAP = CACHE + ".map"
SB_LO, SB_HI = 0x52A000000, 0x52AEFC000


def load_images():
    imgs = []
    try:
        blocks = open(MAP, errors="ignore").read().split("\n\n")
    except OSError:
        return imgs
    for block in blocks:
        lines = block.strip().splitlines()
        if not lines:
            continue
        path = lines[0].strip()
        for line in lines[1:]:
            m = re.search(r"__TEXT\s+0x([0-9A-Fa-f]+)\s*->\s*0x([0-9A-Fa-f]+)", line)
            if m:
                imgs.append((int(m.group(1), 16), int(m.group(2), 16), path))
                break
    return imgs


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    data = open(sys.argv[1], "rb").read()
    start = int(sys.argv[2], 16) if len(sys.argv) > 2 else 0xFFFFCF000
    sb_hits, cache_hits = [], []
    images = load_images()
    for off in range(0, len(data) - 7, 8):
        value = struct.unpack_from("<Q", data, off)[0]
        if SB_LO <= value < SB_HI:
            sb_hits.append((start + off, value))
        elif 0x1C0001000 <= value < 0x221D28000:
            image = next((p for lo, hi, p in images if lo <= value < hi), None)
            if image:
                cache_hits.append((start + off, value, image))

    if sb_hits:
        addrs = [hex(v) for _, v in sb_hits]
        out = subprocess.run(
            ["atos", "-o", SB, "-l", "0x52a000000", *addrs],
            capture_output=True, text=True,
        ).stdout.splitlines()
        print("== SpringBoard frames")
        for (addr, value), sym in zip(sb_hits, out):
            print(f"0x{addr:X} 0x{value:X} {sym}")

    if cache_hits:
        print("== cache frames")
        for addr, value, image in cache_hits:
            print(f"0x{addr:X} 0x{value:X} {image}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
