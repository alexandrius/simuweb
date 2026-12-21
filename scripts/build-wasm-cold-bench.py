#!/usr/bin/env python3
"""Build a helper-heavy cold-code AArch64 benchmark for the browser translator."""
import argparse
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

root=Path(__file__).resolve().parents[1]
llvm=root/'port/emsdk/upstream/bin'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--passes',type=int,default=1)
parser.add_argument('--blocks',type=int,default=600)
parser.add_argument('--iterations',type=int,default=1000)
parser.add_argument('--output',default='cold-helper.bin')
args=parser.parse_args()
if not 1<=args.passes<=65535:
    parser.error('--passes must be between 1 and 65535')
if not 1<=args.blocks<=20000:
    parser.error('--blocks must be between 1 and 20000')
if not 1<=args.iterations<=65535:
    parser.error('--iterations must be between 1 and 65535')
text=['.text','.global _start','_start:','mrs x19, cntvct_el0','mov x10, #0x41000000',
      f'mov w22, #{args.passes}','bench_start:']
for index in range(args.blocks):
    text += [f'mov w21, #{args.iterations}',f'loop_{index}:','mrs x3, cntvct_el0',
             'eor x4, x3, x21','str x4, [x10]','ldr x5, [x10]',
             'adds x6, x5, x4','cset x7, cs','subs w21, w21, #1',f'b.ne loop_{index}']
text += ['subs w22, w22, #1','b.ne bench_start',
         'mrs x20, cntvct_el0','sub x20, x20, x19','adr x0, prefix','mov x1, #0x09000000',
         'print:','ldrb w2, [x0], #1','cbz w2, hex_start','str w2, [x1]','b print',
         'hex_start:','mov x7, #60','hex_loop:','lsrv x8, x20, x7','and x8, x8, #15',
         'add x9, x8, #48','add x8, x8, #87','cmp x9, #57','csel x8, x9, x8, ls',
         'str w8, [x1]','subs x7, x7, #4','b.ge hex_loop','mov w2, #10','str w2, [x1]',
         'done:','wfi','b done','prefix: .asciz "COLD_HELPER_TICKS="']
with TemporaryDirectory() as directory:
    directory=Path(directory)
    source=directory/'bench.S'
    source.write_text('\n'.join(text)+'\n')
    subprocess.run([os.environ.get('AARCH64_CC','clang'),'--target=aarch64-none-elf','-c',str(source),'-o',str(directory/'bench.o')],check=True)
    subprocess.run([str(llvm/'lld'),'-flavor','gnu','-Ttext=0x40080000','-e','_start',str(directory/'bench.o'),'-o',str(directory/'bench.elf')],check=True)
    subprocess.run([str(llvm/'llvm-objcopy'),'-O','binary',str(directory/'bench.elf'),str(root/'public/ios-qemu'/args.output)],check=True)
