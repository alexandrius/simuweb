#include "qemu/osdep.h"
#include "hw/nvme/nvme.h"

int main(void)
{
    NvmeNamespace ns = { 0 };
    volatile uint64_t lba = UINT64_C(0x3f02120);

    assert(sizeof(size_t) == 4);
    ns.lbaf.ds = 9;
    assert(nvme_l2b(&ns, lba) == UINT64_C(0x7e0424000));
    assert(nvme_l2b(&ns, UINT64_C(0x800000)) == UINT64_C(0x100000000));
    ns.lbaf.ds = 12;
    assert(nvme_l2b(&ns, UINT64_C(0x100001)) == UINT64_C(0x100001000));
    ns.lbaf.ms = 16;
    ns.moff = UINT64_C(0x800000000);
    assert(nvme_m2b(&ns, UINT64_C(0x10000001)) == UINT64_C(0x100000010));
    assert(nvme_moff(&ns, UINT64_C(0x10000001)) == UINT64_C(0x900000010));
    puts("NVMe disk and metadata offsets retain 64 bits on wasm32.");
    return 0;
}
