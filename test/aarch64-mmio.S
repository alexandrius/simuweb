.text
.global _start
_start:
    mov x19, #0x09000000
    mov x8, #0x41000000
    str x19, [x8]
    mov w20, #6000
poll:
    bl uart_ready
    cmp w0, #1
    b.ne failed
    subs w20, w20, #1
    b.ne poll
    adr x0, passed
    b print
failed:
    adr x0, failure
print:
    ldrb w1, [x0], #1
    cbz w1, done
    str w1, [x19]
    b print
done:
    wfi
    b done
// Match the kernel's global-pointer load followed by a status MMIO read.
uart_ready:
    mov x8, #0x41000000
    ldr x8, [x8]
    ldr w8, [x8, #0x18]
    mov w9, #1
    bic w0, w9, w8, lsr #5
    ret
passed: .asciz "AARCH64 MMIO PASSED\n"
failure: .asciz "AARCH64 MMIO FAILED\n"
