// A small EL1 monitor for the freestanding Simulator probe on QEMU virt.
.text
.global _start

.equ launch_record, 0x40090000
.equ stack_el1, 0x400b0000
.equ stack_bottom, 0x43700000
.equ stack_top, 0x43800000
.equ uart_base, 0x09000000

_start:
    mov x0, #stack_el1
    mov sp, x0
    adr x0, vectors
    msr vbar_el1, x0
    mov x0, #stack_top
    msr sp_el0, x0
    mov x0, #launch_record
    ldr x1, [x0]
    msr elr_el1, x1
    msr spsr_el1, xzr
    mov x0, #0
    mov x1, #0
    eret

.balign 2048
vectors:
.rept 8
    b unexpected
    .balign 128
.endr
    b syscall
    .balign 128
.rept 7
    b unexpected
    .balign 128
.endr

syscall:
    stp x9, x10, [sp, #-16]!
    stp x11, x12, [sp, #-16]!
    stp x13, x14, [sp, #-16]!
    stp x15, x30, [sp, #-16]!
    mrs x9, esr_el1
    lsr x10, x9, #26
    cmp x10, #0x15
    b.ne unexpected
    and x9, x9, #0xffff
    cmp x9, #0x80
    b.ne unexpected
    cmp x16, #4
    b.eq write_stdout
    cmp x16, #1
    b.eq report_exit
    mov x0, #78 // ENOSYS
    b return_error

write_stdout:
    cmp x0, #1
    b.eq check_buffer
    cmp x0, #2
    b.ne bad_fd
check_buffer:
    cbz x2, written
    cmp x2, #4096
    b.hi bad_buffer
    adds x9, x1, x2
    b.cs bad_buffer
    mov x10, #launch_record
    ldp x11, x12, [x10, #8]
    cmp x1, x11
    b.lo check_stack
    cmp x9, x12
    b.ls print_buffer
check_stack:
    mov x11, #stack_bottom
    mov x12, #stack_top
    cmp x1, x11
    b.lo bad_buffer
    cmp x9, x12
    b.hi bad_buffer
print_buffer:
    mov x13, x1
1:
    ldrb w12, [x13], #1
    bl uart_putc
    cmp x13, x9
    b.lo 1b
written:
    mov x0, x2
    mrs x9, spsr_el1
    bic x9, x9, #(1 << 29)
    b return_to_user

bad_fd:
    mov x0, #9 // EBADF
    b return_error
bad_buffer:
    mov x0, #14 // EFAULT
return_error:
    mrs x9, spsr_el1
    orr x9, x9, #(1 << 29)
return_to_user:
    msr spsr_el1, x9
    ldp x15, x30, [sp], #16
    ldp x13, x14, [sp], #16
    ldp x11, x12, [sp], #16
    ldp x9, x10, [sp], #16
    eret

unexpected:
    mov x0, #127
report_exit:
    and w15, w0, #255
    adr x13, exit_message
1:
    ldrb w12, [x13], #1
    cbz w12, 2f
    bl uart_putc
    b 1b
2:
    mov w9, #100
3:
    udiv w12, w15, w9
    msub w15, w12, w9, w15
    add w12, w12, #'0'
    bl uart_putc
    mov w10, #10
    udiv w9, w9, w10
    cbnz w9, 3b
    mov w12, #10
    bl uart_putc
4:
    wfi
    b 4b

uart_putc:
    mov x14, #uart_base
1:
    ldr w11, [x14, #0x18]
    tbnz w11, #5, 1b
    str w12, [x14]
    ret

exit_message:
    .asciz "\nSIMULATOR_EXIT "
