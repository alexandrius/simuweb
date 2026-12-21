#include <ffi.h>
#include <assert.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>

static uint64_t read_context(uint64_t *context, uint64_t bias)
{
    return *context + bias;
}

int main(void)
{
    uint8_t *allocation = malloc((size_t)2304 * 1024 * 1024);
    assert(allocation);
    uint8_t *high = allocation + (size_t)2200 * 1024 * 1024;
    assert((uintptr_t)high > INT32_MAX);
    ffi_cif *cif = (ffi_cif *)high;
    void **arguments = (void **)(high + 128);
    uint64_t **pointer = (uint64_t **)(high + 256);
    uint64_t *context = (uint64_t *)(high + 272);
    uint64_t *bias = (uint64_t *)(high + 288);
    uint64_t *result = (uint64_t *)(high + 304);
    ffi_type *types[] = { &ffi_type_pointer, &ffi_type_uint64 };
    *context = UINT64_C(0x1122334455667788);
    *pointer = context;
    *bias = UINT64_C(0x123456789);
    arguments[0] = pointer;
    arguments[1] = bias;
    assert(ffi_prep_cif(cif, FFI_DEFAULT_ABI, 2, &ffi_type_uint64, types) == FFI_OK);
    ffi_call(cif, FFI_FN(read_context), result, arguments);
    assert(*result == *context + *bias);
    free(allocation);
    puts("WASM libffi high-address call passed");
    return 0;
}
