#!/usr/bin/env python3
"""Decode a SimFramebuffer SFBR ring file to PNG without third-party modules.

Usage: simfb-ring-to-png.py <ring> [out.png] [--no-flip]

UIKit's renderInContext writes rows bottom-up, so the default flips them for a
normal top-down PNG.
"""
import argparse
import struct
import sys
import zlib


def chunk(kind, data):
    return (struct.pack(">I", len(data)) + kind + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("ring")
    parser.add_argument("png", nargs="?")
    parser.add_argument("--no-flip", action="store_true")
    args = parser.parse_args()

    data = open(args.ring, "rb").read()
    if data[:4] != b"SFBR":
        sys.exit(f"{args.ring}: not an SFBR ring")
    version, nslots, slot_bytes, width, height, stride = struct.unpack_from("<6I", data, 4)
    seq, latest = struct.unpack_from("<QI", data, 32)
    if latest >= nslots:
        sys.exit(f"{args.ring}: latest slot {latest} >= {nslots}")
    offset = 64 + 32 * latest
    slot_seq, stamp, sw, sh, sstride = struct.unpack_from("<QQIII", data, offset)
    start = 4096 + latest * slot_bytes
    if (sw != width or sh != height or sstride < width * 4
            or start + sstride * sh > len(data)):
        sys.exit(f"{args.ring}: torn or truncated slot")
    pixels = data[start:start + sstride * sh]

    out = args.png or args.ring.rsplit(".", 1)[0] + ".png"
    raw = bytearray()
    rows = range(height)
    if not args.no_flip:
        rows = range(height - 1, -1, -1)
    for y in rows:
        row = pixels[y * sstride:y * sstride + width * 4]
        raw.append(0)
        for x in range(width):
            b, g, r, _a = row[x * 4:x * 4 + 4]
            raw += bytes((r, g, b, 255))
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
           + chunk(b"IEND", b""))
    open(out, "wb").write(png)
    print(f"{args.ring}: {width}x{height} stride={stride} seq={seq} slot={latest} -> {out}")


if __name__ == "__main__":
    main()
