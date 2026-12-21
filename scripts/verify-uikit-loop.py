#!/usr/bin/env python3
"""Verify the arm64 UIKit loop acceptance from its log and SimFramebuffer ring.

Usage: verify-uikit-loop.py [loop.log] [simfb.ring]
Requires: >=10 distinct frames/s over >=30 s and tap < 500 ms.
"""
import re
import struct
import sys
from pathlib import Path

log_path = Path(sys.argv[1] if len(sys.argv) > 1 else ".simuweb-x86/unkernel/loop.log")
ring_path = Path(sys.argv[2] if len(sys.argv) > 2 else ".simuweb-x86/unkernel/simfb.ring")

text = log_path.read_text(errors="replace")
m = re.search(
    r"SIMUWEB_FPS frames=(\d+) distinct=(\d+) sec=([0-9.]+) fps=([0-9.]+) tap_ms=([0-9.]+)",
    text,
)
if not m:
    print("FAIL: no SIMUWEB_FPS line in", log_path)
    sys.exit(1)
frames, distinct, secs, fps, tap_ms = m.groups()
frames, distinct, secs, fps, tap_ms = (
    int(frames), int(distinct), float(secs), float(fps), float(tap_ms),
)

data = ring_path.read_bytes()
magic = data[:4]
version, nslots, slot_bytes, width, height, stride = struct.unpack_from("<6I", data, 4)
seq = struct.unpack_from("<Q", data, 32)[0]

checks = [
    ("frames >= 300", frames >= 300),
    ("distinct >= 300", distinct >= 300),
    ("seconds >= 30", secs >= 30.0),
    ("fps >= 10", fps >= 10.0),
    ("tap_ms < 500", tap_ms < 500.0),
    ("ring magic SFBR", magic == b"SFBR"),
    ("ring seq >= 300", seq >= 300),
    ("ring size matches", len(data) >= 4096 + nslots * slot_bytes),
]
for name, ok in checks:
    print(("PASS " if ok else "FAIL ") + name)
print(
    f"frames={frames} distinct={distinct} sec={secs:.1f} fps={fps:.1f} "
    f"tap_ms={tap_ms:.1f} ring={width}x{height} seq={seq}"
)
sys.exit(0 if all(ok for _, ok in checks) else 1)
