#!/usr/bin/env python3
"""Remove LC_LOAD_DYLIB commands whose install name contains a substring."""
import struct, sys
from pathlib import Path

path = Path(sys.argv[1])
needle = sys.argv[2].encode()
data = bytearray(path.read_bytes())
magic = struct.unpack_from("<I", data, 0)[0]
if magic != 0xFEEDFACF:
    raise SystemExit("not a thin 64-bit Mach-O")
ncmds, sizeofcmds = struct.unpack_from("<II", data, 16)
start = 32
end = start + sizeofcmds
out = bytearray()
removed = 0
off = start
for _ in range(ncmds):
    cmd, size = struct.unpack_from("<II", data, off)
    chunk = data[off:off+size]
    keep = True
    if cmd == 0xC:  # LC_LOAD_DYLIB
        name_off = struct.unpack_from("<I", chunk, 8)[0]
        name = bytes(chunk[name_off:]).split(b"\0", 1)[0]
        if needle in name:
            keep = False
            removed += 1
            print(f"removed LC_LOAD_DYLIB {name.decode(errors='replace')}")
    if keep:
        out += chunk
    off += size
if not removed:
    raise SystemExit("no matching LC_LOAD_DYLIB")
new_size = len(out)
data[start:end] = out + b"\0" * (sizeofcmds - new_size)
struct.pack_into("<II", data, 16, ncmds - removed, new_size)
path.write_bytes(data)
print(f"{path}: {ncmds} -> {ncmds-removed} commands, sizeofcmds {sizeofcmds} -> {new_size}")
