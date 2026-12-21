#!/usr/bin/env python3
"""Rewrite LC_LOAD_DYLINKER in a 64-bit little-endian Mach-O in place."""

import argparse
import struct
from pathlib import Path

LC_LOAD_DYLINKER = 0xE
MH_MAGIC_64 = 0xFEEDFACF


def patch(path: Path, dylinker: str) -> None:
    data = bytearray(path.read_bytes())
    if len(data) < 32:
        raise SystemExit(f"{path}: file is too short")
    magic = struct.unpack_from("<I", data, 0)[0]
    if magic != MH_MAGIC_64:
        raise SystemExit(f"{path}: expected a 64-bit little-endian Mach-O (magic {magic:#x})")

    ncmds, _sizeofcmds = struct.unpack_from("<II", data, 16)
    offset = 32
    patched = 0
    for index in range(ncmds):
        if offset + 8 > len(data):
            raise SystemExit(f"{path}: load command {index} runs past end of file")
        cmd, cmdsize = struct.unpack_from("<II", data, offset)
        if cmdsize < 8 or offset + cmdsize > len(data):
            raise SystemExit(f"{path}: invalid load command size {cmdsize}")
        if cmd == LC_LOAD_DYLINKER:
            if cmdsize < 12:
                raise SystemExit(f"{path}: LC_LOAD_DYLINKER is too small")
            name_offset = struct.unpack_from("<I", data, offset + 8)[0]
            name_start = offset + name_offset
            name_end = data.find(b"\0", name_start, offset + cmdsize)
            if name_start < offset + 12 or name_end < 0:
                raise SystemExit(f"{path}: malformed LC_LOAD_DYLINKER")
            old_name = bytes(data[name_start:name_end]).decode("utf-8", "replace")
            encoded = dylinker.encode("utf-8") + b"\0"
            available = offset + cmdsize - name_start
            if len(encoded) > available:
                raise SystemExit(
                    f"{path}: new dylinker {dylinker!r} needs {len(encoded)} bytes, "
                    f"but only {available} are available"
                )
            data[name_start:name_start + available] = encoded + b"\0" * (available - len(encoded))
            print(f"{path}: {old_name} -> {dylinker}")
            patched += 1
        offset += cmdsize

    if not patched:
        raise SystemExit(f"{path}: no LC_LOAD_DYLINKER command found")
    path.write_bytes(data)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("macho", type=Path)
    parser.add_argument("dylinker")
    args = parser.parse_args()
    patch(args.macho, args.dylinker)


if __name__ == "__main__":
    main()
