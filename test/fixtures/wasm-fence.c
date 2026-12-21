#include <emscripten.h>

void fence(void)
{
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
}

int store_fence_load(volatile int *p, volatile int *q)
{
    *p = 1;
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    return *q;
}

int async_store_fence_load(volatile int *p, volatile int *q)
{
    *p = 1;
    emscripten_sleep(0);
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    return *q;
}
