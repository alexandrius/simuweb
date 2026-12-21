#!/usr/bin/env python3
"""Build a hot shared routine interleaved with a stream of cold code."""
from pathlib import Path
from tempfile import TemporaryDirectory
import argparse
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--blocks', type=int, default=512,
                    help='cold blocks executed per pass (default: 512)')
parser.add_argument('--passes', type=int, default=4,
                    help='outer passes over the cold stream (default: 4)')
parser.add_argument('--hot-blocks', type=int, default=32,
                    help='blocks in the shared hot routine (default: 32)')
parser.add_argument('--output', type=Path,
                    default=Path(__file__).resolve().parents[1] / 'test/generated/hot-cache.bin')
args = parser.parse_args()
for name in ('blocks', 'passes', 'hot_blocks'):
    value = getattr(args, name)
    if value < 1 or value > 100000:
        parser.error(f'--{name.replace("_", "-")} must be between 1 and 100000')

root = Path(__file__).resolve().parents[1]
llvm = root / 'port/emsdk64/upstream/bin'
blocks, passes, hot_blocks = args.blocks, args.passes, args.hot_blocks
text = ['.text', '.global _start', '_start:', 'mov x28, #0x41000000',
        'str xzr, [x28]', 'mrs x23, cntvct_el0', f'mov w19, #{passes}', 'next_pass:']
for i in range(blocks):
    text += ['bl hot', f'bl cold_{i}']
text += ['subs w19, w19, #1', 'b.ne next_pass', 'mrs x26, cntvct_el0',
         'sub x26, x26, x23', 'ldr x0, [x28]',
         f'movz x1, #{(blocks * passes * hot_blocks) & 0xffff}',
         f'movk x1, #{((blocks * passes * hot_blocks) >> 16) & 0xffff}, lsl #16',
         f'movk x1, #{((blocks * passes * hot_blocks) >> 32) & 0xffff}, lsl #32',
         f'movk x1, #{((blocks * passes * hot_blocks) >> 48) & 0xffff}, lsl #48',
         'cmp x0, x1', 'b.ne failed',
         'adr x0, ticks_message', 'bl print_string', 'mov x0, x26', 'bl print_hex',
         'adr x0, newline', 'bl print_string', 'adr x0, passed_message',
         'bl print_string', 'b halt', 'failed:', 'adr x0, failed_message',
         'bl print_string', 'halt:', 'wfi', 'b halt', 'hot:']
for i in range(hot_blocks):
    text += [f'hot_{i}:', 'ldr x5, [x28]', 'add x5, x5, #1', 'str x5, [x28]',
             f'b hot_{i + 1}' if i + 1 < hot_blocks else 'ret']
for i in range(blocks):
    text += [f'cold_{i}:', 'mov w7, #64', f'cold_loop_{i}:',
             'add x6, x6, #1', 'eor x6, x6, x7',
             'subs w7, w7, #1', f'b.ne cold_loop_{i}', 'ret']
text += ['print_string:', 'mov x1, #0x09000000', 'print_next:',
         'ldrb w2, [x0], #1', 'cbz w2, print_return', 'str w2, [x1]', 'b print_next',
         'print_return:', 'ret', 'print_hex:', 'mov x1, #0x09000000',
         'mov w2, #60', 'adr x3, hex_digits', 'hex_next:', 'lsr x4, x0, x2',
         'and x4, x4, #15', 'ldrb w4, [x3, x4]', 'str w4, [x1]',
         'subs w2, w2, #4', 'b.ge hex_next', 'ret',
         'hex_digits: .ascii "0123456789abcdef"',
         'ticks_message: .asciz "LRU_HOT_TICKS="', 'newline: .asciz "\\n"',
         'passed_message: .asciz "LRU_HOT_PASSED\\n"',
         'failed_message: .asciz "LRU_HOT_FAILED\\n"']
with TemporaryDirectory() as temporary:
    directory = Path(temporary)
    source = directory / 'hot-cache.S'
    source.write_text('\n'.join(text) + '\n')
    subprocess.run(['clang', '--target=aarch64-none-elf', '-c', str(source), '-o', str(directory / 'test.o')], check=True)
    subprocess.run([str(llvm / 'lld'), '-flavor', 'gnu', '-Ttext=0x40080000', '-e', '_start', str(directory / 'test.o'), '-o', str(directory / 'test.elf')], check=True)
    output = args.output
    output.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(llvm / 'llvm-objcopy'), '-O', 'binary', str(directory / 'test.elf'), str(output)], check=True)
