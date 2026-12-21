#!/usr/bin/env python3
"""Make the local libffi JS marshaller handle the full wasm32 address space."""
from pathlib import Path

path = Path(__file__).resolve().parents[1] / 'port/wasm-src/libffi/src/wasm32/ffi.c'
text = path.read_text()
for shift in (1, 2, 3):
    before = f'(addr >> {shift})'
    after = f'(addr >>> {shift})'
    if before not in text and after not in text:
        raise RuntimeError('Unexpected libffi pointer macros')
    text = text.replace(before, after)
before = '#define DEREF_U64(addr, offset) HEAPU64[(addr >>> 3) + offset]'
after = ('#define DEREF_U64(addr, offset) '
         '(HEAPU64.buffer === wasmMemory.buffer ? HEAPU64 : '
         '(HEAPU64 = new BigUint64Array(wasmMemory.buffer)))[(addr >>> 3) + offset]')
if before not in text and after not in text:
    raise RuntimeError('Unexpected libffi uint64 heap macro')
text = text.replace(before, after)
if path.read_text() != text:
    path.write_text(text)
