#!/usr/bin/env python3
"""Patch ARMv8.3 LDAPR instructions in the simulator dyld shared cache.

kwemu does not implement LDAPR; without patching, every execution traps SIGILL
through Darling's signal path. CoreAnimation/UIKit hot loops execute LDAPR in
the shared cache, and GPUCompiler's libLLVM does too (handled separately by
fixldapr2). For shared-cache code we rewrite LDAPR/LDAPRB/LDAPRH/LDAPR(W) to
the stronger LDAR equivalents in:

  * the extracted runtime's dyld_sim_shared_cache_arm64[.01] files, and
  * any ext4 cache images holding copies of those files.

Ext4 images are modified in place through their extent maps (debugfs stat);
no mounting is required. Run this before building snapshots from a fresh
runtime so the cold-boot guest page cache contains the patched instructions.

Requires e2fsprogs ``debugfs`` (brew install e2fsprogs) only for ``--image``.

Usage:
  scripts/patch-cache-ldapr.py --state
  scripts/patch-cache-ldapr.py --apply
  scripts/patch-cache-ldapr.py --apply --image .simuweb-x86/snapshots/cache-27.3-m2w-base.img
"""
import argparse
import bisect
import os
import re
import shutil
import struct
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNTIME_DEFAULT = os.path.join(
    REPO,
    ".simuweb-x86/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/"
    "iOS 27.3.simruntime/Contents/Resources/RuntimeRoot",
)
SITES_DEFAULT = os.path.join(REPO, "scripts/live-guest/ldapr-sites.txt")
CACHE_DIR_REL = "System/Library/Caches/com.apple.dyld"
BLOCK = 4096


def debugfs_bin():
    for p in (shutil.which("debugfs"), "/opt/homebrew/opt/e2fsprogs/sbin/debugfs"):
        if p and os.path.exists(p):
            return p
    sys.exit("debugfs not found (brew install e2fsprogs)")


def load_shared_sites(sites_file):
    sites = {}
    with open(sites_file, "r", encoding="utf-8") as f:
        for line in f:
            p = line.rstrip("\n").split("\t")
            if len(p) != 4 or "dyld_sim_shared_cache" not in p[0]:
                continue
            name = p[0].rsplit("/", 1)[-1]
            sites.setdefault(name, []).append((int(p[1]), int(p[2], 16), int(p[3], 16)))
    if not sites:
        sys.exit(f"no shared-cache LDAPR sites in {sites_file}")
    return sites


def patch_regular(path, sites, apply):
    if not os.path.exists(path):
        print(f"MISSING {path}")
        return (0, 0, 0)
    patched = already = mismatch = 0
    mode = "r+b" if apply else "rb"
    with open(path, mode) as f:
        for off, old, new in sites:
            f.seek(off)
            b = f.read(4)
            if len(b) != 4:
                mismatch += 1
                continue
            w = struct.unpack("<I", b)[0]
            if w == old:
                patched += 1
                if apply:
                    f.seek(off)
                    f.write(struct.pack("<I", new))
            elif w == new:
                already += 1
            else:
                mismatch += 1
        if apply:
            f.flush()
            os.fsync(f.fileno())
    return (patched, already, mismatch)


def parse_extents(debugfs, image, inner_path):
    out = subprocess.run(
        [debugfs, "-R", f"stat {inner_path}", image],
        capture_output=True,
        text=True,
    )
    text = out.stdout
    idx = text.find("EXTENTS:")
    if idx < 0:
        raise RuntimeError(f"no extents for {inner_path} in {image}: {out.stderr}{text[:200]}")
    ents = []
    for m in re.finditer(r"\((\d+)(?:-(\d+))?\):(\d+)(?:-(\d+))?", text[idx:]):
        l0 = int(m.group(1))
        l1 = int(m.group(2)) if m.group(2) is not None else l0
        p0 = int(m.group(3))
        p1 = int(m.group(4)) if m.group(4) is not None else p0
        if l1 - l0 != p1 - p0:
            raise RuntimeError(f"unexpected extent length for {inner_path}: {m.group(0)}")
        ents.append((l0, l1, p0))
    ents.sort()
    return ents


def patch_image(image, sites, apply, debugfs):
    total = [0, 0, 0]
    for name, flist in sites.items():
        inner = "/" + name
        try:
            extents = parse_extents(debugfs, image, inner)
        except RuntimeError as e:
            print(f"SKIP {image} {inner}: {e}")
            continue
        starts = [e[0] for e in extents]
        def phys_block(lb):
            i = bisect.bisect_right(starts, lb) - 1
            if i < 0:
                raise RuntimeError(f"logical block {lb} before first extent")
            l0, l1, p0 = extents[i]
            if lb > l1:
                raise RuntimeError(f"logical block {lb} not in extent (gap at {l0}-{l1})")
            return p0 + (lb - l0)
        by_block = {}
        for off, old, new in flist:
            lb, within = divmod(off, BLOCK)
            try:
                pb = phys_block(lb)
            except RuntimeError as e:
                print(f"SKIP site {name}+{off:#x}: {e}")
                continue
            by_block.setdefault(pb, []).append((within, old, new))
        patched = already = mismatch = 0
        mode = "r+b" if apply else "rb"
        with open(image, mode) as f:
            for pb in sorted(by_block):
                f.seek(pb * BLOCK)
                blk = bytearray(f.read(BLOCK))
                if len(blk) != BLOCK:
                    mismatch += len(by_block[pb])
                    continue
                changed = False
                for within, old, new in by_block[pb]:
                    w = struct.unpack_from("<I", blk, within)[0]
                    if w == old:
                        patched += 1
                        struct.pack_into("<I", blk, within, new)
                        changed = True
                    elif w == new:
                        already += 1
                    else:
                        mismatch += 1
                if apply and changed:
                    f.seek(pb * BLOCK)
                    f.write(blk)
            if apply:
                f.flush()
                os.fsync(f.fileno())
        total[0] += patched
        total[1] += already
        total[2] += mismatch
        print(f"IMAGE {image} {name}: old={patched} already={already} mismatch={mismatch}")
    return tuple(total)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runtime-root", default=os.environ.get("SIMUWEB_RUNTIME_ROOT", RUNTIME_DEFAULT))
    ap.add_argument("--sites", default=SITES_DEFAULT)
    ap.add_argument("--image", action="append", default=[])
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--state", action="store_true")
    ap.add_argument("--no-runtime", action="store_true")
    args = ap.parse_args()

    sites = load_shared_sites(args.sites)
    total = sum(len(v) for v in sites.values())
    print(f"shared-cache LDAPR sites: {total} ({', '.join(f'{k}={len(v)}' for k, v in sites.items())})")
    grand = [0, 0, 0]
    if not args.no_runtime:
        cdir = os.path.join(args.runtime_root, CACHE_DIR_REL)
        for name, flist in sites.items():
            p = os.path.join(cdir, name)
            patched, already, mismatch = patch_regular(p, flist, args.apply)
            grand[0] += patched; grand[1] += already; grand[2] += mismatch
            print(f"FILE  {p}: old={patched} already={already} mismatch={mismatch}")
    if args.image:
        dbg = debugfs_bin()
        for img in args.image:
            p, a, m = patch_image(img, sites, args.apply, dbg)
            grand[0] += p; grand[1] += a; grand[2] += m
    mode = "APPLIED" if args.apply else "CHECK"
    print(f"{mode} old={grand[0]} already={grand[1]} mismatch={grand[2]}")
    if not args.apply and grand[2] > 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
