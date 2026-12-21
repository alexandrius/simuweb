.arch armv8.1-a
.text
.global _start
_start:
    mov x6, #0x41000000
    mov x0, #0x1122
    mov x1, #0x3344
    stp x0, x1, [x6]
    mov w16, #256
again:
    mov x2, x0
    mov x3, x1
    mov x4, #0x55
    mov x5, #15 // catches a spill word being misread as the MMU index
    caspal x2, x3, x4, x5, [x6]
    cmp x2, x0
    b.ne failed
    cmp x3, x1
    b.ne failed
    ldp x7, x8, [x6]
    cmp x7, x4
    b.ne failed
    cmp x8, x5
    b.ne failed
    // A failed compare must return memory and leave it unchanged.
    mov x2, #0
    mov x3, #0
    caspal x2, x3, x0, x1, [x6]
    cmp x2, x4
    b.ne failed
    cmp x3, x5
    b.ne failed
    ldp x7, x8, [x6]
    cmp x7, x4
    b.ne failed
    cmp x8, x5
    b.ne failed
    stp x0, x1, [x6]
    subs w16, w16, #1
    b.ne again
    adr x0, passed_message
    b print
failed:
    adr x0, failed_message
print:
    mov x1, #0x09000000
next:
    ldrb w2, [x0], #1
    cbz w2, halt
    str w2, [x1]
    b next
halt:
    wfi
    b halt
passed_message: .asciz "PARALLEL CASP PASSED\n"
failed_message: .asciz "PARALLEL CASP FAILED\n"
