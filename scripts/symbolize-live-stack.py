#!/usr/bin/env python3
"""Symbolize the stack words dumped by dump-live-tasks.sh.

Usage: scripts/symbolize-live-stack.py artifacts/live-node-stackdump-180.log [--work DIR]

It parses the last "-- stack" block, the matching "-- exec-maps" block, and the
dyld shared-cache .map, then prints every stack word that lands in an
executable image with an atos symbol when a host file is available.
"""
import bisect
import os
import re
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNTIME = os.path.join(
    REPO,
    ".simuweb-x86/unkernel/runtime/System/Library/Caches/com.apple.dyld/"
    "dyld_sim_shared_cache_arm64.map",
)


def parse_cache_map(path):
    images = []
    img = None
    for line in open(path, errors="replace"):
        if line.startswith("/"):
            img = line.strip()
            continue
        m = re.match(r"\s+(\S+)\s+0x([0-9A-Fa-f]+) -> 0x([0-9A-Fa-f]+)", line)
        if m and img and m.group(1) == "__TEXT":
            images.append((int(m.group(2), 16), int(m.group(3), 16), img))
    images.sort()
    return images


def parse_artifact(path):
    txt = open(path, errors="replace").read()
    # last stack block
    blocks = list(re.finditer(r"^-- stack pid=(\d+) sp=(?:0x)?([0-9a-fA-F]+)\n", txt, re.M))
    if not blocks:
        sys.exit("no -- stack block in " + path)
    b = blocks[-1]
    pid = b.group(1)
    words = []
    for line in txt[b.end():].splitlines():
        if line.startswith("--"):
            break
        for w in line.split():
            try:
                words.append(int(w, 16))
            except ValueError:
                pass
    # the exec-maps block for this pid
    maps = {}
    m = re.search(rf"^-- exec-maps pid={pid}\n(.*?)(?=^-- |\Z)", txt, re.M | re.S)
    if m:
        for line in m.group(1).splitlines():
            parts = line.split()
            if len(parts) < 6 or "/" not in parts[5]:
                continue
            a, b2 = parts[0].split("-")
            start, end = int(a, 16), int(b2, 16)
            path = line.split(None, 5)[5].strip()
            maps.setdefault(path, []).append((start, end))
    return pid, words, maps


def host_path(path, work):
    if path.startswith("/runtime/"):
        return os.path.join(REPO, ".simuweb-x86/unkernel/runtime", path[len("/runtime/"):])
    if path.startswith("/root/.darling/"):
        return os.path.join(
            REPO,
            ".simuweb-x86/unkernel/darling-x86sim/libexec/darling",
            path[len("/root/.darling/"):],
        )
    if path.startswith("/work/") and work:
        return os.path.join(work, path[len("/work/"):])
    return None


def atos(path, load, addr):
    if not path or not os.path.exists(path):
        return None
    try:
        out = subprocess.run(
            ["atos", "-arch", "arm64", "-o", path, "-l", hex(load), hex(addr)],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        return out or None
    except Exception:
        return None


def main():
    artifact = sys.argv[1] if len(sys.argv) > 1 else os.path.join(REPO, "artifacts/live-node-stackdump-180.log")
    work = None
    if "--work" in sys.argv:
        work = sys.argv[sys.argv.index("--work") + 1]
    cache = parse_cache_map(RUNTIME)
    cstarts = [x[0] for x in cache]
    pid, words, maps = parse_artifact(artifact)
    print(f"pid={pid} stack_words={len(words)}")
    seen = set()
    for i, w in enumerate(words):
        if w in seen:
            continue
        seen.add(w)
        label = None
        for path, ranges in maps.items():
            for start, end in ranges:
                if start <= w < end:
                    label = f"{path}+0x{w-start:x}"
                    sym = atos(host_path(path, work), start, w)
                    if sym:
                        label += f"  {sym}"
                    break
            if label:
                break
        if not label:
            ix = bisect.bisect_right(cstarts, w) - 1
            if ix >= 0:
                start, end, img = cache[ix]
                if start <= w < end:
                    label = f"{img}+0x{w-start:x}"
                    sym = atos(host_path(img, work), start, w)
                    if sym:
                        label += f"  {sym}"
        if label:
            print(f"  [{i:02d}] {w:016x}  {label}")


if __name__ == "__main__":
    main()
