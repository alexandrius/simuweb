#!/usr/bin/env python3
"""Prepare the 23G90 N104 early boot experiment from local firmware files."""

import argparse
import hashlib
from pathlib import Path
import struct


KEYBAGD_SHA256 = "720e076608e66ec85756f8cd7866a3fa4af66409b43504ea34053b11e3f9f644"
N104_DTB_SHA256 = "2578900d057d9365c4853a1643b7694743c16ab99422f69f2665288df1f8e6b8"
IM4P_TRUSTCACHE_HEADER = b"\x16\x04IM4P\x16\x04trst\x16\x011\x04\x83"


def check_digest(data, expected, label):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"{label} does not match iPhone12,1 build 23G90")


def patch_keybagd(data):
    check_digest(data, KEYBAGD_SHA256, "keybagd")
    data = bytearray(data)

    # In the --init path, bypass the SEP-dependent system and backup
    # keybag work. The regular daemon entry and entitlements stay intact.
    patch_offset = 0x13080
    nop = bytes.fromhex("1f2003d5")
    data[patch_offset:patch_offset + 8] = nop * 2

    # The two instructions are in the same CodeDirectory SHA-256 page.
    directory = 0x47334
    directory_size = 2634
    hashes_offset = 330
    page_size = 4096
    page, _ = divmod(patch_offset, page_size)
    slot = directory + hashes_offset + page * 32
    old_cdhash = hashlib.sha256(data[directory:directory + directory_size]).digest()[:20]
    data[slot:slot + 32] = hashlib.sha256(
        data[page * page_size:(page + 1) * page_size]
    ).digest()
    new_cdhash = hashlib.sha256(data[directory:directory + directory_size]).digest()[:20]
    return data, old_cdhash, new_cdhash


def update_trustcache(data, old_cdhash, new_cdhash):
    if (
        data[:2] != b"\x30\x83"
        or int.from_bytes(data[2:5], "big") != len(data) - 5
        or data[5:22] != IM4P_TRUSTCACHE_HEADER
        or int.from_bytes(data[22:25], "big") != len(data) - 25
    ):
        raise ValueError("expected the 23G90 IM4P trustcache wrapper")
    header = data[25:49]
    version, cache_id, count = struct.unpack("<I16sI", header)
    if version != 2 or len(data) != 49 + count * 24:
        raise ValueError("invalid version 2 trustcache")
    entries = [data[offset:offset + 24] for offset in range(49, len(data), 24)]
    original = [entry for entry in entries if entry[:20] == old_cdhash]
    if len(original) != 1 or entries != sorted(entries):
        raise ValueError("expected a sorted trustcache with one stock keybagd entry")

    entry = new_cdhash + original[0][20:]
    if entry not in entries:
        entries.append(entry)
    payload = struct.pack("<I16sI", version, cache_id, len(entries)) + b"".join(sorted(entries))
    content = IM4P_TRUSTCACHE_HEADER + len(payload).to_bytes(3, "big") + payload
    return b"\x30\x83" + len(content).to_bytes(3, "big") + content


def patch_device_tree(data, skip_lcd_notify=False):
    check_digest(data, N104_DTB_SHA256, "raw N104 device tree")
    # usermanagerd tests for the property's presence. Hide it while
    # retaining the node layout and the role 0x40 Data volume.
    data = data.replace(b"e-apfs".ljust(32, b"\0"), b"qemu-e-apfs-disabled".ljust(32, b"\0"))
    if skip_lcd_notify:
        # The emulated panel has no ApplePinotLCD platform-function service.
        # A valid timing mode otherwise makes the display workloop wait
        # indefinitely for this provider during a power transition.
        name = b"function-lcd_enable".ljust(32, b"\0")
        if data.count(name) != 1:
            raise ValueError("expected one N104 LCD-enable notification")
        data = data.replace(name, b"qemu-lcd-enable-disabled".ljust(32, b"\0"))
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("keybagd", type=Path, help="stock /usr/libexec/keybagd from the guest")
    parser.add_argument("dtb", type=Path, help="decompressed DeviceTree.n104ap payload")
    parser.add_argument("trustcache", type=Path, help="version 2 IM4P with the private dyld entries")
    parser.add_argument("output_dir", type=Path, help="new directory for generated files")
    parser.add_argument(
        "--skip-lcd-notify", action="store_true",
        help="omit the unavailable LCD power notification for the emulated panel",
    )
    args = parser.parse_args()

    try:
        keybagd, old_cdhash, new_cdhash = patch_keybagd(args.keybagd.read_bytes())
        dtb = patch_device_tree(args.dtb.read_bytes(), args.skip_lcd_notify)
        trustcache = update_trustcache(args.trustcache.read_bytes(), old_cdhash, new_cdhash)
        args.output_dir.mkdir()
        (args.output_dir / "keybagd").write_bytes(keybagd)
        dtb_name = "DeviceTree.no-lcd-notify.dtb" if args.skip_lcd_notify else "DeviceTree.no-e-apfs.dtb"
        (args.output_dir / dtb_name).write_bytes(dtb)
        (args.output_dir / "trustcache.earlyboot.im4p").write_bytes(trustcache)
    except (OSError, ValueError, struct.error) as error:
        parser.exit(1, f"{error}\n")

    print(f"Patched keybagd CDHash {new_cdhash.hex()}")


if __name__ == "__main__":
    main()
