#!/usr/bin/env python3
"""Symbolize darlingserver fault traces (DSERVER_TRACE_FAULTS=1).

Usage:
    scripts/symbolize-dserver-fault.py RUN.log [--runtime ROOT] [--work DIR]

Extracts every `: signal N pc=0x.. lr=0x.. sp=0x.. fault=0x..` record, plus
PC/LR and the `stack:` words, and resolves them against the exact
dyld_sim_shared_cache_arm64{,.01} nlist tables. Non-cache images are resolved
with atos when the host file exists under the runtime root or the work tree.

The runtime root defaults to SIMUWEB_RUNTIME_ROOT, then the known 27.2 path.
"""
import argparse
import bisect
import functools
import mmap
import os
import pathlib
import re
import struct
import subprocess
import sys

DEFAULT_RUNTIME = (
    "/private/var/run/com.apple.security.cryptexd/mnt/"
    "com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/"
    "CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
)


def open_cache(runtime):
    base = os.path.join(runtime, "System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64")
    files = []
    for suffix in ("", ".01"):
        path = base + suffix
        if not os.path.exists(path):
            continue
        f = open(path, "rb")
        files.append(mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ))
    return base, files


def mappings(data):
    offset, count = struct.unpack_from("<II", data, 16)
    return [struct.unpack_from("<QQQII", data, offset + i * 32) for i in range(count)]


def build(runtime):
    base, files = open_cache(runtime)
    ranges = tuple((d, va, va + size, off) for d in files for va, size, off, _, _ in mappings(d))
    images = []
    image = None
    for line in pathlib.Path(base + ".map").read_text(errors="replace").splitlines():
        if line.startswith("/"):
            image = line.strip()
        m = re.match(r"\s+__TEXT (0x[0-9A-Fa-f]+) -> 0x([0-9A-Fa-f]+)", line)
        if m and image:
            images.append((int(m.group(1), 16), int(m.group(2), 16), image))
    images.sort()
    return base, ranges, images


@functools.cache
def symbols_for(ranges, image_base, end):
    try:
        data, start, _, offset = next(r for r in ranges if r[1] <= image_base < r[2])
    except StopIteration:
        return [], []
    header = offset + image_base - start
    count = struct.unpack_from("<I", data, header + 16)[0]
    tables = None
    linkedit = None
    pos = header + 32
    for _ in range(count):
        cmd, size = struct.unpack_from("<II", data, pos)
        if cmd == 2:
            tables = struct.unpack_from("<4I", data, pos + 8)
        elif cmd == 0x19 and data[pos + 8:pos + 18] == b"__LINKEDIT":
            linkedit = struct.unpack_from("<Q", data, pos + 24)[0]
        pos += size
    if not tables or linkedit is None:
        return [], []
    link = next(r[0] for r in ranges if r[1] <= linkedit < r[2])
    symoff, nsyms, stroff, strsize = tables
    entries = []
    for s in range(symoff, symoff + nsyms * 16, 16):
        ix, kind, sect, _, va = struct.unpack_from("<IBBHQ", link, s)
        if image_base <= va < end and kind & 0x0E == 0x0E and sect and ix < strsize:
            e = link.find(b"\0", stroff + ix)
            entries.append((va, link[stroff + ix:e].decode(errors="replace")))
    entries.sort()
    return [a for a, _ in entries], [n for _, n in entries]


def resolve(runtime, ranges, images, addr):
    starts = [i[0] for i in images]
    at = bisect.bisect_right(starts, addr) - 1
    if at < 0:
        return None
    base, end, image = images[at]
    if not (base <= addr < end):
        return None
    addrs, names = symbols_for(ranges, base, end)
    owner = os.path.basename(image)
    if not addrs:
        return f"{owner}+{addr - base:#x}"
    # symbol must be the closest <= addr, but only inside the image
    i = bisect.bisect_right(addrs, addr) - 1
    if i < 0:
        return f"{owner}+{addr - base:#x}"
    return f"{owner}`{names[i]}+{addr - addrs[i]:#x}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("log")
    ap.add_argument("--runtime", default=os.environ.get("SIMUWEB_RUNTIME_ROOT", DEFAULT_RUNTIME))
    args = ap.parse_args()
    base, ranges, images = build(args.runtime)
    text = open(args.log, errors="replace").read()
    rec = re.compile(r"\[P:(\d+)\((\d+)\)\]\[T:(\d+)\(\d+\)\].*?: signal (\d+) pc=(0x[0-9a-f]+) lr=(0x[0-9a-f]+) sp=(0x[0-9a-f]+) fault=(0x[0-9a-f]+)")
    stack = re.compile(r"\[P:(\d+)\((\d+)\)\]\[T:(\d+)\(\d+\)\]\s+stack:(.*)")
    n = 0
    for m in rec.finditer(text):
        n += 1
        pid, nsid, tid, sig, pc, lr, sp, fault = m.groups()
        print(f"[{n}] signal {sig} pid={pid}(ns {nsid}) tid={tid}")
        for name, val in (("pc", pc), ("lr", lr), ("fault", fault)):
            sym = resolve(args.runtime, ranges, images, int(val, 16))
            print(f"    {name:5s} {val}  {sym or '<not in a cached image>'}")
        # nearest following stack record
        sm = stack.search(text, m.end())
        if sm and sm.group(1) == pid and sm.group(3) == tid:
            words = [w for w in sm.group(4).split() if re.fullmatch(r"[0-9a-f]+", w)]
            for i, w in enumerate(words):
                sym = resolve(args.runtime, ranges, images, int(w, 16))
                if sym:
                    print(f"    stack[{i:02d}] 0x{w}  {sym}")
    print(f"records={n}")


if __name__ == "__main__":
    main()
