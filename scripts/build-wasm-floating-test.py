#!/usr/bin/env python3
"""Build bit-exact AArch64 floating-point checks from rational expectations."""
from fractions import Fraction
from pathlib import Path
import math
import random
import struct
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
rng = random.Random(0x23a13)
cases = [(339.28897275, 399987 / 24000000, 0.5),
         (8458925076.0, 1 / 24000000, 0.5),
         (1 + 2**-27, 1 - 2**-27, -1.0),
         (1 - 2**-27, 1 + 2**-27, -1.0)]
cases += [(x, 1.0, 0.5) for x in [0.5, 1.5, 2.5, 3.5, 999.5]]
for _ in range(151):
    cases.append(tuple(math.ldexp(rng.uniform(0.5, 2.0) * rng.choice([-1, 1]),
                                 rng.randrange(-40, 40)) for _ in range(3)))

def bits(value):
    return struct.unpack('<Q', struct.pack('<d', float(value)))[0]

rows = []
for a, b, c in cases:
    x, y, z = map(Fraction, (a, b, c))
    rounded = max(0, (x + Fraction(1, 2)).numerator // (x + Fraction(1, 2)).denominator)
    flags = 0x60000000 if a == b else 0x80000000 if a < b else 0x20000000
    rows.append([bits(a), bits(b), bits(c), bits(x+y), bits(x*y),
                 bits(x/y), bits(x*y+z), rounded, flags])

source = '''.arch armv8-a
.text
.global _start
_start:
 mov x0, #(3 << 20)
 msr cpacr_el1, x0
 isb
 msr fpcr, xzr
 adr x25, table
#if TEST_HIGH_MEMORY
 movz x20, #0xc000
 movk x20, #0x3fff, lsl #16
 movk x20, #1, lsl #32
 mov x26, x20
 mov x27, #TABLE_BYTES
copy:
 ldr x0, [x25], #8
 str x0, [x26], #8
 subs x27, x27, #8
 b.ne copy
 mov x25, x20
#endif
 mov x21, #100
outer:
 mov x20, x25
 mov x22, #0
loop:
 ldp d0, d1, [x20]
 ldr d2, [x20, #16]
'''
for stage, op in enumerate(['fadd', 'fmul', 'fdiv', 'fmadd'], 1):
    source += f' mov x23, #{stage}\n {op} d3, d0, d1' + (', d2' if op == 'fmadd' else '') + '\n'
    source += f' fmov x3, d3\n ldr x4, [x20, #{16+stage*8}]\n cmp x3, x4\n b.ne failed\n'
source += ''' mov x23, #5
 fcvtau x3, d0
 ldr x4, [x20, #56]
 cmp x3, x4
 b.ne failed
 mov x23, #6
 fcmp d0, d1
 mrs x3, nzcv
 ldr x4, [x20, #64]
 cmp x3, x4
 b.ne failed
 add x20, x20, #72
 add x22, x22, #1
 cmp x22, #CASE_COUNT
 b.ne loop
 subs x21, x21, #1
 b.ne outer
 mov x28, #0
 adr x0, passed
 b print
failed:
 mov x28, #1
 adr x0, fail
print:
 mov x1, #0x09000000
1:
 ldrb w2, [x0], #1
 cbz w2, 2f
 str w2, [x1]
 b 1b
2:
 cbz x28, 4f
 // Failure diagnostics preserve actual/expected values and case/stage.
 mov x10, x23
 mov x11, x22
 mov x12, x3
 mov x13, x4
 mov x14, #4
hex:
 mov x5, #60
3:
 lsr x6, x10, x5
 and x6, x6, #15
 add x6, x6, #48
 cmp x6, #57
 add x7, x6, #39
 csel x6, x6, x7, ls
 str w6, [x1]
 subs x5, x5, #4
 b.pl 3b
 mov w6, #32
 str w6, [x1]
 mov x10, x11
 mov x11, x12
 mov x12, x13
 subs x14, x14, #1
 b.ne hex
 mov w6, #10
 str w6, [x1]
 mov x28, #0
 adr x0, failed_end
 b print
4:
 wfi
 b 4b
passed: .asciz "AARCH64 FLOATING PASSED\\n"
fail: .asciz "BIT_EXACT_FLOAT_MISMATCH\\n"
failed_end: .asciz "AARCH64 FLOATING FAILED\\n"
.balign 16384
table:
'''
source += '\n'.join(' .quad ' + ','.join(hex(x) for x in row) for row in rows) + '\n'
with tempfile.TemporaryDirectory() as folder:
    temp = Path(folder)
    asm = temp / 'floating.S'
    asm.write_text(source)
    llvm = root / 'port/emsdk/upstream/bin'
    for high in [False, True]:
        subprocess.run(['clang', '--target=aarch64-none-elf',
                        f'-DTEST_HIGH_MEMORY={int(high)}', f'-DCASE_COUNT={len(rows)}',
                        f'-DTABLE_BYTES={len(rows)*72}', '-c', str(asm), '-o', str(temp/'floating.o')], check=True)
        subprocess.run([str(llvm/'lld'), '-flavor', 'gnu', '-Ttext=0x40080000',
                        '-e', '_start', str(temp/'floating.o'), '-o', str(temp/'floating.elf')], check=True)
        name = 'floating-high.bin' if high else 'floating.bin'
        subprocess.run([str(llvm/'llvm-objcopy'), '-O', 'binary', str(temp/'floating.elf'),
                        str(root/'public/ios-qemu'/name)], check=True)
print(f'Built {len(rows)} floating-point cases with exact rational expectations')
