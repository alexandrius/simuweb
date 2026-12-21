.text
.global _start
_start:
    mov x24, #0x41000000
    stp xzr, xzr, [x24]
    stp xzr, xzr, [x24, #16]
    mov x20, #1
start_cpu:
    mov x0, #3
    movk x0, #0xc400, lsl #16
    mov x1, x20
    adr x2, secondary
    mov x3, x20
    hvc #0
    cbnz x0, failed
    add x20, x20, #1
    cmp x20, #6
    b.ne start_cpu
    mov x20, #0
    bl compute
wait_all:
    mov x21, #0
check_cpu:
    add x2, x24, x21, lsl #2
    ldar w0, [x2]
    cbz w0, wait_all
    add x21, x21, #1
    cmp x21, #6
    b.ne check_cpu
    // Independent work on all CPUs must produce the same checksum.
    ldr x0, [x24, #64]
    mov x21, #1
check_result:
    add x2, x24, #64
    ldr x1, [x2, x21, lsl #3]
    cmp x0, x1
    b.ne failed
    add x21, x21, #1
    cmp x21, #6
    b.ne check_result
    adr x0, passed_message
    b print
secondary:
    mov x20, x0
    mov x24, #0x41000000
    bl compute
halt:
    wfi
    b halt
compute:
    mov x5, #0x1234
    mov x6, #0x5678
    mov x7, #0x9abc
    mov w21, #0x8480
    movk w21, #0x1e, lsl #16 // 2,000,000 iterations per CPU
loop:
    add x5, x5, x6
    eor x6, x6, x7, ror #17
    mul x7, x5, x6
    ror x5, x5, #23
    eor x5, x5, x7
    add x6, x6, #37
    subs w21, w21, #1
    b.ne loop
    add x2, x24, #64
    str x5, [x2, x20, lsl #3]
    add x2, x24, x20, lsl #2
    mov w0, #1
    stlr w0, [x2]
    ret
failed:
    adr x0, failed_message
print:
    mov x1, #0x09000000
print_loop:
    ldrb w2, [x0], #1
    cbz w2, halt
    str w2, [x1]
    b print_loop
passed_message: .asciz "PARALLEL SIX CPU PASSED\n"
failed_message: .asciz "PARALLEL SIX CPU FAILED\n"
