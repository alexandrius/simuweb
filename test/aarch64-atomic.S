// Pair exclusives, LSE CASP, failed CASP, LDADD, SIMD and FP helpers.
.arch armv8.3-a
.text
.global _start
_start:
    mov x0, #(3 << 20)
    msr cpacr_el1, x0
    isb
    mov x21, #6000
loop:
#if TEST_HIGH_MEMORY
    // Last 16 KiB of a 4 GiB virt RAM bank. Host storage exceeds 4 GiB.
    movz x20, #0xc000
    movk x20, #0x3fff, lsl #16
    movk x20, #1, lsl #32
#else
    adr x20, data
#endif
    mov x4, #0x1234
    mov x5, #0x5678
    stp x4, x5, [x20]
    mov x23, #1
    ldaxp x0, x1, [x20]
    cmp x0, x4
    b.ne failed
    cmp x1, x5
    b.ne failed
    mov x6, #0xabcd
    mov x7, #0xef01
    stlxp w3, x6, x7, [x20]
    cbnz w3, failed
    mov x23, #2
    mov x0, x6
    mov x1, x7
    caspal x0, x1, x4, x5, [x20]
    cmp x0, x6
    b.ne failed
    cmp x1, x7
    b.ne failed
    ldp x8, x9, [x20]
    cmp x8, x4
    b.ne failed
    cmp x9, x5
    b.ne failed
    mov x23, #3
    mov x0, #0
    mov x1, #0
    caspal x0, x1, x6, x7, [x20]
    cmp x0, x4
    b.ne failed
    cmp x1, x5
    b.ne failed
    ldp x8, x9, [x20]
    cmp x8, x4
    b.ne failed
    cmp x9, x5
    b.ne failed
    mov x23, #4
    mov x0, #7
    ldaddal x0, x1, [x20]
    cmp x1, x4
    b.ne failed
    ldr x8, [x20]
    add x9, x4, #7
    cmp x8, x9
    b.ne failed
    mov x23, #5
    movi v0.16b, #0xff
    cnt v1.16b, v0.16b
    umov x0, v1.d[0]
    mov x1, #0x0808080808080808
    cmp x0, x1
    b.ne failed
    umov x0, v1.d[1]
    cmp x0, x1
    b.ne failed
    mov x23, #6
    fmov d0, #1.5
    fmov d1, #2.25
    fadd d2, d0, d1
    fmov d3, #3.75
    fcmp d2, d3
    b.ne failed
    mov x23, #7
    fmov d0, #4.0
    fsqrt d1, d0
    fmov d2, #2.0
    fcmp d1, d2
    b.ne failed
    mov x23, #8
    movi v0.16b, #0xff
    str q0, [x20]
    ldr q1, [x20]
    umov x0, v1.d[0]
    cmn x0, #1
    b.ne failed
    umov x0, v1.d[1]
    cmn x0, #1
    b.ne failed
    subs x21, x21, #1
    b.ne loop
    adr x0, passed
    b print
failed:
    adr x0, fail
print:
    mov x1, #0x09000000
1:
    ldrb w2, [x0], #1
    cbz w2, 2f
    str w2, [x1]
    b 1b
2:
    wfi
    b 2b
passed: .asciz "AARCH64 ATOMIC SIMD PASSED\n"
fail: .asciz "AARCH64 ATOMIC SIMD FAILED\n"
// Keep writable test data off the code page so the loop can reach the JIT.
.balign 16384
data: .quad 0,0
