// Exercise the 32-bit carry used by XNU's thread-call index validation.
.text
.global _start
_start:
    mov w20, #5
    mov w21, #6000
1:
    sub w9, w20, #9
    cmn w9, #9
    b.ls failed
    // 32-bit overflow must set C and clear Z after wrapping to five.
    mov w10, #-4
    adds w11, w10, #9
    b.cc failed
    b.eq failed
    cmp w11, #5
    b.ne failed
    // Carry-in and in-place output exercise overlapping TCG operands.
    mov w10, #-1
    cmp wzr, wzr
    adcs w10, w10, wzr
    b.cc failed
    b.ne failed
    mov x10, #-1
    adds x11, x10, #1
    b.cc failed
    b.ne failed
    cmp xzr, xzr
    adcs x10, x10, xzr
    b.cc failed
    b.ne failed
    // Subtraction consumes the carry as "no borrow".
    cmp wzr, wzr
    sbcs w11, wzr, w20
    b.cs failed
    cmn w11, #5
    b.ne failed
    subs w21, w21, #1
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
passed_text: .asciz "AARCH64 CARRY PASSED\n"
failed_text: .asciz "AARCH64 CARRY FAILED\n"
