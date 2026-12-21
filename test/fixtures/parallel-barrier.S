.arch armv8.1-a
.text
.global _start
_start:
    mov x24, #0x41000000
    str wzr, [x24]
    str wzr, [x24, #64]
    str wzr, [x24, #128]
    str wzr, [x24, #192]
    str wzr, [x24, #256]
    mov x20, #1
start_cpu:
    mov x0, #3
    movk x0, #0xc400, lsl #16
    mov x1, x20
    adr x2, participant
    mov x3, x20
    hvc #0
    cbnz x0, failed
    add x20, x20, #1
    cmp x20, #3
    b.ne start_cpu
    mov w19, #1
    mov w22, #0
    add x25, x24, #192
    add x26, x24, #256
round:
    str wzr, [x24, #64]
    str wzr, [x24, #128]
    // Coordination uses real LSE RMW helpers, independently of the DMB under test.
    mov w0, w19
    swpal w0, w1, [x24]
wait_first:
    ldaddal wzr, w0, [x25]
    cmp w0, w19
    b.ne wait_first
wait_second:
    ldaddal wzr, w0, [x26]
    cmp w0, w19
    b.ne wait_second
    ldr w0, [x24, #320]
    ldr w1, [x24, #384]
    orr w0, w0, w1
    cmp w0, #0
    cinc w22, w22, eq
    add w19, w19, #1
    mov w0, #20001
    cmp w19, w0
    b.ne round
    adr x0, count_message
    bl print_string
    mov x0, x22
    bl print_hex
    adr x0, newline
    bl print_string
    cbnz w22, failed
    adr x0, passed_message
    b print
participant:
    mov x20, x0
    mov x24, #0x41000000
    add x25, x24, #64
    add x26, x24, #128
    add x27, x24, #192
    add x28, x24, #320
    cmp x20, #1
    b.eq pointers_ready
    mov x0, x25
    mov x25, x26
    mov x26, x0
    add x27, x27, #64
    add x28, x28, #64
pointers_ready:
    mov w19, #1
await_round:
    ldaddal wzr, w0, [x24]
    cmp w0, w19
    b.ne await_round
    mov w0, #1
    str w0, [x25]
    dmb ish
    ldr w1, [x26]
    str w1, [x28]
    mov w0, w19
    swpal w0, w1, [x27]
    add w19, w19, #1
    mov w0, #20001
    cmp w19, w0
    b.ne await_round
halt:
    wfi
    b halt
failed:
    adr x0, failed_message
print:
    bl print_string
    b halt
print_string:
    mov x1, #0x09000000
next_character:
    ldrb w2, [x0], #1
    cbz w2, string_done
    str w2, [x1]
    b next_character
string_done:
    ret
print_hex:
    mov x1, #0x09000000
    mov w2, #60
    adr x3, hex_digits
next_digit:
    lsr x4, x0, x2
    and x4, x4, #15
    ldrb w4, [x3, x4]
    str w4, [x1]
    subs w2, w2, #4
    b.ge next_digit
    ret
hex_digits: .ascii "0123456789abcdef"
count_message: .asciz "BARRIER_FORBIDDEN=0x"
newline: .asciz "\n"
passed_message: .asciz "PARALLEL BARRIER PASSED\n"
failed_message: .asciz "PARALLEL BARRIER FAILED\n"
