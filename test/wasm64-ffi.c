#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <ffi.h>

typedef struct { uint64_t lo, hi; } Pair;

static uint64_t inspect(const uint8_t *pointer, uint64_t value,
                        int32_t delta, Pair pair)
{
    assert((uintptr_t)pointer > UINT32_MAX);
    assert(*pointer == 0xa5);
    return value + delta + pair.lo + pair.hi + *pointer;
}

static Pair reverse_pair(Pair pair)
{
    return (Pair){ pair.hi, pair.lo };
}

int main(void)
{
    _Static_assert(sizeof(void *) == 8, "memory64 is required");
    const size_t high_offset = (size_t)UINT32_MAX + 1;
    uint8_t *allocation = malloc(high_offset + 8192);
    assert(allocation);
    /* Every dynamic FFI descriptor and argument lives above 4 GiB. */
    uint8_t *high = allocation + high_offset;
    ffi_cif *cif = (void *)high;
    ffi_type **types = (void *)(high + 64);
    void **values = (void *)(high + 128);
    uint8_t **pointer = (void *)(high + 192);
    uint64_t *value = (void *)(high + 208);
    int32_t *delta = (void *)(high + 224);
    Pair *pair = (void *)(high + 240);
    uint64_t *result = (void *)(high + 272);
    Pair *pair_result = (void *)(high + 288);
    ffi_type *pair_elements[] = { &ffi_type_uint64, &ffi_type_uint64, NULL };
    ffi_type pair_type = { 0, 0, FFI_TYPE_STRUCT, pair_elements };
    *pointer = high + 4096;
    **pointer = 0xa5;
    *value = UINT64_C(0xfedcba9876543210);
    *delta = -73;
    *pair = (Pair){UINT64_C(0x123456789abcdef0), UINT64_C(0x8877665544332211)};
    types[0] = &ffi_type_pointer;
    types[1] = &ffi_type_uint64;
    types[2] = &ffi_type_sint32;
    types[3] = &pair_type;
    values[0] = pointer;
    values[1] = value;
    values[2] = delta;
    values[3] = pair;
    assert(ffi_prep_cif(cif, FFI_DEFAULT_ABI, 4, &ffi_type_uint64, types) == FFI_OK);
    ffi_call(cif, FFI_FN(inspect), result, values);
    assert(*result == *value + *delta + pair->lo + pair->hi + **pointer);

    types[0] = &pair_type;
    values[0] = pair;
    assert(ffi_prep_cif(cif, FFI_DEFAULT_ABI, 1, &pair_type, types) == FFI_OK);
    ffi_call(cif, FFI_FN(reverse_pair), pair_result, values);
    assert(pair_result->lo == pair->hi && pair_result->hi == pair->lo);
    puts("MEMORY64_FFI_PASSED pointer, descriptors, mixed arguments and 128-bit struct return above 4 GiB");
    free(allocation);
    return 0;
}
