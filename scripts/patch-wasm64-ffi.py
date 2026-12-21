#!/usr/bin/env python3
"""Keep libffi 3.5.2's JavaScript indexing and stack alignment above 4 GiB."""
from pathlib import Path

path = Path(__file__).resolve().parents[1] / 'port/wasm64-src/libffi/src/wasm/ffi.c'
text = path.read_text()
for shift in (1, 2, 3):
    before = f'(addr >> {shift})'
    after = f'Math.floor((addr) / {1 << shift})'
    text = text.replace(f'Math.floor(addr / {1 << shift})', after)
    if before not in text and after not in text:
        raise RuntimeError('Unexpected memory64 libffi heap indexing')
    text = text.replace(before, after)
before = '#define ALIGN_ADDRESS(addr, align) (addr &= (~((align) - 1)))'
after = '#define ALIGN_ADDRESS(addr, align) ((addr) -= (addr) % (align))'
text = text.replace('#define ALIGN_ADDRESS(addr, align) (addr -= addr % align)', after)
if before not in text and after not in text:
    raise RuntimeError('Unexpected memory64 libffi stack alignment')
text = text.replace(before, after)
if path.read_text() != text:
    path.write_text(text)
