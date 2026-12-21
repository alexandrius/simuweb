.text
.global _start
_start:
    mov x24, #0x41000000
    stp xzr, xzr, [x24]
    stp xzr, xzr, [x24, #16]
    stp xzr, xzr, [x24, #32]
    stp xzr, xzr, [x24, #48]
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
    bl sample_clock
wait_all:
    mov x21, #0
check_cpu:
    add x2, x24, #32
    add x2, x2, x21, lsl #2
    ldar w0, [x2]
    cbz w0, wait_all
    add x21, x21, #1
    cmp x21, #6
    b.ne check_cpu
    adr x0, count_message
    bl print_string
    ldr x0, [x24, #16]
    bl print_hex
    adr x0, delta_message
    bl print_string
    ldr x0, [x24, #24]
    bl print_hex
    adr x0, newline
    bl print_string
    ldr x0, [x24, #16]
    cbnz x0, failed
    adr x0, passed_message
    b print
secondary:
    mov x20, x0
    mov x24, #0x41000000
    bl sample_clock
halt:
    wfi
    b halt
sample_clock:
    mov w21, #0x86a0
    movk w21, #1, lsl #16 // 100,000 ordered samples per CPU
next_sample:
    // Serialize the sample and its publication across all six vCPUs.
lock:
    ldaxr w0, [x24]
    cbnz w0, lock
    mov w0, #1
    stxr w1, w0, [x24]
    cbnz w1, lock
    isb
    mrs x0, cntvct_el0
    ldr x1, [x24, #8]
    cmp x0, x1
    b.hs clock_ok
    ldr x2, [x24, #16]
    add x2, x2, #1
    str x2, [x24, #16]
    sub x2, x1, x0
    ldr x3, [x24, #24]
    cmp x2, x3
    csel x2, x2, x3, hi
    str x2, [x24, #24]
clock_ok:
    str x0, [x24, #8]
    stlr wzr, [x24]
    subs w21, w21, #1
    b.ne next_sample
    add x2, x24, #32
    add x2, x2, x20, lsl #2
    mov w0, #1
    stlr w0, [x2]
    ret
failed:
    adr x0, failed_message
print:
    bl print_string
    b halt
print_string:
    mov x1, #0x09000000
print_loop:
    ldrb w2, [x0], #1
    cbz w2, print_return
    str w2, [x1]
    b print_loop
print_return:
    ret
print_hex:
    mov x1, #0x09000000
    mov w2, #60
    adr x3, hex_digits
hex_loop:
    lsr x4, x0, x2
    and x4, x4, #15
    ldrb w4, [x3, x4]
    str w4, [x1]
    subs w2, w2, #4
    b.ge hex_loop
    ret
hex_digits: .ascii "0123456789abcdef"
count_message: .asciz "CLOCK REGRESSIONS 0x"
delta_message: .asciz " MAX TICKS 0x"
newline: .asciz "\n"
passed_message: .asciz "PARALLEL CLOCK PASSED\n"
failed_message: .asciz "PARALLEL CLOCK FAILED\n"
