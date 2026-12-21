// Compositor operations over iOS-style 16 KB pages, including a 128-bit
// transfer crossing a page boundary and an alias above 32 GiB.
.arch armv8-a
.text
.global _start
_start:
 // Reject unsupported fixture CPUs before enabling the MMU.
 mrs x8, id_aa64mmfr0_el1
 ubfx x8, x8, #20, #4
 cbz x8, failed
 mov x8, #(3 << 20)
 msr cpacr_el1, x8
 isb
 msr fpcr, xzr
 ldr x7, =0x40090000
 mov x8, #6144
zero:
 str xzr, [x7], #8
 subs x8, x8, #1
 b.ne zero
 ldr x7, =0x40090000
 ldr x8, =0x40094003
 str x8, [x7]
 ldr x7, =0x40094000
 ldr x8, =0x08000701
 str x8, [x7, #32]
 ldr x8, =0x40000701
 str x8, [x7, #256]
 ldr x8, =0x40098003
 str x8, [x7, #8440]
 ldr x7, =0x40098000
#if HIGH_MEMORY
 ldr x8, =0x13fff8703
#else
 ldr x8, =0x400a0703
#endif
 str x8, [x7, #16368]
 add x8, x8, #0x4000
 str x8, [x7, #16376]
 ldr x7, =0x40090000
 dsb sy
 msr ttbr0_el1, x7
 ldr x8, =0x10080b519
 msr tcr_el1, x8
 mov x8, #0xff
 msr mair_el1, x8
 tlbi vmalle1
 dsb sy
 isb
 mrs x8, sctlr_el1
 bic x8, x8, #2
 orr x8, x8, #1
 msr sctlr_el1, x8
 isb
 ldr x20, =0x83fff8000
 mov x21, #2000
 adr x25, table
 mov x23, #7
 mov x27, #2000
compare_warmup:
 movi v16.4s, #0
 cmeq v16.4s, v16.4s, #0
 subs x27, x27, #1
 b.ne compare_warmup
 umov x2, v16.d[0]
 umov x3, v16.d[1]
 cmn x2, #1
 b.ne failed
 cmn x3, #1
 b.ne failed
loop:
 mov x23, #1
 ldr q0, [x25]
 ldr q1, [x25, #16]
 ldr q2, [x25, #32]
 fmla v2.2d, v0.2d, v1.2d
 fneg v3.2d, v2.2d
 mov x24, #8
check_position:
 add x0, x20, x24
 stur q2, [x0]
 stur q3, [x0, #16]
 ldur q4, [x0]
 ldur q5, [x0, #16]
 ldp x2, x3, [x0]
 ldp x4, x5, [x25, #48]
 cmp x2, x4
 b.ne failed
 cmp x3, x5
 b.ne failed
 ldr q6, [x25, #64]
 fcmeq v7.2d, v5.2d, v6.2d
 umov x2, v7.d[0]
 cmn x2, #1
 b.ne failed
 umov x2, v7.d[1]
 cmn x2, #1
 b.ne failed
 mov x23, #6
 // The scalar gvec fallback must update every 32-bit comparison lane.
 movi v16.4s, #0
 cmeq v16.4s, v16.4s, #0
 umov x2, v16.d[0]
 umov x3, v16.d[1]
 cmn x2, #1
 b.ne failed
 cmn x3, #1
 b.ne failed
 movi v16.4s, #0
 cmeq v16.2s, v16.2s, #0
 umov x2, v16.d[0]
 umov x3, v16.d[1]
 cmn x2, #1
 b.ne failed
 cbnz x3, failed
 mov x23, #2
 movi v8.2d, #0xff
 bit v4.16b, v5.16b, v8.16b
 str q4, [x0, #32]
 ldr x2, [x0, #32]
 ldr x4, [x25, #48]
 ldr x5, [x25, #64]
 and x5, x5, #0xff
 bic x4, x4, #0xff
 orr x4, x4, x5
 cmp x2, x4
 b.ne failed
 mov x23, #4
 // Exact rectangle packing sequence used by QuartzCore's prepare_layer.
 ldr q16, [x25, #112]
 ldr q17, [x25, #128]
 ldr x8, =0xc1bfffffff000000
 dup v18.2d, x8
 fmaxnm v18.2d, v16.2d, v18.2d
 ldr x8, =0x41c0000000000000
 dup v19.2d, x8
 fadd v20.2d, v16.2d, v17.2d
 fminnm v19.2d, v20.2d, v19.2d
 fcvtms v18.2d, v18.2d
 fcvtps v19.2d, v19.2d
 sub v19.2d, v19.2d, v18.2d
 uzp1 v18.4s, v18.4s, v19.4s
 stur q18, [x0, #64]
 ldp x2, x3, [x0, #64]
 ldp x4, x5, [x25, #144]
 cmp x2, x4
 b.ne failed
 cmp x3, x5
 b.ne failed
 mov x23, #5
 // Fold a scaled parent SimpleTransform exactly as the compositor does.
 mov w9, #8
 dup v16.2s, w9
 ldr d18, [x25, #176]
 and v18.8b, v16.8b, v18.8b
 cmeq v18.2s, v18.2s, #0
 ldr q19, [x25, #160]
 fmov d17, #2.0
 fmul v17.2d, v19.2d, v17.d[0]
 dup v20.2s, v18.s[1]
 sshll v20.2d, v20.2s, #0
 bit v17.16b, v19.16b, v20.16b
 mov d19, v17.d[1]
 fneg d19, d19
 dup v18.2s, v18.s[0]
 dup v20.2d, v17.d[0]
 mov v20.d[0], v19.d[0]
 sshll v18.2d, v18.2s, #0
 bif v17.16b, v20.16b, v18.16b
 ldr d18, [x25, #184]
 and v16.8b, v16.8b, v18.8b
 cmeq v16.2s, v16.2s, #0
 sshll v16.2d, v16.2s, #0
 fneg v18.2d, v17.2d
 bsl v16.16b, v17.16b, v18.16b
 stur q16, [x0, #80]
 ldp x2, x3, [x0, #80]
 ldp x4, x5, [x25, #112]
 cmp x2, x4
 b.ne failed
 cmp x3, x5
 b.ne failed
 mov x23, #3
 ldr d0, [x25, #80]
 sshll v1.2d, v0.2s, #0
 scvtf v1.2d, v1.2d
 stur q1, [x0, #48]
 ldp x2, x3, [x0, #48]
 ldp x4, x5, [x25, #96]
 cmp x2, x4
 b.ne failed
 cmp x3, x5
 b.ne failed
 cmp x24, #8
 mov x24, #0x3ff8
 b.eq check_position
 subs x21, x21, #1
 b.ne loop
 adr x0, passed
 b print
failed:
 adr x0, failure
print:
 mov x1, #0x09000000
print_loop:
 ldrb w2, [x0], #1
 cbz w2, done
 str w2, [x1]
 b print_loop
done:
 wfi
 b done
passed: .asciz "AARCH64 GRAPHICS16K PASSED\n"
failure: .asciz "AARCH64 GRAPHICS16K FAILED\n"
.balign 16
table:
 .double 414,896,2,2,3,-5,831,1787,-831,-1787
 .word -414,896,0,0
 .double -414,896
 .double 226,1639,376,89
 .word 226,1639,376,89
 .double 113,819.5
 .word 4,8,2,1
