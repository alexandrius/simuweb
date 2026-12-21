#include <assert.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    int fd = open("/firmware/nvme.1", O_RDWR);
    assert(fd >= 0);
    size_t allocation_mb = sizeof(void *) == 8 ? 4608 : 2304;
    size_t buffer_mb = sizeof(void *) == 8 ? 4400 : 2200;
    uint8_t *allocation = malloc(allocation_mb * 1024 * 1024);
    assert(allocation);
    uint8_t *data = allocation + buffer_mb * 1024 * 1024;
    assert((uintptr_t)data > INT32_MAX);
    assert(sizeof(void *) == 4 || (uintptr_t)data > UINT32_MAX);
    off_t position = 0;
    for (int i = 1; i < argc; i++) {
        position = strtoull(argv[i], NULL, 10);
        ssize_t n = pread(fd, data, 4096, position);
        assert(n == 4096);
        uint32_t hash = 2166136261u;
        for (int j = 0; j < n; j++) hash = (hash ^ data[j]) * 16777619u;
        printf("block %" PRIu64 " %08" PRIx32 "\n", (uint64_t)position, hash);
    }
    data[17] ^= 0x55;
    assert(pwrite(fd, data, 4096, position) == 4096);
    assert(pread(fd, data + 4096, 4096, position) == 4096);
    assert(memcmp(data, data + 4096, 4096) == 0);
    assert(fsync(fd) == 0);
    puts("overlay passed");
    close(fd);
    free(allocation);
    return 0;
}
