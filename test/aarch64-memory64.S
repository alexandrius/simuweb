// Translator fixture: exercise RAM near the end of a 4 GiB virt guest.
.text
.global _start
_start:
    mov x6, #(3 << 20)
    msr cpacr_el1, x6
    isb
    // Identity-map the fixture and UART, then map virtual 32 GiB to RAM.
    // The TLB addend for this alias cannot fit in a 32-bit integer.
    ldr x7, =0x40090000
    mov x8, #1024
0:
    str xzr, [x7], #8
    subs x8, x8, #1
    b.ne 0b
    ldr x7, =0x40090000
    ldr x8, =0x40091003
    str x8, [x7]
    ldr x8, =0x405
    str x8, [x7, #4096]
    ldr x8, =0x40000701
    str x8, [x7, #4104]
    ldr x8, =0x100000701
    str x8, [x7, #4352]
    dsb sy
    msr ttbr0_el1, x7
    ldr x8, =0x100803510
    msr tcr_el1, x8
    mov x8, #0xff
    msr mair_el1, x8
    tlbi vmalle1
    dsb sy
    isb
    mrs x8, sctlr_el1
    orr x8, x8, #1
    msr sctlr_el1, x8
    isb
    ldr x0, =0x83fffc000
    ldr x1, =0xfedcba9876543210
    mov x6, x1
    str x1, [x0]
    dsb sy
    ldr x2, [x0]
    cmp x1, x2
    b.ne failed
    mov w3, #6000
1:
    add x1, x1, #37
    str x1, [x0, #8]
    ldr x2, [x0, #8]
    cmp x1, x2
    b.ne failed
    // The portable backend lowers these 128-bit transfers to C helpers.
    // Exercise both a struct return and a by-value struct argument in JIT code.
    ldr q0, [x0]
    str q0, [x0, #16]
    ldp x4, x5, [x0, #16]
    cmp x4, x6
    b.ne failed
    cmp x5, x1
    b.ne failed
    subs w3, w3, #1
    b.ne 1b
    adr x0, passed_text
    b print
failed:
    adr x0, failed_text
print:
    mov x1, #0x09000000
2:
    ldrb w2, [x0], #1
    cbz w2, 3f
    str w2, [x1]
    b 2b
3:
    wfi
    b 3b
passed_text: .asciz "AARCH64 MEMORY64 PASSED\n"
failed_text: .asciz "AARCH64 MEMORY64 FAILED\n"
