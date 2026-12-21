.intel_syntax noprefix
.section .text
.global _start
.code16
_start:
    cli
    xor ax, ax
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov sp, 0x7c00
    sti
    mov si, OFFSET disk_packet
    mov ah, 0x42
    int 0x13
    jc boot_error
    jmp stage_two

boot_error:
    cli
    hlt
    jmp boot_error

.balign 4
disk_packet:
    .byte 0x10, 0
    .word 7, 0x7e00, 0
    .quad 1

.org 510
.word 0xaa55

stage_two:
    cli
    cld
    xor eax, eax
    mov di, 0x1000
    mov cx, 3072
    rep stosd
    mov dword ptr [0x1000], 0x2003
    mov dword ptr [0x2000], 0x3003
    mov di, 0x3000
    mov eax, 0x83
    mov cx, 16
1:
    mov dword ptr [di], eax
    add eax, 0x200000
    add di, 8
    loop 1b
    /* Two virtual regions refer to the same 2 MiB of physical RAM. */
    mov dword ptr [0x3028], 0x200083

    lgdt [gdt_pointer]
    mov eax, cr4
    or eax, 0x20
    mov cr4, eax
    mov eax, 0x1000
    mov cr3, eax
    mov ecx, 0xc0000080
    rdmsr
    or eax, 0x100
    wrmsr
    mov eax, cr0
    or eax, 0x80000001
    mov cr0, eax
    .byte 0x66, 0xea
    .long long_mode
    .word 8

.balign 8
gdt:
    .quad 0, 0x00af9a000000ffff, 0x00cf92000000ffff
gdt_end:
gdt_pointer:
    .word gdt_end - gdt - 1
    .long gdt

.code64
long_mode:
    mov ax, 16
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov rsp, 0x7c00
    cld
    mov dx, 0x3fb
    mov al, 0x03
    out dx, al

    mov rdi, 0x200011
    mov ecx, 0x20000
    movabs rax, 0x29103182d19a5ce0
    rep stosq

    lea rsi, [rip + copy_start]
    call puts
    mov rsi, 0x200011
    mov rdi, 0x400025
    mov ecx, 0x100000
    rep movsb
    test rcx, rcx
    jne failed
    cmp rsi, 0x300011
    jne failed
    cmp rdi, 0x500025
    jne failed
    lea rsi, [rip + copy_end]
    call puts

    mov rsi, 0x200011
    mov rdi, 0x400025
    mov ecx, 0x20000
    repe cmpsq
    jne failed

    /* Bounds at the head and tail of an unaligned page-crossing copy. */
    cmp byte ptr [0x400024], 0
    jne failed
    cmp byte ptr [0x500025], 0
    jne failed

    /* Fill an unaligned range, crossing pages, with the low byte of RAX. */
    lea rsi, [rip + fill_start]
    call puts
    mov rdi, 0x600031
    mov ecx, 0x100000
    mov eax, 0x13264975
    rep stosb
    test rcx, rcx
    jne failed
    cmp rdi, 0x700031
    jne failed
    lea rsi, [rip + fill_end]
    call puts
    cmp byte ptr [0x600030], 0
    jne failed
    cmp byte ptr [0x700031], 0
    jne failed
    mov rdi, 0x600031
    mov ecx, 0x100000
    mov al, 0x75
    repe scasb
    jne failed

    /* Backward copies must still update both addresses in reverse. */
    mov rsi, 0x202064
    mov rdi, 0x402073
    mov ecx, 129
    std
    rep movsb
    cld
    cmp rsi, 0x201fe3
    jne failed
    cmp rdi, 0x401ff2
    jne failed
    mov rsi, 0x201fe4
    mov rdi, 0x401ff3
    mov ecx, 129
    repe cmpsb
    jne failed

    /* An overlapping forward string move propagates the first byte. */
    mov byte ptr [0x600200], 0x95
    mov rsi, 0x600200
    mov rdi, 0x600201
    mov ecx, 256
    rep movsb
    mov rdi, 0x600201
    mov ecx, 256
    mov al, 0x95
    repe scasb
    jne failed

    /* Check overlap through the alias, where virtual addresses differ. */
    mov byte ptr [0x200200], 0x59
    mov rsi, 0x200200
    mov rdi, 0xa00201
    mov ecx, 256
    rep movsb
    mov rdi, 0x200201
    mov ecx, 256
    mov al, 0x59
    repe scasb
    jne failed

    /* Zero-count moves may use invalid addresses without accessing memory. */
    movabs rsi, 0x800000000000
    mov rdi, rsi
    xor ecx, ecx
    rep movsb
    lea rsi, [rip + pass]
    call puts
    jmp stopped

failed:
    lea rsi, [rip + fail]
    call puts

stopped:
    hlt
    jmp stopped

puts:
    lodsb
    test al, al
    jz 2f
    mov bl, al
1:
    mov dx, 0x3fd
    in al, dx
    test al, 0x20
    jz 1b
    mov dx, 0x3f8
    mov al, bl
    out dx, al
    jmp puts
2:
    ret

copy_start: .asciz "SIMUWEB_REP_COPY_START\n"
copy_end:   .asciz "SIMUWEB_REP_COPY_END\n"
fill_start: .asciz "SIMUWEB_REP_FILL_START\n"
fill_end:   .asciz "SIMUWEB_REP_FILL_END\n"
pass:       .asciz "SIMUWEB_REP_PASS\n"
fail:       .asciz "SIMUWEB_REP_FAIL\n"
.org 4096
