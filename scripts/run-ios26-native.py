#!/usr/bin/env python3
"""Launch the verified native t8030 display profile from a private writable clone."""
import argparse
import fcntl
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
firmware = root / 'port/firmware/iPhone12,1_26.6.2_extract'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--ram', choices=['2048M', '4G'], default='4G')
parser.add_argument('--display', choices=['cocoa', 'none'], default='cocoa')
parser.add_argument('--icount', type=int, choices=range(11), metavar='0..10',
                    help='optional instruction-clock shift; default uses the normal clock')
parser.add_argument('--work-dir', type=Path, help='directory for the writable guest clone')
parser.add_argument('--prepare-only', action='store_true', help='prepare the clone without starting QEMU')
parser.add_argument('--stock-keystore', action='store_true',
                    help='leave the guest AppleKeyStore user client enabled for SEP diagnostics')
args = parser.parse_args()
default_profile = 'native-stock-keystore' if args.stock_keystore else 'native-display'
work = (args.work_dir or root / 'port/firmware' / default_profile).resolve()
binary = root / 'port/qemu-wasm/build-native/qemu-system-aarch64'
names = ['nvram', 'nvme.2', 'nvme.3', 'nvme.4', 'nvme.6', 'nvme.7']
files = {
    'nand.img': root / 'port/firmware/nvme-browser-source.img',
    **{name: firmware / 'nvme' / name for name in names},
}
kernel = firmware / 'kernelcache.release.iphone12b'
tree = firmware / 'DeviceTree.no-lcd-notify.dtb'
trustcache = firmware / '094-95954-090.dmg.aea.trustcache.prefs'
root_hash = firmware / '094-95954-090.dmg.aea.root_hash'
for source in [binary, kernel, tree, trustcache, root_hash, *files.values()]:
    if not source.is_file():
        parser.error(f'missing prepared dependency: {source}')
work.mkdir(parents=True, exist_ok=True)
lock = (work / '.lock').open('a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    parser.error(f'this native profile is already running: {work}')
os.set_inheritable(lock.fileno(), True)
for name, source in files.items():
    destination = work / name
    if not destination.exists():
        # macOS/APFS clones preserve the sparse 32 GiB source without copying it.
        temporary = work / f'.{name}.{os.getpid()}.tmp'
        try:
            subprocess.run(['cp', '-c', str(source), str(temporary)], check=True)
            temporary.rename(destination)
        finally:
            temporary.unlink(missing_ok=True)
if args.prepare_only:
    print(f'Prepared native display image and namespaces in {work}')
    raise SystemExit(0)
env = dict(os.environ, T8030_DISPLAY='1', KPF_SKIP_DISPLAY_PIPELINE='0',
           KPF_EMULATED_PANEL='1', KPF_AKS_UNAVAILABLE='0' if args.stock_keystore else '1',
           KPF_SKIP_ROOT_HASH_PANIC='1', KPF_SKIP_S8000AES_REGISTER_PANIC='1',
           KPF_FIX_DEBUGGER_PAC='1', KPF_STRIP_PAC='1', APPLE_WDT_NO_IRQ='1')
def option_path(path):
    return str(path).replace(',', ',,')
command = [str(binary), '-M',
           f't8030,trustcache-filename={option_path(trustcache)},root-hash-filename={option_path(root_hash)},kaslr-off=on,boot-mode=exit_recovery',
           '-kernel', str(kernel), '-dtb', str(tree),
           '-append', 'debug=0x14e kextlog=0xffff serial=3 allow-root-hash-mismatch=1 launchd_log_serial=1 wdt=-1 -wdt_no_pmu iomfb_vistub=1 iomfb_pcc_disable=1',
           '-smp', '6', '-m', args.ram, '-accel', 'tcg,thread=single',
           '-no-reboot', '-display', args.display,
           '-serial', f'file:{work / "boot.log"}',
           '-monitor', f'unix:{work / "monitor.sock"},server,nowait']
if args.icount is not None:
    command += ['-icount', f'shift={args.icount},sleep=off']
for nsid in [1, 2, 3, 4, 6, 7, 5]:
    name = 'nand.img' if nsid == 1 else 'nvram' if nsid == 5 else f'nvme.{nsid}'
    block = 512 if nsid == 1 else 4096
    kind = 8 if nsid == 7 else nsid
    device = 'apple-nvram' if nsid == 5 else 'nvme-ns'
    identity = ',id=nvram' if nsid == 5 else ''
    command += ['-drive', f'file={option_path(work / name)},format=raw,if=none,id=drive.{nsid}',
                '-device', f'{device},drive=drive.{nsid},bus=nvme-bus.0,nsid={nsid},nstype={kind},logical_block_size={block},physical_block_size={block}{identity}']
print(f'Native iPhone12,1 / 23G90; serial log: {work / "boot.log"}', flush=True)
os.execvpe(str(binary), command, env)
