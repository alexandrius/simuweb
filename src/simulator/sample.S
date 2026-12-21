.text
.globl _start
.p2align 2

_start:
    mov x0, #1
    adr x1, hello
    mov x2, #hello_len
    mov x16, #4
    svc #0x80
    b.cs failed
    cmp x0, x2
    b.ne failed

    // Validate an unsupported syscall with Darwin's carry flag and errno.
    mov x16, #0x7fff
    svc #0x80
    b.cc failed
    cmp x0, #78
    b.ne failed

    // Also exercise errno and the stack as a source for write buffers.
    mov x0, #7
    mov x16, #4
    svc #0x80
    b.cc failed
    cmp x0, #9
    b.ne failed

    sub sp, sp, #16
    mov w3, #79
    strb w3, [sp]
    mov w3, #75
    strb w3, [sp, #1]
    mov w3, #10
    strb w3, [sp, #2]
    mov x0, #2
    mov x1, sp
    mov x2, #3
    mov x16, #4
    svc #0x80
    b.cs failed
    cmp x0, #3
    b.ne failed
    add sp, sp, #16

    mov x0, #0
    b exit
failed:
    mov x0, #1
exit:
    mov x16, #1
    svc #0x80
    brk #0

hello:
    .ascii "Hello from an ARM64 iOS Simulator executable.\n"
hello_len = . - hello
