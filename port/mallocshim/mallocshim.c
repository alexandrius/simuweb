// mallocshim: interpose the simulator cache's libsystem_malloc with a simple
// low-address allocator and repair ARM64 TSD reads in Apple's dyld_sim.
// Loaded with DYLD_INSERT_LIBRARIES before libSystem's initializers; dyld
// applies the __interpose tuples before any code runs.
#include <stddef.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <malloc/malloc.h>
#include <mach/mach.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <dlfcn.h>
#include <unistd.h>
#include <sys/mman.h>
#include <signal.h>
#include <sys/ucontext.h>
#include <errno.h>
#include <sys/wait.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <mach/arm/thread_status.h>
#include <pthread.h>
#include <objc/message.h>
#include <objc/runtime.h>

#include <crt_externs.h>


#define HEAP_BASE ((vm_address_t) 0x3000000000ULL)
#define HEAP_SIZE ((size_t) (1ULL << 30))

static void puthex(uintptr_t v);
static int str_contains(const char* s, const char* sub);
static char g_exe_path[256];
static volatile int g_fatal_seen;
static volatile int g_raw_unhandled;
static void install_raw_trap_handlers(void);
static void shim_thread_checkin(void);
static void install_pthread_start_refresh(uintptr_t checkin);
static int (*g_host_socket_fn)(void);
static void* (*g_host_addr_fn)(void);
static int (*g_host_checkin_fn)(int, int, void*, int);
static int shim_host_socket_checkin(void);
static int g_host_checkin_active;
extern int pthread_create_from_mach_thread(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*);
static int shim_pthread_create(pthread_t* t, const pthread_attr_t* a, void* (*fn)(void*), void* arg);
static int (*g_real_pthread_create)(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*);
static int (*g_real_pthread_create_from_mach)(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*);
static uintptr_t g_rpc_refresh;
static uintptr_t g_host_kernel_base;
static int g_no_refresh;
static int shim_pthread_create_from_mach(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*);
static void install_crash_handlers(void);
static int page_mapped(uintptr_t addr);
static int patch_ldapr_image(uintptr_t base);
static void patch_mtlsim_existing(void);
static void patch_watch_poll(void);
extern mach_port_t pthread_mach_thread_np(pthread_t);
static mach_port_t g_sample_thread_port;
static void* sampler_thread(void* arg);



// Thread-safe bump allocator. The original code updated a single global
// g_used without synchronization; two concurrent mallocs could reserve the
// same range. A host stress test (8 threads, 400k allocations) showed ~310k
// overlapping ranges. Every guest process is multi-threaded (libdispatch work
// queues), so overlapping blocks are silent heap corruption. Each region now
// publishes its offset with a CAS, and regions are chained so filled regions
// stay mapped for the pointers already handed out.
//
// target("no-lse,no-rcpc") keeps the atomics on baseline LDXR/STXR: early
// allocations run before the guest's SIGILL handler (LSE) is installed.
struct bump_region {
    size_t size;
    _Atomic size_t used;
};

static _Atomic(struct bump_region*) g_heap;
static char g_zone[0x300];
static int g_recycle_flag;
static int g_patch_watch_ready;
static int g_last_image_count;
static int g_patch_busy;
static unsigned g_poll_counter;
static int g_scanned_n;
static unsigned long g_stat_alloc, g_stat_free, g_stat_reuse, g_stat_big;
extern char** environ;

// Every region ever handed out. malloc_size/realloc must only read the block
// header for pointers that actually came from bump(); CoreFoundation probes
// malloc_size on buffers that can be tagged/inline pointers, and an
// unconditional [p-16] read faults on them (observed in
// _CFBinaryPlistCreateObjectFiltered -> malloc_size, pc=_shim_malloc_size).
#define MAX_HEAP_REGIONS 64
static _Atomic uintptr_t g_region_base[MAX_HEAP_REGIONS];
static _Atomic size_t g_region_size[MAX_HEAP_REGIONS];
static _Atomic int g_region_ready[MAX_HEAP_REGIONS];
static _Atomic int g_region_count;

__attribute__((target("no-lse,no-rcpc")))
static void register_region(struct bump_region* region, size_t size) {
    int i = atomic_fetch_add_explicit(&g_region_count, 1, memory_order_relaxed);
    if (i >= MAX_HEAP_REGIONS)
        return;
    atomic_store_explicit(&g_region_base[i], (uintptr_t) region, memory_order_relaxed);
    atomic_store_explicit(&g_region_size[i], size, memory_order_relaxed);
    atomic_store_explicit(&g_region_ready[i], 1, memory_order_release);
}

__attribute__((target("no-lse,no-rcpc")))
static int in_heap(const void* p) {
    uintptr_t u = (uintptr_t) p;
    if (u & 15)
        return 0;
    int n = atomic_load_explicit(&g_region_count, memory_order_acquire);
    if (n > MAX_HEAP_REGIONS)
        n = MAX_HEAP_REGIONS;
    for (int i = 0; i < n; i++) {
        if (!atomic_load_explicit(&g_region_ready[i], memory_order_acquire))
            continue;
        uintptr_t base = atomic_load_explicit(&g_region_base[i], memory_order_relaxed);
        size_t size = atomic_load_explicit(&g_region_size[i], memory_order_relaxed);
        if (u >= base + 0x20 && u - base < size)
            return 1;
    }
    return 0;
}

__attribute__((target("no-lse,no-rcpc")))
static struct bump_region* add_bump_region(struct bump_region* previous, size_t size) {
    vm_address_t address = HEAP_BASE;
    if (previous || vm_allocate(mach_task_self(), &address, size, VM_FLAGS_FIXED) != KERN_SUCCESS) {
        address = 0;
        if (vm_allocate(mach_task_self(), &address, size, VM_FLAGS_ANYWHERE) != KERN_SUCCESS)
            return NULL;
    }

    struct bump_region* region = (struct bump_region*) address;
    region->size = size;
    atomic_init(&region->used, sizeof(*region));
    if (atomic_compare_exchange_strong_explicit(&g_heap, &previous, region,
                                                memory_order_acq_rel, memory_order_acquire)) {
        register_region(region, size);
        {
            static const char m[] = "MALLOCSHIM-HEAP-GROW ";
            write(2, m, sizeof(m) - 1);
            puthex(__atomic_load_n(&g_stat_alloc, __ATOMIC_RELAXED));
            puthex(__atomic_load_n(&g_stat_reuse, __ATOMIC_RELAXED));
            puthex(__atomic_load_n(&g_stat_free, __ATOMIC_RELAXED));
            puthex(__atomic_load_n(&g_stat_big, __ATOMIC_RELAXED));
        }
        return region;
    }
    vm_deallocate(mach_task_self(), address, size);
    return previous;
}

__attribute__((noinline, target("no-lse,no-rcpc")))
static void* bump(size_t n, size_t align) {
    const size_t header_size = 16;
    if (align < 16)
        align = 16;
    if (align & (align - 1))
        return NULL;

    size_t region_size;
    if (__builtin_add_overflow(n, align - 1, &region_size) ||
        __builtin_add_overflow(region_size, sizeof(struct bump_region) + header_size + 0xfff, &region_size))
        return NULL;
    region_size &= ~(size_t) 0xfff;
    if (region_size < HEAP_SIZE)
        region_size = HEAP_SIZE;

    struct bump_region* region = atomic_load_explicit(&g_heap, memory_order_acquire);
    for (;;) {
        if (region) {
            uintptr_t base = (uintptr_t) region;
            size_t used = atomic_load_explicit(&region->used, memory_order_relaxed);
            for (;;) {
                size_t padding = (-(base + used + header_size)) & (align - 1);
                if (header_size + padding > region->size - used)
                    break;
                size_t offset = used + header_size + padding;
                if (n > region->size - offset)
                    break;
                if (atomic_compare_exchange_weak_explicit(&region->used, &used, offset + n,
                                                          memory_order_relaxed, memory_order_relaxed)) {
                    size_t* header = (size_t*) (base + offset - header_size);
                    header[0] = n;
                    header[1] = 0;
                    return (void*) (base + offset);
                }
            }
        }

        // Keep filled regions mapped for pointers already returned to callers.
        region = add_bump_region(region, region_size);
        if (!region)
            return NULL;
    }
}

// Optional small-block recycling (SIMUWEB_MALLOC_RECYCLE=1). The bump
// allocator never reuses freed memory, so allocation-heavy daemons
// (appprotectiond, datamigrator) grow until the guest OOMs. Small requests
// are rounded up to a size class and recycled through per-class free lists
// protected by a spinlock. Header layout at p-16: [0]=capacity, [1]=state
// (ALLOC_MAGIC for live small blocks, next pointer for free-list nodes, 0 for
// large/aligned bump blocks). User payload is never touched by free.
#define SMALL_MAX (4u * 1024u * 1024u)
#define N_SMALL_CLASSES 45
#define ALLOC_MAGIC ((uintptr_t) 0x534d414c4c4f4331ULL)
static void* g_free_heads[N_SMALL_CLASSES];
static _Atomic int g_free_lock;

__attribute__((target("no-lse,no-rcpc")))
static int recycle_enabled(void) {
    int v = __atomic_load_n(&g_recycle_flag, __ATOMIC_RELAXED);
    if (v)
        return v > 0;
    // Recycling is opt-in (SIMUWEB_MALLOC_RECYCLE=1). The free-list path is
    // currently kept off on the live path: with it enabled appprotectiond
    // balloons to >2 GB and AppProtection queries fail, whereas the bump
    // allocator keeps appprotectiond stable at ~223 MB.
    __atomic_store_n(&g_recycle_flag, -1, __ATOMIC_RELAXED);
    const char* r = environ ? getenv("SIMUWEB_MALLOC_RECYCLE") : 0;
    int on = r && r[0] == '1';
    __atomic_store_n(&g_recycle_flag, on ? 1 : -1, __ATOMIC_RELAXED);
    return on;
}

__attribute__((target("no-lse,no-rcpc")))
static int small_class_for_size(size_t n) {
    if (n == 0) n = 1;
    if (n <= 512) return (int) ((n + 15) / 16) - 1;
    size_t s = 1024;
    int c = 32;
    while (s < n) {
        s <<= 1;
        c++;
        if (s > SMALL_MAX) return -1;
    }
    return c;
}
static size_t small_class_size(int c) {
    if (c < 32) return (size_t) (c + 1) * 16;
    return (size_t) 1024 << (c - 32);
}
static int small_class_for_capacity(size_t cap) {
    if (cap <= 512) return (int) (cap / 16) - 1;
    size_t s = 1024;
    int c = 32;
    while (s < cap) { s <<= 1; c++; }
    return c;
}
__attribute__((target("no-lse,no-rcpc")))
static void free_lock(void) {
    while (__atomic_test_and_set(&g_free_lock, __ATOMIC_ACQUIRE))
        ;
}
static void free_unlock(void) { __atomic_clear(&g_free_lock, __ATOMIC_RELEASE); }

__attribute__((target("no-lse,no-rcpc")))
static void* alloc_raw(size_t n) {
    unsigned long ac = __atomic_fetch_add(&g_stat_alloc, 1, __ATOMIC_RELAXED) + 1;
    if ((ac & 0xfffff) == 0) {
        static const char pfx[] = "MALLOCSHIM-HEAP-STAT ";
        write(2, pfx, sizeof(pfx) - 1);
        puthex(__atomic_load_n(&g_stat_alloc, __ATOMIC_RELAXED));
        puthex(__atomic_load_n(&g_stat_reuse, __ATOMIC_RELAXED));
        puthex(__atomic_load_n(&g_stat_free, __ATOMIC_RELAXED));
        puthex(__atomic_load_n(&g_stat_big, __ATOMIC_RELAXED));
    }
    if (recycle_enabled() && n <= SMALL_MAX) {
        int c = small_class_for_size(n);
        size_t cap = small_class_size(c);
        void* p = 0;
        free_lock();
        p = g_free_heads[c];
        if (p) {
            size_t* hdr = (size_t*) p - 2;
            g_free_heads[c] = (void*) hdr[1];
            hdr[1] = ALLOC_MAGIC;
            __atomic_fetch_add(&g_stat_reuse, 1, __ATOMIC_RELAXED);
        }
        free_unlock();
        if (!p)
            p = bump(cap, 16);
        if (p) {
            size_t* hdr = (size_t*) p - 2;
            hdr[0] = cap;
            hdr[1] = ALLOC_MAGIC;
        }
        return p;
    }
    __atomic_fetch_add(&g_stat_big, 1, __ATOMIC_RELAXED);
    return bump(n, 16);
}

__attribute__((target("no-lse,no-rcpc")))
static void shim_free(void* p) {
    if (!recycle_enabled() || !p || !in_heap(p))
        return;
    size_t* hdr = (size_t*) p - 2;
    if (hdr[1] != ALLOC_MAGIC)
        return;
    size_t cap = hdr[0];
    if (cap == 0 || cap > SMALL_MAX)
        return;
    int c = small_class_for_capacity(cap);
    free_lock();
    hdr[1] = (uintptr_t) g_free_heads[c];
    g_free_heads[c] = p;
    __atomic_fetch_add(&g_stat_free, 1, __ATOMIC_RELAXED);
    free_unlock();
}

static _Atomic int g_pcsample_pending;

__attribute__((target("no-lse,no-rcpc")))
static void maybe_start_sampler(void) {
    if (!atomic_load_explicit(&g_pcsample_pending, memory_order_relaxed))
        return;
    if (!atomic_exchange_explicit(&g_pcsample_pending, 0, memory_order_acq_rel))
        return;
    pthread_t st;
    int rc = pthread_create(&st, NULL, sampler_thread, NULL);
    static const char sp[] = "MALLOCSHIM-SAMPLE-THREAD rc=";
    write(2, sp, sizeof(sp) - 1);
    puthex((uintptr_t) rc);
}

static void* shim_malloc(size_t n) { maybe_start_sampler(); return alloc_raw(n); }

// ---- fail-fast sync XPC ---------------------------------------------------
// A mach service that is not registered makes libxpc's synchronous send wait
// forever here (the connection never becomes invalid), which parks SpringBoard
// until its watchdog fires. If the service name recorded at connection
// creation is absent from the bootstrap, answer with
// XPC_ERROR_CONNECTION_INVALID immediately so callers take their normal error
// path. Env-gated (SIMUWEB_XPC_FAILFAST) and only for sync sends.
extern void* xpc_connection_create_mach_service(const char*, void*, uint64_t);
extern void* xpc_connection_create(const char*, void*);
extern void* xpc_connection_send_message_with_reply_sync(void*, void*);
extern const char* xpc_connection_get_name(void*) __attribute__((weak_import));
extern char _xpc_error_connection_invalid[];
extern int bootstrap_look_up(mach_port_t, const char*, mach_port_t*);
#define XPC_MAX_CONNS 1024
static struct { const void* conn; char name[96]; } g_xpc_conns[XPC_MAX_CONNS];
static _Atomic int g_xpc_lock;
static _Atomic int g_xpc_n;

__attribute__((target("no-lse,no-rcpc")))
static void xpc_lock(void) {
    while (__atomic_test_and_set(&g_xpc_lock, __ATOMIC_ACQUIRE))
        ;
}
__attribute__((target("no-lse,no-rcpc")))
static void xpc_unlock(void) { __atomic_clear(&g_xpc_lock, __ATOMIC_RELEASE); }

static void record_xpc_name(void* c, const char* name) {
    if (c && name) {
        xpc_lock();
        int n = atomic_load(&g_xpc_n);
        if (n < XPC_MAX_CONNS) {
            g_xpc_conns[n].conn = c;
            size_t i = 0;
            while (name[i] && i < sizeof(g_xpc_conns[n].name) - 1) { g_xpc_conns[n].name[i] = name[i]; i++; }
            g_xpc_conns[n].name[i] = 0;
            atomic_store(&g_xpc_n, n + 1);
        } else {
            static int full_logged;
            if (!full_logged) {
                full_logged = 1;
                static const char msg[] = "SIMUWEB-XPC-NAMES-FULL\n";
                write(2, msg, sizeof(msg) - 1);
            }
        }
        xpc_unlock();
    }
}

static void* shim_xpc_create_mach(const char* name, void* target, uint64_t flags) {
    void* c = xpc_connection_create_mach_service(name, target, flags);
    record_xpc_name(c, name);
    return c;
}

static void* shim_xpc_create(const char* name, void* target) {
    void* c = xpc_connection_create(name, target);
    record_xpc_name(c, name);
    return c;
}

static const char* xpc_name_for(const void* c) {
    const char* r = 0;
    xpc_lock();
    int n = atomic_load(&g_xpc_n);
    for (int i = 0; i < n; i++)
        if (g_xpc_conns[i].conn == c) { r = g_xpc_conns[i].name; break; }
    xpc_unlock();
    if (!r && xpc_connection_get_name)
        r = xpc_connection_get_name((void*) c);
    return r;
}

static int xpc_service_missing(const char* name) {
    mach_port_t bp = 0, sp = 0;
    if (task_get_special_port(mach_task_self(), TASK_BOOTSTRAP_PORT, &bp) != KERN_SUCCESS || !bp)
        return 0;
    kern_return_t kr = bootstrap_look_up(bp, name, &sp);
    if (kr == KERN_SUCCESS) {
        if (sp) mach_port_deallocate(mach_task_self(), sp);
        return 0;
    }
    return 1;
}

// XPC service bundles (e.g. com.apple.MTLCompilerService) are registered
// lazily by launchd: the first bootstrap lookup creates a service stub and the
// real XPC send spawns the instance. Probing/failfasting them here consumes or
// fails the lookup, so always let their sends through.
static int xpc_failfast_allowed(const char* name) {
    if (!name || !name[0])
        return 0;
    if (strcmp(name, "com.apple.MTLCompilerService") == 0)
        return 0;
    return 1;
}

// SIMUWEB_XPC_FAILFAST_SELF_ONLY scopes the denylist to one executable
// (getprogname() basename). Set it to SpringBoard so denying cfprefsd does not
// also break every daemon's preference reads.
static int xpc_deny_process_ok(void) {
    static const char* only;
    static int loaded;
    if (!loaded) {
        only = getenv("SIMUWEB_XPC_FAILFAST_SELF_ONLY");
        loaded = 1;
    }
    if (!only || !*only)
        return 1;
    const char* p = getprogname();
    if (!p || !*p) {
        char** av = *_NSGetArgv();
        if (av && av[0]) {
            const char* s = strrchr(av[0], '/');
            p = s ? s + 1 : av[0];
        }
    }
    return p && strcmp(p, only) == 0;
}

// Services whose mach port is registered by this same process (SpringBoard
// hosts com.apple.bulletinboard.* and friends), or present-but-unresponsive
// daemons. A synchronous NSXPC call to them parks the caller; let it take its
// normal XPC error path instead. Names are a comma-separated
// SIMUWEB_XPC_FAILFAST_SELF list.
static int xpc_name_denied(const char* name) {
    static const char* list;
    static int loaded;
    if (!loaded) {
        list = getenv("SIMUWEB_XPC_FAILFAST_SELF");
        loaded = 1;
    }
    if (!list || !name || !name[0] || !xpc_deny_process_ok())
        return 0;
    size_t len = strlen(name);
    const char* p = list;
    while (*p) {
        const char* comma = strchr(p, ',');
        size_t n = comma ? (size_t)(comma - p) : strlen(p);
        if (n == len && memcmp(p, name, n) == 0)
            return 1;
        if (!comma)
            break;
        p = comma + 1;
    }
    return 0;
}

// SIMUWEB_XPC_TRACE_MATCH narrows SIMUWEB_XPC_TRACE_SYNC to service names
// containing the given substring; unset traces every send.
static int xpc_name_traced(const char* name) {
    static const char* match;
    static int loaded;
    if (!loaded) {
        match = getenv("SIMUWEB_XPC_TRACE_MATCH");
        loaded = 1;
    }
    if (!match || !*match)
        return 1;
    return name && strstr(name, match) != NULL;
}

// Weak imports: no dlsym in the XPC send path (that crashed launchd_sim).
extern int pthread_main_np(void) __attribute__((weak_import));
static int xpc_is_main_thread(void) {
    return pthread_main_np ? pthread_main_np() : 0;
}
// Log each distinct service the main thread sends to exactly once. A fixed
// cap hid the post-cfprefsd blocker in run-120; a seen-set cannot run out.
#define XPC_TRACE_SEEN 128
static char g_trace_seen[XPC_TRACE_SEEN][96];
static int g_trace_seen_n;
static int xpc_trace_new_main(const char* name) {
    static int enabled = -1;
    if (enabled < 0)
        enabled = getenv("SIMUWEB_XPC_TRACE_MAIN") != NULL;
    if (!enabled || !name || !name[0] || !xpc_is_main_thread())
        return 0;
    for (int i = 0; i < g_trace_seen_n; i++)
        if (strcmp(g_trace_seen[i], name) == 0)
            return 0;
    if (g_trace_seen_n < XPC_TRACE_SEEN) {
        size_t i = 0;
        while (name[i] && i < sizeof(g_trace_seen[0]) - 1) {
            g_trace_seen[g_trace_seen_n][i] = name[i];
            i++;
        }
        g_trace_seen[g_trace_seen_n][i] = 0;
        g_trace_seen_n++;
    }
    return 1;
}
static int xpc_should_trace(const char* name) {
    return xpc_trace_new_main(name) || xpc_name_traced(name);
}



__attribute__((target("no-lse,no-rcpc")))
static void maybe_patch_new_images(void) {
    if (!__atomic_load_n(&g_patch_watch_ready, __ATOMIC_RELAXED))
        return;
    uint32_t ic = _dyld_image_count();
    if ((int) ic <= __atomic_load_n(&g_scanned_n, __ATOMIC_RELAXED))
        return;
    if (__atomic_exchange_n(&g_patch_busy, 1, __ATOMIC_ACQ_REL))
        return;
    patch_mtlsim_existing();
    __atomic_store_n(&g_patch_busy, 0, __ATOMIC_RELEASE);
}

__attribute__((target("no-lse,no-rcpc")))
static void xpc_patch_poll(void) {
    static unsigned n;
    if ((__atomic_fetch_add(&n, 1, __ATOMIC_RELAXED) & 0x7u) != 0)
        return;
    maybe_patch_new_images();
}

static void* shim_xpc_send_sync(void* conn, void* msg) {
    xpc_patch_poll();
    static int enabled = -1;
    if (enabled < 0)
        enabled = getenv("SIMUWEB_XPC_FAILFAST") != NULL;
    const char* name = xpc_name_for(conn);
    static int trace = -1;
    if (trace < 0)
        trace = getenv("SIMUWEB_XPC_TRACE_SYNC") != NULL;
    if (trace && name && name[0] && xpc_should_trace(name)) {
        char b[176];
        int n = snprintf(b, sizeof b, "SIMUWEB-XPC-TRACE-SYNC name=%s\n", name);
        if (n > 0) write(2, b, (size_t) n);
    }
    if (name && name[0] && xpc_name_denied(name)) {
        static int logged;
        if (logged++ < 64) {
            char b[192];
            int n = snprintf(b, sizeof b, "SIMUWEB-XPC-FAILFAST-SELF name=%s -> connection invalid\n", name);
            if (n > 0) write(2, b, (size_t) n);
        }
        return (void*) &_xpc_error_connection_invalid;
    }
    if (enabled && name && name[0] && xpc_failfast_allowed(name) && xpc_service_missing(name)) {
        static int logged;
        if (logged++ < 64) {
            char b[160];
            int n = snprintf(b, sizeof b, "SIMUWEB-XPC-FAILFAST name=%s -> connection invalid\n", name);
            if (n > 0) write(2, b, (size_t) n);
        }
        return (void*) &_xpc_error_connection_invalid;
    }
    void* reply = xpc_connection_send_message_with_reply_sync(conn, msg);
    // Darling's libxpc can return NULL when the peer connection is already
    // invalid, while Apple code (MTLSimDriver::sendXPCMessageWithReplySync)
    // calls xpc_get_type(reply) without a nil check. Deliver the standard
    // error object instead of a NULL pointer so callers take their normal
    // XPC error path.
    if (!reply)
        reply = (void*) &_xpc_error_connection_invalid;
    return reply;
}

// Async send with reply: NSXPCConnection's synchronous calls wait on a
// semaphore that this reply handler signals. If the recorded mach service is
// absent, the handler never fires and the caller parks forever (the observed
// SpringBoard main-thread recvmsg wait). Deliver the standard connection-
// invalid error through the same reply block instead.
extern void xpc_connection_send_message_with_reply(void*, void*, void*, void*);
struct shim_block_layout { void* isa; int flags; int reserved; void* invoke; void* descriptor; };
static void shim_call_reply_block(void* b, void* arg) {
    struct shim_block_layout* bl = (struct shim_block_layout*) b;
    if (bl && bl->invoke)
        ((void (*)(void*, void*)) bl->invoke)(bl, arg);
}
static void shim_xpc_send_reply(void* conn, void* msg, void* queue, void* handler) {
    static int enabled = -1;
    if (enabled < 0)
        enabled = getenv("SIMUWEB_XPC_FAILFAST_ASYNC") != NULL;
    const char* name = xpc_name_for(conn);
    static int trace = -1;
    if (trace < 0)
        trace = getenv("SIMUWEB_XPC_TRACE_SYNC") != NULL;
    if (trace && name && name[0] && xpc_should_trace(name)) {
        char b[176];
        int n = snprintf(b, sizeof b, "SIMUWEB-XPC-TRACE-ASYNC name=%s\n", name);
        if (n > 0) write(2, b, (size_t) n);
    }
    if (name && name[0] && xpc_name_denied(name)) {
        static int logged;
        if (logged++ < 64) {
            char b[192];
            int n = snprintf(b, sizeof b, "SIMUWEB-XPC-FAILFAST-SELF-ASYNC name=%s -> connection invalid\n", name);
            if (n > 0) write(2, b, (size_t) n);
        }
        if (handler)
            shim_call_reply_block(handler, (void*) &_xpc_error_connection_invalid);
        return;
    }
    if (enabled && name && name[0] && xpc_failfast_allowed(name) && xpc_service_missing(name)) {
        static int logged;
        if (logged++ < 64) {
            char b[176];
            int n = snprintf(b, sizeof b, "SIMUWEB-XPC-FAILFAST-ASYNC name=%s -> connection invalid\n", name);
            if (n > 0) write(2, b, (size_t) n);
        }
        if (handler)
            shim_call_reply_block(handler, (void*) &_xpc_error_connection_invalid);
        return;
    }
    xpc_connection_send_message_with_reply(conn, msg, queue, handler);
}

extern void xpc_dictionary_set_mach_send(void*, const char*, mach_port_t);
extern void xpc_release(void*);

static size_t shim_append_hex(char* b, size_t n, uintptr_t v) {
    static const char hex[] = "0123456789abcdef";
    b[n++] = '0'; b[n++] = 'x';
    for (int i = 15; i >= 0; i--)
        b[n++] = hex[(v >> (i * 4)) & 0xf];
    return n;
}

__attribute__((target("no-lse,no-rcpc")))
static void shim_log_hex2(const char* tag, uintptr_t a, uintptr_t b) {
    char buf[220];
    size_t n = 0, k = 0;
    while (tag[k] && k < 140) buf[n++] = tag[k++];
    buf[n++] = ' ';
    n = shim_append_hex(buf, n, a);
    buf[n++] = ' ';
    n = shim_append_hex(buf, n, b);
    buf[n++] = '\n';
    write(2, buf, n);
}

__attribute__((target("no-lse,no-rcpc")))
static void shim_log_hex3(const char* tag, uintptr_t a, uintptr_t b, uintptr_t c) {
    char buf[260];
    size_t n = 0, k = 0;
    while (tag[k] && k < 140) buf[n++] = tag[k++];
    buf[n++] = ' ';
    n = shim_append_hex(buf, n, a);
    buf[n++] = ' ';
    n = shim_append_hex(buf, n, b);
    buf[n++] = ' ';
    n = shim_append_hex(buf, n, c);
    buf[n++] = '\n';
    write(2, buf, n);
}

// MTLSimDriver's newSharedEventWithMachPort: serializer block tail-calls
// xpc_dictionary_set_mach_send(dict, key, captured_port). In the simulator
// that captured Mach port is MACH_PORT_NULL; Darling's libxpc then creates a
// NULL mach-send object and crashes in xpc_release(NULL). Give libxpc a real
// send right to a fresh private receive port whenever the caller passes 0.
static void shim_xpc_set_mach_send(void* dict, const char* key, mach_port_t port) {
    static int logs;
    static int calls;
    if (calls++ < 24)
        shim_log_hex3("MALLOCSHIM-XPC-MACH-CALL", (uintptr_t) dict,
            (uintptr_t) key, (uintptr_t) (unsigned) port);
    if (!dict)
        return;
    if (!port) {
        mach_port_t p = MACH_PORT_NULL;
        kern_return_t kr = mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &p);
        kern_return_t kr2 = KERN_FAILURE;
        if (kr == KERN_SUCCESS) {
            kr2 = mach_port_insert_right(mach_task_self(), p, p, MACH_MSG_TYPE_MAKE_SEND);
            if (kr2 != KERN_SUCCESS) {
                mach_port_deallocate(mach_task_self(), p);
                p = MACH_PORT_NULL;
            }
        }
        if (logs++ < 16)
            shim_log_hex3("MALLOCSHIM-XPC-MACH-DUMMY", (uintptr_t) p,
                (uintptr_t) (unsigned) kr, (uintptr_t) (unsigned) kr2);
        if (!p)
            return;
        port = p;
    }
    xpc_dictionary_set_mach_send(dict, key, port);
}

static void shim_xpc_release(void* obj) {
    if (!obj) {
        static int logs;
        if (logs++ < 8)
            shim_log_hex2("MALLOCSHIM-XPC-RELEASE-NULL", 0, 0);
        return;
    }
    xpc_release(obj);
}

static volatile uintptr_t g_mtlsim_send_slot;
static volatile uintptr_t g_mtlsim_mach_slot;
static volatile uintptr_t g_mtlsim_rel_slot;
static uintptr_t g_mtlsim_send_shim;
static uintptr_t g_mtlsim_mach_shim;
static uintptr_t g_mtlsim_rel_shim;
static volatile int g_mtlsim_guard_started;

static void* mtlsim_guard_thread(void* arg) {
    (void) arg;
    for (unsigned long i = 0; ; i++) {
        uintptr_t s = g_mtlsim_send_slot;
        uintptr_t m = g_mtlsim_mach_slot;
        if (s && *(volatile uintptr_t*) s != g_mtlsim_send_shim) {
            uintptr_t old = *(volatile uintptr_t*) s;
            if (mprotect((void*) (s & ~(uintptr_t) 0xfff), 0x1000, PROT_READ | PROT_WRITE) == 0) {
                *(volatile uintptr_t*) s = g_mtlsim_send_shim;
                shim_log_hex2("MALLOCSHIM-MTLSIM-REPATCH-SEND", old, g_mtlsim_send_shim);
            }
        }
        if (m && *(volatile uintptr_t*) m != g_mtlsim_mach_shim) {
            uintptr_t old = *(volatile uintptr_t*) m;
            if (mprotect((void*) (m & ~(uintptr_t) 0xfff), 0x1000, PROT_READ | PROT_WRITE) == 0) {
                *(volatile uintptr_t*) m = g_mtlsim_mach_shim;
                shim_log_hex2("MALLOCSHIM-MTLSIM-REPATCH-MACH", old, g_mtlsim_mach_shim);
            }
        }
        uintptr_t r = g_mtlsim_rel_slot;
        if (r && *(volatile uintptr_t*) r != g_mtlsim_rel_shim) {
            uintptr_t old = *(volatile uintptr_t*) r;
            if (mprotect((void*) (r & ~(uintptr_t) 0xfff), 0x1000, PROT_READ | PROT_WRITE) == 0) {
                *(volatile uintptr_t*) r = g_mtlsim_rel_shim;
                shim_log_hex2("MALLOCSHIM-MTLSIM-REPATCH-REL", old, g_mtlsim_rel_shim);
            }
        }
        usleep(i < 1000 ? 200 : 20000);
    }
    return NULL;
}

// Patch lazily loaded MTLSimDriver images. dyld rebinds GOT slots after image
// callbacks in Darling, so patch the two branch sites that call
// _xpc_dictionary_set_mach_send (newSharedEventWithHandle: bl 0x249b4 at
// 0x6a10 and newSharedEventWithMachPort: b 0x249b4 at 0x6c98) to a small
// executable trampoline that loads the shim address directly. Also patch the
// GOT slots as a fallback.
static uint32_t shim_enc_bl(uintptr_t from, uintptr_t to) {
    int64_t d = (int64_t) (to - from);
    return 0x94000000u | (uint32_t) ((d >> 2) & 0x03ffffff);
}
static uint32_t shim_enc_b(uintptr_t from, uintptr_t to) {
    int64_t d = (int64_t) (to - from);
    return 0x14000000u | (uint32_t) ((d >> 2) & 0x03ffffff);
}
static void shim_emit_mov_imm64(uint32_t* out, unsigned reg, uint64_t v) {
    out[0] = 0xd2800000u | (uint32_t) (((v >> 0) & 0xffff) << 5) | reg;
    out[1] = 0xf2a00000u | (uint32_t) (((v >> 16) & 0xffff) << 5) | reg;
    out[2] = 0xf2c00000u | (uint32_t) (((v >> 32) & 0xffff) << 5) | reg;
    out[3] = 0xf2e00000u | (uint32_t) (((v >> 48) & 0xffff) << 5) | reg;
}

static volatile int g_mtlsim_code_done;

static int patch_mtlsim_code(uintptr_t base) {
    uintptr_t c1 = base + 0x6a10;
    uintptr_t c2 = base + 0x6c98;
    if (!page_mapped(c1) || !page_mapped(c2))
        return 0;
    uint32_t w1 = *(volatile uint32_t*) c1;
    uint32_t w2 = *(volatile uint32_t*) c2;
    if (w1 != 0x940077e9u || w2 != 0x14007747u) {
        shim_log_hex3("MALLOCSHIM-MTLSIM-CODE-MISMATCH", (uintptr_t) w1, (uintptr_t) w2, base);
        return 0;
    }
    void* tr = MAP_FAILED;
    for (int attempt = 0; attempt < 8 && tr == MAP_FAILED; attempt++) {
        uintptr_t hint = (base + 0x4000000u) + (uintptr_t) attempt * 0x1000000u;
        void* got = mmap((void*) hint, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                         MAP_PRIVATE | MAP_ANON, -1, 0);
        if (got == MAP_FAILED)
            continue;
        int64_t d1 = (int64_t) ((uintptr_t) got - c1);
        int64_t d2 = (int64_t) ((uintptr_t) got - c2);
        if (d1 <= -0x8000000 || d1 >= 0x8000000 || d2 <= -0x8000000 || d2 >= 0x8000000) {
            munmap(got, 0x1000);
            continue;
        }
        tr = got;
    }
    if (tr == MAP_FAILED) {
        shim_log_hex2("MALLOCSHIM-MTLSIM-CODE-NOMMAP", base, 0);
        return 0;
    }
    uint32_t* tp = (uint32_t*) tr;
    shim_emit_mov_imm64(tp, 16, (uint64_t) (uintptr_t) shim_xpc_set_mach_send);
    tp[4] = 0xd61f0200u; // br x16
    __builtin___clear_cache((char*) tr, (char*) tr + 20);
    uintptr_t pg = c1 & ~(uintptr_t) 0xfff;
    uintptr_t pg2 = c2 & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        shim_log_hex2("MALLOCSHIM-MTLSIM-CODE-MPROTFAIL", pg, 0);
        return 0;
    }
    if (pg2 != pg && mprotect((void*) pg2, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        shim_log_hex2("MALLOCSHIM-MTLSIM-CODE-MPROTFAIL2", pg2, 0);
        return 0;
    }
    *(volatile uint32_t*) c1 = shim_enc_bl(c1, (uintptr_t) tr);
    *(volatile uint32_t*) c2 = shim_enc_b(c2, (uintptr_t) tr);
    __builtin___clear_cache((char*) c1, (char*) (c1 + 4));
    __builtin___clear_cache((char*) c2, (char*) (c2 + 4));
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
    if (pg2 != pg)
        mprotect((void*) pg2, 0x1000, PROT_READ | PROT_EXEC);
    g_mtlsim_code_done = 1;
    shim_log_hex3("MALLOCSHIM-MTLSIM-CODEPATCH", base, (uintptr_t) tr, 1);
    return 1;
}

static void patch_mtlsim_image(const struct mach_header* mh) {
    if (!mh)
        return;
    const char* name = 0;
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        if (_dyld_get_image_header(i) == mh) {
            name = _dyld_get_image_name(i);
            break;
        }
    }
    uintptr_t base = (uintptr_t) mh;
    int name_hit = name && strstr(name, "MTLSimDriver");
    int is_mtlsim = name_hit;
    if (!is_mtlsim) {
        uintptr_t stub = base + 0x249b4;
        if (page_mapped(stub) &&
            *(uint32_t*) stub == 0xb0000110u &&
            *(uint32_t*) (stub + 4) == 0xf9446210u &&
            *(uint32_t*) (stub + 8) == 0xd61f0200u)
            is_mtlsim = 1;
    }
    if (!is_mtlsim)
        return;
    static volatile int seen;
    if (!seen) {
        seen = 1;
        shim_log_hex3("MALLOCSHIM-MTLSIM-SEEN", base, (uintptr_t) (name_hit ? 1 : 2),
            (uintptr_t) (name ? name[0] : 0));
    }
    if (!g_mtlsim_code_done)
        patch_mtlsim_code(base);
    uintptr_t g_send = base + 0x45878; // _xpc_connection_send_message_with_reply_sync
    uintptr_t g_mach = base + 0x458c0; // _xpc_dictionary_set_mach_send
    if (!page_mapped(g_send) || !page_mapped(g_mach))
        return;
    uintptr_t orig_s = *(volatile uintptr_t*) g_send;
    uintptr_t orig_m = *(volatile uintptr_t*) g_mach;
    if (orig_s != (uintptr_t) shim_xpc_send_sync ||
        orig_m != (uintptr_t) shim_xpc_set_mach_send) {
        uintptr_t pg1 = g_send & ~(uintptr_t) 0xfff;
        uintptr_t pg2 = g_mach & ~(uintptr_t) 0xfff;
        if (mprotect((void*) pg1, 0x1000, PROT_READ | PROT_WRITE) != 0)
            return;
        if (pg2 != pg1 && mprotect((void*) pg2, 0x1000, PROT_READ | PROT_WRITE) != 0)
            return;
        *(volatile uintptr_t*) g_send = (uintptr_t) shim_xpc_send_sync;
        *(volatile uintptr_t*) g_mach = (uintptr_t) shim_xpc_set_mach_send;
        shim_log_hex3("MALLOCSHIM-MTLSIM-GOTWRITE", base, orig_m,
            (uintptr_t) shim_xpc_set_mach_send);
    }
    uintptr_t g_rel = base + 0x45900; // _xpc_release
    if (page_mapped(g_rel)) {
        uintptr_t orig_r = *(volatile uintptr_t*) g_rel;
        if (orig_r != (uintptr_t) shim_xpc_release) {
            uintptr_t pgr = g_rel & ~(uintptr_t) 0xfff;
            if (mprotect((void*) pgr, 0x1000, PROT_READ | PROT_WRITE) == 0) {
                *(volatile uintptr_t*) g_rel = (uintptr_t) shim_xpc_release;
                shim_log_hex3("MALLOCSHIM-MTLSIM-GOTWRITE-REL", base, orig_r,
                    (uintptr_t) shim_xpc_release);
            }
        }
        g_mtlsim_rel_slot = g_rel;
        g_mtlsim_rel_shim = (uintptr_t) shim_xpc_release;
    }
    g_mtlsim_send_slot = g_send;
    g_mtlsim_mach_slot = g_mach;
    g_mtlsim_send_shim = (uintptr_t) shim_xpc_send_sync;
    g_mtlsim_mach_shim = (uintptr_t) shim_xpc_set_mach_send;
    if (!g_mtlsim_guard_started) {
        g_mtlsim_guard_started = 1;
        pthread_t th;
        int rc = pthread_create(&th, NULL, mtlsim_guard_thread, NULL);
        shim_log_hex2("MALLOCSHIM-MTLSIM-GUARDSPAWN", 1, (uintptr_t) (intptr_t) rc);
    }
}

static void patch_mtlsim_added(const struct mach_header* mh, intptr_t slide) {
    (void) slide;
    patch_mtlsim_image(mh);
}

static void patch_mtlsim_existing(void) {
    uint32_t n = _dyld_image_count();
    uint32_t start = (uint32_t) __atomic_load_n(&g_scanned_n, __ATOMIC_RELAXED);
    if (start > n)
        start = 0;
    for (uint32_t i = start; i < n; i++)
        patch_mtlsim_image(_dyld_get_image_header(i));
    __atomic_store_n(&g_scanned_n, (int) n, __ATOMIC_RELAXED);
}

__attribute__((target("no-lse,no-rcpc")))
static void patch_watch_poll(void) {
    maybe_patch_new_images();
}

static void* mtlsim_poll_thread(void* arg) {
    (void) arg;
    for (unsigned long i = 0; ; i++) {
        patch_mtlsim_existing();
        usleep(i < 4000 ? 1000 : 100000);
    }
    return NULL;
}

static void* shim_calloc(size_t n, size_t m) {
    if (m && n > ((size_t) -1) / m)
        return NULL;
    size_t total = n * m;
    void* p = alloc_raw(total);
    if (p)
        memset(p, 0, ((size_t*) p)[-2]);
    return p;
}

static void* shim_realloc(void* p, size_t n) {
    if (!p) return alloc_raw(n);
    if (!in_heap(p)) return alloc_raw(n);
    size_t old = ((size_t*) p)[-2];
    if (old >= n)
        return p;
    void* q = alloc_raw(n);
    if (q)
        memcpy(q, p, old);
    shim_free(p);
    return q;
}

static size_t shim_malloc_size(void* p) {
    if (!p || !in_heap(p)) return 0;
    return ((size_t*) p)[-2];
}
static size_t shim_malloc_good_size(size_t n) {
    if (recycle_enabled() && n <= SMALL_MAX) {
        int c = small_class_for_size(n);
        return small_class_size(c);
    }
    return (n + 15) & ~(size_t) 15;
}

static void* shim_default_zone(void) { return g_zone; }
static void* shim_zone_malloc(void* z, size_t n) { (void) z; return alloc_raw(n); }
static void* shim_zone_calloc(void* z, size_t n, size_t m) { (void) z; return shim_calloc(n, m); }
static void* shim_zone_realloc(void* z, void* p, size_t n) { (void) z; return shim_realloc(p, n); }
static void  shim_zone_free(void* z, void* p) { (void) z; shim_free(p); }
static size_t shim_zone_size(void* z, const void* p) { (void) z; return shim_malloc_size((void*) p); }
static void  shim_zone_register(void* z) { (void) z; }
static void  shim_zone_unregister(void* z) { (void) z; }

static int shim_posix_memalign(void** out, size_t align, size_t n) {
    void* p = (align <= 16) ? alloc_raw(n) : bump(n, align);
    if (!p) return 12; // ENOMEM
    *out = p;
    return 0;
}

static void* shim_aligned_alloc(size_t align, size_t n) {
    return (align <= 16) ? alloc_raw(n) : bump(n, align);
}
static void* shim_valloc(size_t n) { return bump(n, 0x1000); }
static void* shim_zone_memalign(void* z, size_t align, size_t n) {
    (void) z;
    return (align <= 16) ? alloc_raw(n) : bump(n, align);
}
// libmalloc's malloc_zone_memalign dispatches through zone->memalign (offset
// 0x70). Some zone instances (and SpringBoard's early allocations) still have
// a null slot there, which crashes at pc=0. Replace the function itself so no
// caller can dispatch through a null zone method.
static void* shim_malloc_zone_memalign(void* z, size_t align, size_t n) { (void) z; return bump(n, align); }
static void* shim_zone_valloc(void* z, size_t n) { (void) z; return bump(n, 0x1000); }

// Darling's cache libsystem_malloc can hold zones whose zone_name field (+0x48)
// is NULL. MTLCompilerService's ProbGuard check calls malloc_get_zone_name() on
// every zone in malloc_zones[0..malloc_num_zones) and passes the result to
// strncmp(..., "ProbGuardMallocZone", 20) without a NULL test, so a single
// unnamed zone crashes the compiler service in libsystem_platform/strncmp
// (fault=0) before it can serve any shader request. Never return NULL here.
static const char* shim_zone_get_name(void* z) {
    static const char unnamed[] = "SimuWebUnnamedZone";
    if (!z || !page_mapped((uintptr_t) z))
        return unnamed;
    const char* n = *(const char* const*) ((char*) z + 0x48);
    if (!n || !page_mapped((uintptr_t) n))
        return unnamed;
    return n;
}

__attribute__((visibility("default"))) void darling_sim_mallocshim_install(void);



static void* reinstall_handlers_thread(void* arg) {
    (void) arg;
    static const char started[] = "MALLOCSHIM-REINSTALL-THREAD\n";
    write(2, started, sizeof(started) - 1);
    for (;;) {
        if (!g_fatal_seen)
            install_crash_handlers();
        usleep(20000);
    }
    return NULL;
}

static void* sampler_thread(void* arg) {
    (void) arg;
    uintptr_t last_pc = 0;
    int same = 0;
    int printed = 0;
    int stuck_prints = 0;
    for (;;) {
        usleep(2000000);
        arm_thread_state64_t st;
        mach_msg_type_number_t cnt = ARM_THREAD_STATE64_COUNT;
        kern_return_t kr = thread_get_state(g_sample_thread_port, ARM_THREAD_STATE64,
                                            (thread_state_t) &st, &cnt);
        if (printed < 10) {
            printed++;
            static const char p0[] = "MALLOCSHIM-SAMPLE kr=";
            write(2, p0, sizeof(p0) - 1); puthex((uintptr_t) kr);
            static const char p1[] = "MALLOCSHIM-SAMPLE pc=";
            write(2, p1, sizeof(p1) - 1); puthex((uintptr_t) st.__pc);
            static const char p2[] = "MALLOCSHIM-SAMPLE lr=";
            write(2, p2, sizeof(p2) - 1); puthex((uintptr_t) st.__lr);
            static const char p3[] = "MALLOCSHIM-SAMPLE sp=";
            write(2, p3, sizeof(p3) - 1); puthex((uintptr_t) st.__sp);
            static const char p4[] = "MALLOCSHIM-SAMPLE fp=";
            write(2, p4, sizeof(p4) - 1); puthex((uintptr_t) st.__fp);
        }
        if (st.__pc == last_pc)
            same++;
        else
            same = 0;
        last_pc = st.__pc;
        // 45 samples * 2 s = 90 s without any pc change: the sampled thread
        // is stuck. Walk its frame chain through mapped memory and log it so
        // the pending guest call can be identified offline.
        if (same == 45 && stuck_prints < 3) {
            stuck_prints++;
            static const char h[] = "MALLOCSHIM-STUCK pc=";
            write(2, h, sizeof(h) - 1); puthex((uintptr_t) st.__pc);
            static const char l[] = "MALLOCSHIM-STUCK lr=";
            write(2, l, sizeof(l) - 1); puthex((uintptr_t) st.__lr);
            uintptr_t fp = (uintptr_t) st.__fp;
            for (int i = 0; i < 40; i++) {
                if (fp < 0x1000 || (fp & 7) || !page_mapped(fp) ||
                    !page_mapped(fp + 8))
                    break;
                uintptr_t next = *(uintptr_t*) fp;
                uintptr_t lr = *((uintptr_t*) fp + 1);
                static const char f[] = "MALLOCSHIM-STUCK fp";
                write(2, f, sizeof(f) - 1);
                puthex((uintptr_t) i);
                puthex(lr);
                if (next <= fp)
                    break;
                fp = next;
            }
            static const char e[] = "MALLOCSHIM-STUCK-END\n";
            write(2, e, sizeof(e) - 1);
        }
    }
    return NULL;
}

__attribute__((constructor))
static void mallocshim_ctor(void) {
    // Patch our own LDAPR instructions (kwemu traps on them) before any
    // hot allocator path can execute; in_heap is also built no-rcpc.
    {
        uint32_t imgs = _dyld_image_count();
        for (uint32_t i = 0; i < imgs; i++) {
            const char* nm = _dyld_get_image_name(i);
            if (nm && str_contains(nm, "mallocshim.dylib")) {
                const struct mach_header* ih = _dyld_get_image_header(i);
                if (ih) patch_ldapr_image((uintptr_t) ih);
                break;
            }
        }
    }
    install_crash_handlers();
    static const char msg[] = "MALLOCSHIM-CTOR\n";
    write(2, msg, sizeof(msg) - 1);
    static const char ppfx[] = "MALLOCSHIM-CTOR-PID ";
    write(2, ppfx, sizeof(ppfx) - 1);
    puthex((uintptr_t) getpid());
    darling_sim_mallocshim_install();
    if (getenv("SIMUWEB_WATCHDOG") != NULL) {
        pthread_t th;
        int rc = pthread_create(&th, NULL, reinstall_handlers_thread, NULL);
        static const char rp[] = "MALLOCSHIM-PTHREAD-RC ";
        write(2, rp, sizeof(rp) - 1);
        puthex((uintptr_t) rc);
    }
    if (getenv("SIMUWEB_PCSAMPLE") != NULL) {
        g_sample_thread_port = pthread_mach_thread_np(pthread_self());
        pthread_t st;
        int rc = pthread_create(&st, NULL, sampler_thread, NULL);
        static const char sp[] = "MALLOCSHIM-SAMPLE-THREAD ";
        write(2, sp, sizeof(sp) - 1);
        puthex((uintptr_t) rc);
    }
}

typedef void (*libkernel_init_fn)(void*, const char**, const char**, const void*);
extern void __libkernel_init(void*, const char**, const char**, const void*);

static void patch_abs(uintptr_t addr, void* fn);
static void install_crash_handlers(void);
static void patch_load_ptr(uintptr_t addr, uintptr_t page, unsigned off);
static uintptr_t find_cache_image_base(const char* suffix);
static uintptr_t g_gap_zone_page;

static void puthex(uintptr_t v) {
    static const char hex[] = "0123456789abcdef";
    char b[19];
    b[0] = '0'; b[1] = 'x';
    for (int i = 0; i < 16; i++)
        b[2 + i] = hex[(v >> (60 - 4 * i)) & 0xf];
    b[18] = '\n';
    write(2, b, sizeof(b));
}

static int starts_with(const char* s, const char* prefix) {
    while (*prefix) {
        if (*s++ != *prefix++)
            return 0;
    }
    return 1;
}

// The apple vector passed to __libkernel_init carries mldr's
// darling_tsd_slot_offset=<hex>; it names the ELF TLS slot that holds the
// Darwin TSD base. Return 0 when absent or malformed.
static uintptr_t apple_tsd_slot(const char** apple) {
    static const char key[] = "darling_tsd_slot_offset=";
    if (!apple)
        return 0;
    for (; *apple; apple++) {
        const char* s = *apple;
        if (!starts_with(s, key))
            continue;
        s += sizeof(key) - 1;
        uintptr_t v = 0;
        int digits = 0;
        for (;; s++) {
            int d;
            if (*s >= '0' && *s <= '9') d = *s - '0';
            else if (*s >= 'a' && *s <= 'f') d = *s - 'a' + 10;
            else if (*s >= 'A' && *s <= 'F') d = *s - 'A' + 10;
            else break;
            v = (v << 4) | (unsigned) d;
            digits++;
        }
        if (digits >= 2 && digits <= 16)
            return v;
    }
    return 0;
}

// A zero TSD page lets dyld's early lock assertions read zeroes instead of
// faulting before pthread installs the real Darwin TSD base.
static char g_tsd_zero_page[4096] __attribute__((aligned(4096)));

#define MRS_TPIDRRO_EL0 0xd53bd060u
#define MRS_TPIDR_EL0   0xd53bd040u
#define MRS_MASK        0xffffffe0u
#define AND_CLEAR_LOW3  0x927db000u
#define AND_CLEAR_LOW3_ALT 0x927df000u
#define AND_MASK        0xfffffc00u
#define LDR_X_UOFFSET   0xf9400000u

static int mldr_tsd_pair(uint32_t a, uint32_t b, uint32_t* rt) {
    if ((a & MRS_MASK) != MRS_TPIDRRO_EL0)
        return 0;
    uint32_t r = a & 0x1f;
    if (r == 31)
        return 0;
    if ((b & AND_MASK) != AND_CLEAR_LOW3 && (b & AND_MASK) != AND_CLEAR_LOW3_ALT)
        return 0;
    if ((b & 0x1f) != r || ((b >> 5) & 0x1f) != r)
        return 0;
    *rt = r;
    return 1;
}

// Rewrite every "mrs Xt, TPIDRRO_EL0; and Xt, Xt, #~7" pair in the image's
// instruction sections to read the native TLS slot instead. This mirrors
// mldr's loader rewrite, which did not reach the dyld_sim copy that dyld
// actually executes.
static size_t rewrite_image_tsd(uintptr_t base, uintptr_t slot) {
    if (slot < 16 || slot > 32760 || (slot & 7))
        return 0;
    struct mach_header_64* mh = (struct mach_header_64*) base;
    static const char hpfx[] = "MALLOCSHIM-HDR ";
    write(2, hpfx, sizeof(hpfx) - 1);
    puthex(((uintptr_t) mh->filetype << 32) | mh->ncmds);
    if (mh->magic != MH_MAGIC_64 || mh->cputype != CPU_TYPE_ARM64)
        return 0;
    if (mh->filetype != MH_DYLINKER && mh->filetype != MH_DYLIB)
        return 0;

    size_t rewritten = 0;
    uint8_t* lc = (uint8_t*) (mh + 1);
    for (uint32_t i = 0; i < mh->ncmds; i++) {
        struct load_command* cmd = (struct load_command*) lc;
        if (cmd->cmd == LC_SEGMENT_64) {
            struct segment_command_64* seg = (struct segment_command_64*) cmd;
            if (starts_with(seg->segname, "__TEXT")) {
                static const char gpfx[] = "MALLOCSHIM-TEXTSEG ";
                write(2, gpfx, sizeof(gpfx) - 1);
                puthex(((uintptr_t) seg->nsects << 32) | (mh->filetype & 0xffff));
                struct section_64* sect = (struct section_64*) (seg + 1);
                for (uint32_t j = 0; j < seg->nsects; j++, sect++) {
                    if (!(sect->flags & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS)))
                        continue;
                    if (sect->addr < seg->vmaddr)
                        continue;
                    uintptr_t addr = base + (uintptr_t) (sect->addr - seg->vmaddr);
                    size_t count = (size_t) (sect->size / sizeof(uint32_t));
                    if (count == 0 || count > (1u << 22))
                        continue;
                    uintptr_t first = addr & ~(uintptr_t) 0xfff;
                    uintptr_t end = (addr + count * 4 + 0xfff) & ~(uintptr_t) 0xfff;
                    if (mprotect((void*) first, end - first, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
                        static const char fail[] = "MALLOCSHIM-REWRITE-MPROTECT-FAIL\n";
                        write(2, fail, sizeof(fail) - 1);
                        continue;
                    }
                    uint32_t* insns = (uint32_t*) addr;
                    for (size_t k = 0; k + 1 < count; k++) {
                        uint32_t rt;
                        if (!mldr_tsd_pair(insns[k], insns[k + 1], &rt))
                            continue;
                        insns[k] = MRS_TPIDR_EL0 | rt;
                        insns[k + 1] = LDR_X_UOFFSET |
                                       (uint32_t) ((slot / 8) << 10) |
                                       (rt << 5) | rt;
                        static const char apfx[] = "MALLOCSHIM-REWROTE ";
                        write(2, apfx, sizeof(apfx) - 1);
                        puthex((uintptr_t) &insns[k]);
                        rewritten++;
                        k++;
                    }
                    __builtin___clear_cache((char*) addr, (char*) (addr + count * 4));
                    mprotect((void*) first, end - first, PROT_READ | PROT_EXEC);
                }
            }
        }
        if (cmd->cmdsize == 0)
            break;
        lc += cmd->cmdsize;
    }
    return rewritten;
}

static int page_mapped(uintptr_t addr) {
    char vec = 0;
    return mincore((void*) (addr & ~(uintptr_t) 0xfff), 0x1000, &vec) == 0;
}

// ---- crash record channel -------------------------------------------------
// The in-process SIGSEGV handler cannot always write to fd 2: writes are
// dserver RPCs and fail (silently) on threads that have no RPC socket yet.
// A dead daemon then leaves no record at all. Store the record in a
// MAP_SHARED tmpfs page instead: it is a plain memory store from any thread
// and survives process death, so the host can read it after a crash.
struct shim_crash_record {
    uint64_t magic;
    uint64_t seq;
    uint32_t kind;   // 1 = signal, 2 = brk trap skipped
    uint32_t sig;
    uint32_t pid;
    uint32_t tid;
    uint64_t pc, lr, sp, fp, fault;
    uint64_t x[31];
};

#define SHIM_CRASH_MAGIC 0x534d574243520001ULL
static struct shim_crash_record* g_crash_rec;

static void shim_crash_record_init(void) {
    if (g_crash_rec)
        return;
    char path[128];
    // The crash page must outlive the process. /dev/shm is per-process in this
    // environment, so prefer the host-shared work mount; keep /dev/shm as a
    // fallback for runs without it.
    snprintf(path, sizeof path, "/work/sb-snap/cm-crash.%d.bin", (int) getpid());
    int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        snprintf(path, sizeof path, "/dev/shm/cm-crash.%d.bin", (int) getpid());
        fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    }
    if (fd < 0)
        return;
    if (ftruncate(fd, 4096) == 0) {
        void* p = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        if (p != MAP_FAILED)
            g_crash_rec = (struct shim_crash_record*) p;
    }
    close(fd); // the mapping keeps the page alive
}

static void shim_crash_store(int kind, int sig, ucontext_t* uc, uintptr_t fault) {
    struct shim_crash_record* r = g_crash_rec;
    if (!r)
        return;
    uint64_t* p = (uint64_t*) r;
    for (size_t i = 0; i < sizeof(*r) / sizeof(uint64_t); i++)
        p[i] = 0;
    r->magic = SHIM_CRASH_MAGIC;
    r->kind = (uint32_t) kind;
    r->sig = (uint32_t) sig;
    r->pid = (uint32_t) getpid();
    r->pc = (uint64_t) uc->uc_mcontext->__ss.__pc;
    r->lr = (uint64_t) uc->uc_mcontext->__ss.__lr;
    r->sp = (uint64_t) uc->uc_mcontext->__ss.__sp;
    r->fp = (uint64_t) uc->uc_mcontext->__ss.__fp;
    r->fault = (uint64_t) fault;
    for (int i = 0; i < 29; i++)
        r->x[i] = (uint64_t) uc->uc_mcontext->__ss.__x[i];
    __sync_synchronize();
    r->seq++;
}

static uint64_t tbi_mask(uint64_t addr) {
    // ARM64 TBI ignores bits 63..56 for data accesses.
    return addr & 0x00ffffffffffffffULL;
}

static uint64_t* tbi_xreg(ucontext_t* uc, unsigned r) {
    if (r == 31)
        return &uc->uc_mcontext->__ss.__sp;
    return &uc->uc_mcontext->__ss.__x[r];
}

static float fp16_to_float(uint16_t h) {
    uint32_t sign = (uint32_t) (h & 0x8000u) << 16;
    uint32_t exp = (h >> 10) & 0x1fu;
    uint32_t mant = h & 0x3ffu;
    uint32_t bits;
    if (exp == 0) {
        if (mant == 0) {
            bits = sign;
        } else {
            exp = 1;
            while ((mant & 0x400u) == 0) {
                mant <<= 1;
                exp--;
            }
            mant &= 0x3ffu;
            bits = sign | ((exp + 112u) << 23) | (mant << 13);
        }
    } else if (exp == 0x1fu) {
        bits = sign | 0x7f800000u | (mant << 13);
    } else {
        bits = sign | ((exp + 112u) << 23) | (mant << 13);
    }
    float value;
    memcpy(&value, &bits, 4);
    return value;
}

static uint16_t float_to_fp16(float f) {
    uint32_t x;
    memcpy(&x, &f, 4);
    uint16_t sign = (uint16_t) ((x >> 16) & 0x8000u);
    uint32_t mag = x & 0x7fffffffu;
    if (mag >= 0x7f800000u) {
        if (mag == 0x7f800000u)
            return sign | 0x7c00u;
        uint16_t nan = (uint16_t) ((mag >> 13) & 0x3ffu);
        return (uint16_t) (sign | 0x7c00u | 0x0200u | (nan ? nan : 0x1u));
    }
    int exp = (int) ((mag >> 23) & 0xffu) - 127;
    uint32_t mant = mag & 0x7fffffu;
    if (exp > 15)
        return sign | 0x7c00u;
    if (exp >= -14) {
        uint32_t m = mant >> 13;
        uint32_t rem = mant & 0x1fffu;
        uint32_t he = (uint32_t) (exp + 15);
        if (rem > 0x1000u || (rem == 0x1000u && (m & 1u))) {
            m++;
            if (m == 0x400u) {
                m = 0;
                he++;
                if (he >= 31)
                    return sign | 0x7c00u;
            }
        }
        return (uint16_t) (sign | (he << 10) | m);
    }
    if (mag == 0)
        return sign;
    uint32_t sig = mant | 0x800000u;
    int shift = -exp - 1;
    if (shift >= 32)
        return sign;
    uint32_t units = sig >> shift;
    uint32_t rem = sig & ((1u << shift) - 1u);
    uint32_t half = 1u << (shift - 1);
    if (rem > half || (rem == half && (units & 1u)))
        units++;
    if (units >= 0x400u)
        return (uint16_t) (sign | 0x0400u);
    return (uint16_t) (sign | units);
}

static float float_from_u32(uint32_t bits) {
    float f;
    memcpy(&f, &bits, 4);
    return f;
}

static uint32_t u32_from_float(float f) {
    uint32_t bits;
    memcpy(&bits, &f, 4);
    return bits;
}

static uint16_t fp16_mul(uint16_t a, uint16_t b) {
    return float_to_fp16(fp16_to_float(a) * fp16_to_float(b));
}

static uint16_t fp16_div(uint16_t a, uint16_t b) {
    return float_to_fp16(fp16_to_float(a) / fp16_to_float(b));
}

static uint16_t fp16_add(uint16_t a, uint16_t b) {
    return float_to_fp16(fp16_to_float(a) + fp16_to_float(b));
}

static uint16_t fp16_sub(uint16_t a, uint16_t b) {
    return float_to_fp16(fp16_to_float(a) - fp16_to_float(b));
}

static uint16_t fp16_fma(uint16_t a, uint16_t b, uint16_t c) {
    double r = (double) fp16_to_float(a) * (double) fp16_to_float(b) +
               (double) fp16_to_float(c);
    return float_to_fp16((float) r);
}

static uint16_t fp16_maxnum(uint16_t a, uint16_t b) {
    float fa = fp16_to_float(a), fb = fp16_to_float(b);
    if (fa != fa)
        return b;
    if (fb != fb)
        return a;
    if (fa == 0.0f && fb == 0.0f)
        return (a & 0x8000u) ? b : a;
    return (fa > fb) ? a : b;
}

static uint16_t fp16_minnum(uint16_t a, uint16_t b) {
    float fa = fp16_to_float(a), fb = fp16_to_float(b);
    if (fa != fa)
        return b;
    if (fb != fb)
        return a;
    if (fa == 0.0f && fb == 0.0f)
        return (a & 0x8000u) ? a : b;
    return (fa < fb) ? a : b;
}

static void fp16_emul_note(const char* tag) {
    static int n;
    if (n++ < 120) {
        static const char p[] = "MALLOCSHIM-FP16-";
        write(2, p, sizeof(p) - 1);
        write(2, tag, strlen(tag));
        write(2, "-EMU\n", 5);
    }
}

static int cond_holds(uint32_t cpsr, unsigned cond) {
    int n = (cpsr >> 31) & 1, z = (cpsr >> 30) & 1;
    int c = (cpsr >> 29) & 1, v = (cpsr >> 28) & 1;
    switch (cond) {
    case 0: return z;
    case 1: return !z;
    case 2: return c;
    case 3: return !c;
    case 4: return n;
    case 5: return !n;
    case 6: return v;
    case 7: return !v;
    case 8: return c && !z;
    case 9: return !c || z;
    case 10: return n == v;
    case 11: return n != v;
    case 12: return !z && n == v;
    case 13: return z || n != v;
    default: return 1;
    }
}

// Emulate the common integer load/store forms when the only problem is a
// non-zero top byte (TBI). Returns 1 when the instruction was completed.
static int tbi_emulate(ucontext_t* uc, uintptr_t pc, uintptr_t fault) {
    uint32_t insn = *(uint32_t*) pc;
    unsigned rt = insn & 0x1f;
    unsigned rn = (insn >> 5) & 0x1f;
    uint64_t base = tbi_mask(*tbi_xreg(uc, rn));
    uint64_t val = 0;
    int is_load = 0, is_store = 0, width = 0, sign = 0;

    switch (insn & 0xffc00000u) {
    case 0xf9400000u: is_load = 1; width = 8; break;  // ldr x
    case 0xb9400000u: is_load = 1; width = 4; break;  // ldr w
    case 0x79400000u: is_load = 1; width = 2; break;  // ldrh
    case 0x39400000u: is_load = 1; width = 1; break;  // ldrb
    case 0xf9000000u: is_store = 1; width = 8; break; // str x
    case 0xb9000000u: is_store = 1; width = 4; break; // str w
    case 0x79000000u: is_store = 1; width = 2; break; // strh
    case 0x39000000u: is_store = 1; width = 1; break; // strb
    case 0xb9800000u: is_load = 1; width = 4; sign = 1; break; // ldrsw
    case 0x39800000u: is_load = 1; width = 1; sign = 1; break; // ldrsb x
    case 0x39c00000u: is_load = 1; width = 1; sign = 1; break; // ldrsb w
    case 0x79800000u: is_load = 1; width = 2; sign = 1; break; // ldrsh x
    case 0x79c00000u: is_load = 1; width = 2; sign = 1; break; // ldrsh w
    default: {
        // SIMD/FP pair loads and stores (and other forms) are not decoded
        // above. When the fault is only a TBI tag, mask the base register and
        // let the instruction retry instead of emulating its data movement.
        uint64_t raw = *tbi_xreg(uc, rn);
        uint64_t masked = tbi_mask(raw);
        if (masked != raw && fault && page_mapped(tbi_mask(fault))) {
            *tbi_xreg(uc, rn) = masked;
            static int retry_prints;
            if (retry_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-TBI-RETRY\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return 1;
        }
        return 0;
    }
    }

    unsigned scale = (width == 8) ? 3 : (width == 4) ? 2 : (width == 2) ? 1 : 0;
    uint64_t addr = base + (((insn >> 10) & 0xfff) << scale);
    // ARM TBI ignores bits 63:56 for data accesses; kwemu does not, so the
    // emulated access must strip the tag before touching the mapping.
    addr &= 0x00ffffffffffffffULL;
    if (!page_mapped(addr) || !page_mapped(addr + (uintptr_t) width - 1))
        return 0;
    (void) fault;

    if (is_store) {
        uint64_t src = *tbi_xreg(uc, rt);
        if (width == 8) memcpy((void*) addr, &src, 8);
        else if (width == 4) { uint32_t v = (uint32_t) src; memcpy((void*) addr, &v, 4); }
        else if (width == 2) { uint16_t v = (uint16_t) src; memcpy((void*) addr, &v, 2); }
        else { uint8_t v = (uint8_t) src; memcpy((void*) addr, &v, 1); }
    } else {
        if (width == 8) { uint64_t v; memcpy(&v, (void*) addr, 8); val = v; }
        else if (width == 4) { uint32_t v; memcpy(&v, (void*) addr, 4); val = sign ? (uint64_t)(int64_t)(int32_t) v : v; }
        else if (width == 2) { uint16_t v; memcpy(&v, (void*) addr, 2); val = sign ? (uint64_t)(int64_t)(int16_t) v : v; }
        else { uint8_t v; memcpy(&v, (void*) addr, 1); val = sign ? (uint64_t)(int64_t)(int8_t) v : v; }
        if (rt != 31)
            uc->uc_mcontext->__ss.__x[rt] = val;
    }
    uc->uc_mcontext->__ss.__pc = pc + 4;
    static int tbi_prints;
    if (tbi_prints++ < 5) {
        static const char msg[] = "MALLOCSHIM-TBI-EMU\n";
        write(2, msg, sizeof(msg) - 1);
    }
    return 1;
}

static void crash_handler(int sig, siginfo_t* si, void* ctx) {
    // A thread that has not checked in with dserver cannot write to fd 2:
    // the RPC fails silently and the crash leaves no dump. Give this thread
    // its RPC socket first; the raw crash store below is memory-only anyway.
    shim_host_socket_checkin();
    ucontext_t* uc = (ucontext_t*) ctx;
    uintptr_t pc = (uintptr_t) uc->uc_mcontext->__ss.__pc;

    // Persist the raw state first: fd-2 writes below go through dserver and
    // are lost on threads that have not checked in an RPC socket.
    shim_crash_store(1, sig, uc, (uintptr_t) si->si_addr);

    if (sig == SIGALRM) {
        static const char msg[] = "MALLOCSHIM-ALARM\n";
        write(2, msg, sizeof(msg) - 1);
    }

    // darlingserver delivers SIGABRT through dserver_rpc_explicit_pthread_kill
    // when an RPC thread is being torn down. Treating that as fatal kills
    // lsd/configd_sim/runningboardd/backboardd (and eventually launchd), which
    // removes the services SpringBoard needs. Swallow it; a genuine guest
    // abort() re-raises and still terminates.
    if (sig == SIGABRT) {
        // The FrontBoardServices assertion path unwinds its brk #0 stubs and
        // then calls abort(). Unwind the abort frame for SpringBoard so the
        // assertion caller continues instead of terminating the app. The
        // simulator's launchd also aborts during bootstrap; without this the
        // whole service graph is torn down and restarted.
        uintptr_t fp = (uintptr_t) uc->uc_mcontext->__ss.__fp;
        uintptr_t lr = (uintptr_t) uc->uc_mcontext->__ss.__lr;
        uintptr_t saved_fp = 0, saved_lr = 0;
        memcpy(&saved_fp, (void*) fp, 8);
        memcpy(&saved_lr, (void*) (fp + 8), 8);
        static int ab_prints;
        if (ab_prints++ < 12) {
            static const char msg[] = "MALLOCSHIM-ABORT-SITE ";
            write(2, msg, sizeof(msg) - 1);
            puthex(pc);
            puthex(lr);
            puthex(fp);
            puthex(saved_lr);
        }
        int unwind = g_exe_path[0] &&
            (str_contains(g_exe_path, "SpringBoard") ||
             str_contains(g_exe_path, "launchd_sim"));
        if (unwind && saved_lr > 0x1000) {
            uintptr_t v;
            memcpy(&v, (void*) (fp - 0x20), 8); uc->uc_mcontext->__ss.__x[22] = v;
            memcpy(&v, (void*) (fp - 0x18), 8); uc->uc_mcontext->__ss.__x[21] = v;
            memcpy(&v, (void*) (fp - 0x10), 8); uc->uc_mcontext->__ss.__x[20] = v;
            memcpy(&v, (void*) (fp - 0x08), 8); uc->uc_mcontext->__ss.__x[19] = v;
            uc->uc_mcontext->__ss.__sp = fp + 0x10;
            uc->uc_mcontext->__ss.__fp = saved_fp;
            uc->uc_mcontext->__ss.__pc = saved_lr;
            return;
        }
        static int aborts;
        if (aborts++ < 8) {
            static const char msg[] = "MALLOCSHIM-ABORT-IGNORE\n";
            write(2, msg, sizeof(msg) - 1);
        }
        return;
    }

    if (sig == SIGSEGV && ((uint64_t) si->si_addr >> 56) != 0 &&
        page_mapped((uintptr_t) pc)) {
        if (tbi_emulate(uc, pc, (uintptr_t) si->si_addr))
            return;
    }

    // A libsystem/libdispatch assertion ends with `brk #1` right after
    // abort()'s SIGABRT. We neutralize the abort (shim_abort / dserver skips
    // signal 6), so skip the trap too and let the assertion caller continue
    // instead of turning it into a SIGTRAP death.
    if (sig == SIGTRAP && pc) {
        uint32_t insn = *(uint32_t*) pc;
        if ((insn & 0xffe0001fu) == 0xd4200000u) {
            shim_crash_store(2, sig, uc, (uintptr_t) insn);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int nbrk;
            if (nbrk++ < 16) {
                static const char m[] = "MALLOCSHIM-BRK-SKIP pc=";
                write(2, m, sizeof(m) - 1);
                puthex(pc);
                static const char l[] = "MALLOCSHIM-BRK-SKIP lr=";
                write(2, l, sizeof(l) - 1);
                puthex((uintptr_t) uc->uc_mcontext->__ss.__lr);
            }
            return;
        }
    }

    // kwemu does not implement ARMv8.3 LDAPR/LDAPRB/H. Emulate the load in
    // the signal context (some cache images are sealed against mprotect) and
    // resume after the instruction.
    if (sig == SIGILL && pc) {
        uint32_t insn = *(uint32_t*) pc;
        // FMOV Hd, #imm (FP16 immediate)
        if ((insn & 0xffe01fe0u) == 0x1ee01000u) {
            unsigned rd = insn & 0x1f;
            uint32_t imm8 = (insn >> 13) & 0xffu;
            // Half-precision modified immediate: sign=b7, exponent=b6:b4
            // (encoded as 12..15 when b6=1, 16..19 when b6=0), fraction=
            // b3:b0 in the top four mantissa bits (low six bits are zero).
            // Verified against assembler output for 0.25..31.0 and -2.0.
            uint16_t sign = (imm8 & 0x80u) ? 0x8000u : 0;
            unsigned b6 = (imm8 >> 6) & 1u, b5 = (imm8 >> 5) & 1u, b4 = (imm8 >> 4) & 1u;
            uint16_t exp = (uint16_t) ((b6 ? 12u : 16u) + (b5 ? 2u : 0u) + (b4 ? 1u : 0u));
            uint16_t frac = (uint16_t) ((imm8 & 0x0fu) << 6);
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) (sign | (exp << 10) | frac);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fmov_prints;
            if (fmov_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FMOV16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FMOV Hd, Hn (FP16 register copy)
        if ((insn & 0xfffffc00u) == 0x1ee04000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            uint16_t h = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[rn];
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) h;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FMOV16-REG");
            return;
        }
        // FMOV Hd, Wn / FMOV Wd, Hn (FP16 <-> integer)
        if ((insn & 0xfffffc00u) == 0x1ee70000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            uint32_t value = (rn == 31) ? 0u
                : (uint32_t) uc->uc_mcontext->__ss.__x[rn];
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) (value & 0xffffu);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            return;
        }
        if ((insn & 0xfffffc00u) == 0x1ee60000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            if (rd != 31)
                uc->uc_mcontext->__ss.__x[rd] =
                    (uint32_t) (uint64_t) uc->uc_mcontext->__ns.__v[rn] & 0xffffu;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            return;
        }
        // SwiftUI uses FP16 compares; kwemu raises SIGILL for FCMP Hn,#0.0.
        if ((insn & 0xffe0fc1fu) == 0x1ee02008u) {
            unsigned hreg = (insn >> 5) & 0x1f;
            uint16_t h = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[hreg];
            uint16_t magnitude = h & 0x7fffu;
            uint32_t cpsr = uc->uc_mcontext->__ss.__cpsr & ~(0xfu << 28);
            if (magnitude > 0x7c00u) {
                cpsr |= (1u << 29) | (1u << 28); // unordered: C=1, V=1
            } else if (magnitude == 0) {
                cpsr |= (1u << 30) | (1u << 29); // equal: Z=1, C=1
            } else if (h & 0x8000u) {
                cpsr |= (1u << 31); // less: N=1
            } else {
                cpsr |= (1u << 29); // greater: C=1
            }
            uc->uc_mcontext->__ss.__cpsr = cpsr;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcmp_prints;
            if (fcmp_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCMP16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCMP Hn, Hm (register form; the #0.0 form above uses Rm=8)
        if ((insn & 0xffe0fc00u) == 0x1ee02000u) {
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = insn & 0x1f;
            uint16_t av = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[rn];
            uint16_t bv = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[rm];
            float a = fp16_to_float(av);
            float b = fp16_to_float(bv);
            uint32_t cpsr = uc->uc_mcontext->__ss.__cpsr & ~(0xfu << 28);
            if (a != a || b != b) {
                cpsr |= (1u << 29) | (1u << 28); // unordered
            } else if (a == b) {
                cpsr |= (1u << 30) | (1u << 29); // equal
            } else if (a < b) {
                cpsr |= (1u << 31); // less
            } else {
                cpsr |= (1u << 29); // greater
            }
            uc->uc_mcontext->__ss.__cpsr = cpsr;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcmp_reg_prints;
            if (fcmp_reg_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCMP16-REG-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCCMP Hn, Hm, #nzcv, cond (FP16 conditional compare)
        if ((insn & 0xffe00c00u) == 0x1ee00400u) {
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            unsigned cond = (insn >> 12) & 0xf;
            unsigned nzcv = insn & 0xf;
            uint32_t cpsr = uc->uc_mcontext->__ss.__cpsr;
            if (cond_holds(cpsr, cond)) {
                uint16_t av = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[rn];
                uint16_t bv = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[rm];
                float a = fp16_to_float(av);
                float b = fp16_to_float(bv);
                cpsr &= ~(0xfu << 28);
                if (a != a || b != b) {
                    cpsr |= (1u << 29) | (1u << 28);
                } else if (a == b) {
                    cpsr |= (1u << 30) | (1u << 29);
                } else if (a < b) {
                    cpsr |= (1u << 31);
                } else {
                    cpsr |= (1u << 29);
                }
            } else {
                cpsr = (cpsr & ~(0xfu << 28)) | ((nzcv & 0xfu) << 28);
            }
            uc->uc_mcontext->__ss.__cpsr = cpsr;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fccmp_prints;
            if (fccmp_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCCMP16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCSEL Hd, Hn, Hm, cond (FP16 conditional select)
        if ((insn & 0xffe00c00u) == 0x1ee00c00u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            unsigned cond = (insn >> 12) & 0xf;
            uint16_t value = (uint16_t) (uint64_t) uc->uc_mcontext->__ns.__v[
                cond_holds(uc->uc_mcontext->__ss.__cpsr, cond) ? rn : rm];
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) value;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcsel_prints;
            if (fcsel_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCSEL16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCMEQ Vd.4H/8H, Vn.4H/8H, Vm.4H/8H
        if ((insn & 0xbfe0fc00u) == 0x0e402400u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t b = uc->uc_mcontext->__ns.__v[rm];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                uint16_t bv = (uint16_t) (b >> (16 * lane));
                if (fp16_to_float(av) == fp16_to_float(bv))
                    out |= ((__uint128_t) 0xffffu) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcmeq_prints;
            if (fcmeq_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCMEQ16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCMGE Vd.4H/8H, Vn.4H/8H, Vm.4H/8H
        if ((insn & 0xbfe0fc00u) == 0x2e402400u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t b = uc->uc_mcontext->__ns.__v[rm];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                uint16_t bv = (uint16_t) (b >> (16 * lane));
                if (fp16_to_float(av) >= fp16_to_float(bv))
                    out |= ((__uint128_t) 0xffffu) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcmge_prints;
            if (fcmge_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCMGE16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FCMGT Vd.4H/8H, Vn.4H/8H, Vm.4H/8H
        if ((insn & 0xbfe0fc00u) == 0x2ec02400u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t b = uc->uc_mcontext->__ns.__v[rm];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                uint16_t bv = (uint16_t) (b >> (16 * lane));
                if (fp16_to_float(av) > fp16_to_float(bv))
                    out |= ((__uint128_t) 0xffffu) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fcmgt_prints;
            if (fcmgt_prints++ < 5) {
                static const char msg[] = "MALLOCSHIM-FCMGT16-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
        // FP16 vector/scalar arithmetic: RenderBox (icon rendering) uses the
        // full half-precision SIMD set, which kwemu raises SIGILL on.
        // FMLA/FMUL vector by element + scalar FMUL by element.
        uint32_t em = insn & 0xbfc0f400u;
        int scalar_elem = ((insn & 0xffc0f400u) == 0x5f009000u);
        if (em == 0x0f001000u || em == 0x0f009000u || scalar_elem) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0xf;
            unsigned idx = ((insn >> 20) & 3u) | (((insn >> 11) & 1u) << 2);
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t b = uc->uc_mcontext->__ns.__v[rm];
            uint16_t e = (uint16_t) (b >> (16 * idx));
            if (scalar_elem) {
                uint16_t av = (uint16_t) a;
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) fp16_mul(av, e);
                fp16_emul_note("FMULH-ELEM");
            } else {
                __uint128_t c = uc->uc_mcontext->__ns.__v[rd];
                int lanes = (insn & (1u << 30)) ? 8 : 4;
                int is_mul = (em == 0x0f009000u);
                __uint128_t out = 0;
                for (int lane = 0; lane < lanes; lane++) {
                    uint16_t av = (uint16_t) (a >> (16 * lane));
                    uint16_t r = is_mul ? fp16_mul(av, e)
                        : fp16_fma(av, e, (uint16_t) (c >> (16 * lane)));
                    out |= ((__uint128_t) r) << (16 * lane);
                }
                uc->uc_mcontext->__ns.__v[rd] = out;
                fp16_emul_note(is_mul ? "FMUL-ELEM" : "FMLA-ELEM");
            }
            uc->uc_mcontext->__ss.__pc = pc + 4;
            return;
        }
        // FADD/FSUB/FMLA/FMUL (vector, 4H/8H)
        uint32_t op3 = insn & 0xbfe0fc00u;
        if (op3 == 0x0e401400u || op3 == 0x0ec01400u ||
            op3 == 0x0e400c00u || op3 == 0x2e401c00u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t b = uc->uc_mcontext->__ns.__v[rm];
            __uint128_t c = uc->uc_mcontext->__ns.__v[rd];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                uint16_t bv = (uint16_t) (b >> (16 * lane));
                uint16_t cv = (uint16_t) (c >> (16 * lane));
                uint16_t r;
                if (op3 == 0x0e401400u)
                    r = fp16_add(av, bv);
                else if (op3 == 0x0ec01400u)
                    r = fp16_sub(av, bv);
                else if (op3 == 0x0e400c00u)
                    r = fp16_fma(av, bv, cv);
                else
                    r = fp16_mul(av, bv);
                out |= ((__uint128_t) r) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("VEC");
            return;
        }
        uint32_t opf = insn & 0xbffffc00u;
        // FCMEQ/FCMLT vector with #0.0 (the #0 form has fixed bits 20:16)
        if (opf == 0x0ef8d800u || opf == 0x0ef8e800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            int is_lt = (opf == 0x0ef8e800u);
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                int hit = is_lt ? (fp16_to_float(av) < 0.0f)
                                : ((av & 0x7fffu) == 0);
                if (hit)
                    out |= ((__uint128_t) 0xffffu) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note(is_lt ? "FCMLT-Z" : "FCMEQ-Z");
            return;
        }
        // FNEG (vector 4H/8H)
        if (opf == 0x2ef8f800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            int lanes = (insn & (1u << 30)) ? 8 : 4;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t out = 0;
            for (int lane = 0; lane < lanes; lane++) {
                uint16_t av = (uint16_t) (a >> (16 * lane));
                out |= ((__uint128_t) (uint16_t) (av ^ 0x8000u)) << (16 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FNEG");
            return;
        }
        // FCVTL/FCVTL2 (4H -> 4S)
        if (opf == 0x0e217800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            int upper = (insn >> 30) & 1;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t out = 0;
            for (int lane = 0; lane < 4; lane++) {
                uint16_t h = (uint16_t) (a >> (16 * (lane + (upper ? 4 : 0))));
                uint32_t bits = u32_from_float(fp16_to_float(h));
                out |= ((__uint128_t) bits) << (32 * lane);
            }
            uc->uc_mcontext->__ns.__v[rd] = out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FCVTL");
            return;
        }
        // FCVTN/FCVTN2 (4S -> 4H, upper half for 2)
        if (opf == 0x0e216800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            int upper = (insn >> 30) & 1;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            __uint128_t old = uc->uc_mcontext->__ns.__v[rd];
            uint64_t out = 0;
            for (int lane = 0; lane < 4; lane++) {
                uint32_t bits = (uint32_t) (a >> (32 * lane));
                uint16_t h = float_to_fp16(float_from_u32(bits));
                out |= ((uint64_t) h) << (16 * lane);
            }
            if (upper)
                uc->uc_mcontext->__ns.__v[rd] =
                    (old & (__uint128_t) 0xffffffffffffffffULL) | (((__uint128_t) out) << 64);
            else
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) out;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FCVTN");
            return;
        }
        // Scalar FP16 two-source arithmetic
        uint32_t op2 = insn & 0xffe0fc00u;
        if (op2 == 0x1ee00800u || op2 == 0x1ee01800u || op2 == 0x1ee02800u ||
            op2 == 0x1ee03800u || op2 == 0x1ee04800u || op2 == 0x1ee05800u ||
            op2 == 0x1ee06800u || op2 == 0x1ee07800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            uint16_t a = (uint16_t) uc->uc_mcontext->__ns.__v[rn];
            uint16_t b = (uint16_t) uc->uc_mcontext->__ns.__v[rm];
            uint16_t r;
            if (op2 == 0x1ee00800u)
                r = fp16_mul(a, b);
            else if (op2 == 0x1ee01800u)
                r = fp16_div(a, b);
            else if (op2 == 0x1ee02800u)
                r = fp16_add(a, b);
            else if (op2 == 0x1ee03800u)
                r = fp16_sub(a, b);
            else if (op2 == 0x1ee04800u || op2 == 0x1ee06800u)
                r = fp16_maxnum(a, b);
            else
                r = fp16_minnum(a, b);
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) r;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("S2");
            return;
        }
        // Scalar FP16 FNEG/FABS, FCVT conversions, FADDP
        uint32_t opx = insn & 0xfffffc00u;
        if (opx == 0x1ee14000u || opx == 0x1ee0c000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            uint16_t h = (uint16_t) uc->uc_mcontext->__ns.__v[rn];
            if (opx == 0x1ee14000u)
                h ^= 0x8000u;
            else
                h &= 0x7fffu;
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) h;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note(opx == 0x1ee14000u ? "FNEGH" : "FABSH");
            return;
        }
        if (opx == 0x1e23c000u || opx == 0x1e63c000u ||
            opx == 0x1ee24000u || opx == 0x1ee2c000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            if (opx == 0x1e23c000u) {
                float f = float_from_u32((uint32_t) a);
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) float_to_fp16(f);
            } else if (opx == 0x1e63c000u) {
                uint64_t bits = (uint64_t) a;
                double d;
                memcpy(&d, &bits, 8);
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) float_to_fp16((float) d);
            } else if (opx == 0x1ee24000u) {
                uint16_t h = (uint16_t) a;
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) u32_from_float(fp16_to_float(h));
            } else {
                uint16_t h = (uint16_t) a;
                double d = (double) fp16_to_float(h);
                uint64_t bits;
                memcpy(&bits, &d, 8);
                uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) bits;
            }
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FCVT");
            return;
        }
        // Scalar FP16 integer conversions (UCVTF/SCVTF W/X -> H)
        if (opx == 0x1ee30000u || opx == 0x9ee30000u ||
            opx == 0x1ee20000u || opx == 0x9ee20000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            uint64_t v = (uint64_t) uc->uc_mcontext->__ss.__x[rn];
            int is64 = (opx >> 31) & 1;
            int is_signed = (opx == 0x9ee20000u || opx == 0x1ee20000u);
            double d;
            if (is_signed) {
                if (is64)
                    d = (double) (int64_t) v;
                else
                    d = (double) (int32_t) (uint32_t) v;
            } else {
                if (is64)
                    d = (double) v;
                else
                    d = (double) (uint32_t) v;
            }
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) float_to_fp16((float) d);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("CVTINT");
            return;
        }
        if (opx == 0x5e30d800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            __uint128_t a = uc->uc_mcontext->__ns.__v[rn];
            uint16_t r = fp16_add((uint16_t) a, (uint16_t) (a >> 16));
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) r;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FADDP");
            return;
        }
        // Scalar FP16 FMADD (3-source)
        if ((insn & 0xffe08000u) == 0x1fc00000u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned ra = (insn >> 10) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            uint16_t a = (uint16_t) uc->uc_mcontext->__ns.__v[rn];
            uint16_t b = (uint16_t) uc->uc_mcontext->__ns.__v[rm];
            uint16_t c = (uint16_t) uc->uc_mcontext->__ns.__v[ra];
            uc->uc_mcontext->__ns.__v[rd] = (__uint128_t) fp16_fma(a, b, c);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            fp16_emul_note("FMADDH");
            return;
        }
        uint32_t rt = insn & 0x1f;
        uint32_t rn = (insn >> 5) & 0x1f;
        uint64_t base = (rn == 31) ? (uint64_t) uc->uc_mcontext->__ss.__sp
                                   : (uint64_t) uc->uc_mcontext->__ss.__x[rn];
        uint64_t val = 0;
        int width = 0;
        if ((insn & 0xfffffc00u) == 0xf8bfc000u)
            width = 8;
        else if ((insn & 0xfffffc00u) == 0xb8bfc000u)
            width = 4;
        else if ((insn & 0xfffffc00u) == 0x78bfc000u)
            width = 2;
        else if ((insn & 0xfffffc00u) == 0x38bfc000u)
            width = 1;
        if (width) {
            static int ldapr_pc_prints;
            if (ldapr_pc_prints++ < 8) {
                static const char msg[] = "MALLOCSHIM-LDAPR-PC ";
                write(2, msg, sizeof(msg) - 1);
                puthex(pc);
            }
            if (width == 8) {
                uint64_t v; memcpy(&v, (void*) base, 8); val = v;
            } else if (width == 4) {
                uint32_t v; memcpy(&v, (void*) base, 4); val = v;
            } else if (width == 2) {
                uint16_t v; memcpy(&v, (void*) base, 2); val = v;
            } else {
                uint8_t v; memcpy(&v, (void*) base, 1); val = v;
            }
            __asm__ volatile("dmb ishld" ::: "memory");
            if (rt != 31)
                uc->uc_mcontext->__ss.__x[rt] = val;
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int ldapr_prints;
            if (ldapr_prints++ < 3) {
                static const char msg[] = "MALLOCSHIM-LDAPR-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
    }

    // kwemu lacks ARMv8.2 UDOT/SDOT (UIKitCore uses them). Emulate the
    // vector forms from the saved SIMD registers.
    if (sig == SIGILL && pc) {
        uint32_t insn = *(uint32_t*) pc;
        uint32_t base = insn & 0xbfe0fc00u;
        if (base == 0x2e809400u || base == 0x0e809400u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            unsigned rm = (insn >> 16) & 0x1f;
            int is_signed = (base == 0x0e809400u);
            int q = (insn >> 30) & 1;
            int lanes = q ? 4 : 2;
            uint8_t vn[16], vm[16];
            uint32_t vd[4];
            memcpy(vn, &uc->uc_mcontext->__ns.__v[rn], 16);
            memcpy(vm, &uc->uc_mcontext->__ns.__v[rm], 16);
            memcpy(vd, &uc->uc_mcontext->__ns.__v[rd], 16);
            for (int lane = 0; lane < lanes; lane++) {
                int32_t acc = (int32_t) vd[lane];
                for (int j = 0; j < 4; j++) {
                    int a = vn[lane * 4 + j];
                    int b = vm[lane * 4 + j];
                    if (is_signed) {
                        a = (int8_t) a;
                        b = (int8_t) b;
                    }
                    acc += a * b;
                }
                vd[lane] = (uint32_t) acc;
            }
            if (!q) {
                vd[2] = 0;
                vd[3] = 0;
            }
            memcpy(&uc->uc_mcontext->__ns.__v[rd], vd, 16);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int dot_prints;
            if (dot_prints++ < 3) {
                static const char msg[] = "MALLOCSHIM-DOT-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
    }

    // kwemu lacks FP16 Advanced SIMD. libFontParser uses FNEG.4H/8H;
    // flip the sign bit of each halfword lane.
    if (sig == SIGILL && pc) {
        uint32_t insn = *(uint32_t*) pc;
        uint32_t base = insn & 0xfffffc00u;
        if (base == 0x2ef8f800u || base == 0x6ef8f800u) {
            unsigned rd = insn & 0x1f;
            unsigned rn = (insn >> 5) & 0x1f;
            uint8_t v[16];
            memcpy(v, &uc->uc_mcontext->__ns.__v[rn], 16);
            int lanes = (base == 0x6ef8f800u) ? 8 : 4;
            for (int i = 0; i < lanes; i++)
                v[2 * i + 1] ^= 0x80;
            if (lanes == 4)
                memset(v + 8, 0, 8);
            memcpy(&uc->uc_mcontext->__ns.__v[rd], v, 16);
            uc->uc_mcontext->__ss.__pc = pc + 4;
            static int fneg_prints;
            if (fneg_prints++ < 3) {
                static const char msg[] = "MALLOCSHIM-FNEG-EMU\n";
                write(2, msg, sizeof(msg) - 1);
            }
            return;
        }
    }

    // FrontBoardServices 27.2 reaches its fatal trap at 0x1e2ab6440 after a
    // "noreturn" call at 0x1e2ab643c returns. That trap is a fall-through
    // (LR == 0x1e2ab6440), so patching the brk to `ret` self-loops. Unwind
    // the enclosing function's frame and return to its caller instead.
    if (sig == SIGTRAP &&
        (pc == 0x1e2ab6440ULL || pc == 0x1e2ab6390ULL ||
         pc == 0x1e2ab62e0ULL || pc == 0x1e2ab60f4ULL)) {
        uintptr_t fp = (uintptr_t) uc->uc_mcontext->__ss.__fp;
        uintptr_t saved_fp = 0, saved_lr = 0;
        memcpy(&saved_fp, (void*) fp, 8);
        memcpy(&saved_lr, (void*) (fp + 8), 8);
        // One-time diagnostic: dump the assert helper's arguments and the
        // caller chain so we can identify the failing precondition.
        static int fbs_dbg;
        if (fbs_dbg++ < 2) {
            static const char tpc[] = "MALLOCSHIM-FBS-TRAP pc=";
            write(2, tpc, sizeof(tpc) - 1);
            puthex(pc);
            static const char targs[] = "MALLOCSHIM-FBS-ARGS";
            write(2, targs, sizeof(targs) - 1);
            puthex(uc->uc_mcontext->__ss.__x[19]);
            puthex(uc->uc_mcontext->__ss.__x[20]);
            puthex(uc->uc_mcontext->__ss.__x[21]);
            puthex(uc->uc_mcontext->__ss.__x[22]);
            uintptr_t f = fp;
            for (int i = 0; i < 8; i++) {
                uintptr_t nf = 0, lr = 0;
                if (f < 0x1000 || (f & 7))
                    break;
                memcpy(&nf, (void*) f, 8);
                memcpy(&lr, (void*) (f + 8), 8);
                static const char bt[] = "MALLOCSHIM-FBS-BT ";
                write(2, bt, sizeof(bt) - 1);
                puthex(lr);
                if (nf <= f || (nf - f) > 0x100000 || (nf & 7))
                    break;
                f = nf;
            }
        }
        if (saved_lr > 0x1000) {
            uintptr_t v;
            memcpy(&v, (void*) (fp - 0x20), 8); uc->uc_mcontext->__ss.__x[22] = v;
            memcpy(&v, (void*) (fp - 0x18), 8); uc->uc_mcontext->__ss.__x[21] = v;
            memcpy(&v, (void*) (fp - 0x10), 8); uc->uc_mcontext->__ss.__x[20] = v;
            memcpy(&v, (void*) (fp - 0x08), 8); uc->uc_mcontext->__ss.__x[19] = v;
            uc->uc_mcontext->__ss.__sp = fp + 0x10;
            uc->uc_mcontext->__ss.__fp = saved_fp;
            uc->uc_mcontext->__ss.__pc = saved_lr;
            static int fbs_prints;
            if (fbs_prints++ < 8) {
                static const char msg[] = "MALLOCSHIM-FBS-UNWIND ";
                write(2, msg, sizeof(msg) - 1);
                puthex(pc);
                puthex(saved_lr);
            }
            return;
        }
    }

    static const char pfx[] = "MALLOCSHIM-CRASH sig=";
    write(2, pfx, sizeof(pfx) - 1);
    puthex((uintptr_t) sig);
    if (pc && page_mapped(pc)) {
        static const char ipfx[] = "MALLOCSHIM-CRASH insn=";
        write(2, ipfx, sizeof(ipfx) - 1);
        puthex((uintptr_t) *(uint32_t*) pc);
    }
    static const char ppfx[] = "MALLOCSHIM-CRASH pc=";
    write(2, ppfx, sizeof(ppfx) - 1);
    puthex(pc);
    static const char lpfx[] = "MALLOCSHIM-CRASH lr=";
    write(2, lpfx, sizeof(lpfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__lr);
    static const char fppfx[] = "MALLOCSHIM-CRASH fp=";
    write(2, fppfx, sizeof(fppfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__fp);
    static const char sppfx[] = "MALLOCSHIM-CRASH sp=";
    write(2, sppfx, sizeof(sppfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__sp);
    static const char fpfx[] = "MALLOCSHIM-CRASH fault=";
    write(2, fpfx, sizeof(fpfx) - 1);
    puthex((uintptr_t) si->si_addr);
    for (int ri = 0; ri < 6; ri++) {
        static const char rpfx[] = "MALLOCSHIM-CRASH x";
        write(2, rpfx, sizeof(rpfx) - 1);
        char rb[3]; rb[0] = (char) ('0' + ri); rb[1] = '='; rb[2] = ' ';
        write(2, rb, 3);
        puthex((uintptr_t) uc->uc_mcontext->__ss.__x[ri]);
    }
    // Diagnostic: identify the receiver's isa/class for a null-method-list
    // objc_msgSend crash (BaseBoard defaults and friends).
    {
        static const char x16pfx[] = "MALLOCSHIM-CRASH x16=";
        write(2, x16pfx, sizeof(x16pfx) - 1);
        puthex((uintptr_t) uc->uc_mcontext->__ss.__x[16]);
        static const char x17pfx[] = "MALLOCSHIM-CRASH x17=";
        write(2, x17pfx, sizeof(x17pfx) - 1);
        puthex((uintptr_t) uc->uc_mcontext->__ss.__x[17]);
        uintptr_t recv = (uintptr_t) uc->uc_mcontext->__ss.__x[0];
        uintptr_t isa = 0;
        if (recv && page_mapped(recv))
            isa = *(uintptr_t*) recv;
        static const char isapfx[] = "MALLOCSHIM-CRASH x0isa=";
        write(2, isapfx, sizeof(isapfx) - 1);
        puthex(isa);
        static const char clspfx[] = "MALLOCSHIM-CRASH x0class=";
        write(2, clspfx, sizeof(clspfx) - 1);
        if (isa >= 0x1c0000000ULL && isa < 0x240000000ULL) {
            const char* name = class_getName((Class) isa);
            if (name)
                write(2, name, strlen(name));
        }
        write(2, "\n", 1);
        static const char x19pfx[] = "MALLOCSHIM-CRASH x19=";
        write(2, x19pfx, sizeof(x19pfx) - 1);
        uintptr_t x19 = (uintptr_t) uc->uc_mcontext->__ss.__x[19];
        puthex(x19);
        static const char x19cpfx[] = "MALLOCSHIM-CRASH x19class=";
        write(2, x19cpfx, sizeof(x19cpfx) - 1);
        if (x19 >= 0x1c0000000ULL && x19 < 0x240000000ULL) {
            const char* name19 = class_getName((Class) x19);
            if (name19)
                write(2, name19, strlen(name19));
        }
        static const char x25pfx[] = "MALLOCSHIM-CRASH x25=";
        write(2, x25pfx, sizeof(x25pfx) - 1);
        puthex((uintptr_t) uc->uc_mcontext->__ss.__x[25]);
        write(2, "\n", 1);
    }
    if (sig == SIGALRM)
        _exit(0);
    g_fatal_seen = 1;
    g_raw_unhandled = 1;
    // Let the kernel take the default action so the core records the real
    // fault. Returning re-executes the faulting instruction with SIG_DFL.
    struct sigaction dfl;
    memset(&dfl, 0, sizeof(dfl));
    dfl.sa_handler = SIG_DFL;
    sigemptyset(&dfl.sa_mask);
    sigaction(sig, &dfl, NULL);
    return;
}

// ---------------------------------------------------------------------------
// Direct Linux trap handler.
//
// Every SIGILL/SIGSEGV/SIGBUS/SIGTRAP currently starts in libsystem_kernel's
// Linux _sigexc_handler, which costs four synchronous darlingserver RPCs
// (interrupt_enter, thread_self_trap, sigprocess, interrupt_exit) before the
// Darwin signal handler even runs. Emulated instructions in QuartzCore (FP16)
// and GPUCompiler (LDAPR) execute in hot loops, so a single emulated
// instruction becomes a ~0.4 ms darlingserver round-trip and a trap storm that
// pins darlingserver's single RPC thread.
//
// Install our own Linux rt_sigaction handler for those four synchronous trap
// signals. It translates the Linux ucontext into the Darwin mcontext that
// crash_handler already understands, runs crash_handler locally, and copies
// the resulting machine state back into the Linux ucontext. Emulated
// instructions (FP16, LDAPR, UDOT, TBI, brk) then complete in-process with no
// RPCs. Unhandled faults restore the original _sigexc_handler and let the
// retried fault follow Darling's normal signal path.

struct raw_ksa {
    void* handler;
    unsigned long flags;
    void* restorer;
    unsigned long mask;
};

struct raw_trap_slot {
    int linux_sig;
    int darwin_sig;
    struct raw_ksa old;
    int have_old;
};

static struct raw_trap_slot g_raw_slots[4] = {
    { 4, 4, {0, 0, 0, 0}, 0 },   // SIGILL
    { 5, 5, {0, 0, 0, 0}, 0 },   // SIGTRAP
    { 7, 10, {0, 0, 0, 0}, 0 },  // Linux SIGBUS -> Darwin SIGBUS (10)
    { 11, 11, {0, 0, 0, 0}, 0 }, // SIGSEGV
};

static long raw_syscall4(long n, long a0, long a1, long a2, long a3) {
    register long x0 __asm__("x0") = a0;
    register long x1 __asm__("x1") = a1;
    register long x2 __asm__("x2") = a2;
    register long x3 __asm__("x3") = a3;
    register long x8 __asm__("x8") = n;
    __asm__ volatile("svc #0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x3), "r"(x8) : "memory");
    return x0;
}

static int raw_rt_sigaction(int sig, const struct raw_ksa* act, struct raw_ksa* old) {
    return (int) raw_syscall4(134, (long) sig, (long) act, (long) old, 8);
}

__attribute__((naked)) static void raw_sig_restorer(void) {
    __asm__ volatile("mov x8, #139\n svc #0\n");
}

static void raw_linux_uc_to_darwin(void* lv, struct __darwin_mcontext64* mc, uint32_t* fpsimd_off_out) {
    unsigned char* l = (unsigned char*) lv;
    memset(mc, 0, sizeof(*mc));
    uint64_t* x = (uint64_t*) (l + 0xb8);
    for (int i = 0; i < 29; i++)
        mc->__ss.__x[i] = x[i];
    mc->__ss.__fp = x[29];
    mc->__ss.__lr = x[30];
    mc->__ss.__sp = *(uint64_t*) (l + 0x1b0);
    mc->__ss.__pc = *(uint64_t*) (l + 0x1b8);
    mc->__ss.__cpsr = *(uint32_t*) (l + 0x1c0);
    mc->__es.__far = *(uint64_t*) (l + 0xb0);
    uint32_t off = 0x1d0;
    uint32_t fpsimd_off = 0;
    while (off + 8 <= 0x11c0) {
        uint32_t magic = *(uint32_t*) (l + off);
        uint32_t size = *(uint32_t*) (l + off + 4);
        if (!magic || !size)
            break;
        if (magic == 0x46508001u) { // FPSIMD_MAGIC
            if (size >= 0x210 && off + 0x210 <= 0x11c0) {
                mc->__ns.__fpsr = *(uint32_t*) (l + off + 8);
                mc->__ns.__fpcr = *(uint32_t*) (l + off + 0xc);
                memcpy(&mc->__ns.__v[0], l + off + 0x10, 0x200);
                fpsimd_off = off;
            }
            break;
        }
        off += size;
    }
    if (fpsimd_off_out)
        *fpsimd_off_out = fpsimd_off;
}

static void raw_darwin_mc_to_linux(struct __darwin_mcontext64* mc, void* lv, uint32_t fpsimd_off) {
    unsigned char* l = (unsigned char*) lv;
    uint64_t* x = (uint64_t*) (l + 0xb8);
    for (int i = 0; i < 29; i++)
        x[i] = mc->__ss.__x[i];
    x[29] = mc->__ss.__fp;
    x[30] = mc->__ss.__lr;
    *(uint64_t*) (l + 0x1b0) = mc->__ss.__sp;
    *(uint64_t*) (l + 0x1b8) = mc->__ss.__pc;
    *(uint32_t*) (l + 0x1c0) = mc->__ss.__cpsr;
    *(uint32_t*) (l + 0x1c4) = 0;
    if (fpsimd_off) {
        *(uint32_t*) (l + fpsimd_off + 8) = mc->__ns.__fpsr;
        *(uint32_t*) (l + fpsimd_off + 0xc) = mc->__ns.__fpcr;
        memcpy(l + fpsimd_off + 0x10, &mc->__ns.__v[0], 0x200);
    }
}

static void raw_trap_handler(int lsig, void* lsi, void* lucontext) {
    int slot = -1;
    for (int i = 0; i < 4; i++) {
        if (g_raw_slots[i].linux_sig == lsig) {
            slot = i;
            break;
        }
    }
    if (slot < 0)
        return;
    int dsig = g_raw_slots[slot].darwin_sig;
    struct __darwin_mcontext64 mc;
    uint32_t fpsimd_off = 0;
    raw_linux_uc_to_darwin(lucontext, &mc, &fpsimd_off);

    siginfo_t dinfo;
    memset(&dinfo, 0, sizeof(dinfo));
    dinfo.si_signo = dsig;
    uint64_t laddr = lsi ? *(uint64_t*) ((unsigned char*) lsi + 0x10) : 0;
    dinfo.si_addr = (void*) laddr;

    ucontext_t uc;
    memset(&uc, 0, sizeof(uc));
    uc.uc_mcsize = sizeof(mc);
    uc.uc_mcontext = &mc;

    g_raw_unhandled = 0;
    crash_handler(dsig, &dinfo, &uc);

    if (__atomic_load_n(&g_raw_unhandled, __ATOMIC_RELAXED)) {
        if (g_raw_slots[slot].have_old)
            raw_rt_sigaction(lsig, &g_raw_slots[slot].old, NULL);
        return;
    }
    raw_darwin_mc_to_linux(&mc, lucontext, fpsimd_off);
}

static void install_raw_trap_handlers(void) {
    for (int i = 0; i < 4; i++) {
        int lsig = g_raw_slots[i].linux_sig;
        struct raw_ksa cur;
        memset(&cur, 0, sizeof(cur));
        if (raw_rt_sigaction(lsig, NULL, &cur) != 0)
            continue;
        if (cur.handler != (void*) raw_trap_handler) {
            g_raw_slots[i].old = cur;
            g_raw_slots[i].have_old = 1;
        } else if (!g_raw_slots[i].have_old) {
            continue;
        }
        struct raw_ksa act = g_raw_slots[i].old;
        act.handler = (void*) raw_trap_handler;
        if (!act.restorer)
            act.restorer = (void*) raw_sig_restorer;
        act.flags |= 0x04000004UL; // SA_RESTORER | SA_SIGINFO
        raw_rt_sigaction(lsig, &act, NULL);
    }
}

static volatile int g_alarm_samples;
static volatile int g_alarm_stall_sample;

static void alarm_handler(int sig, siginfo_t* si, void* ctx) {
    (void) sig; (void) si;
    ucontext_t* uc = (ucontext_t*) ctx;
    static const char pfx[] = "MALLOCSHIM-SAMPLE pc=";
    write(2, pfx, sizeof(pfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__pc);
    static const char lpfx[] = "MALLOCSHIM-SAMPLE lr=";
    write(2, lpfx, sizeof(lpfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__lr);
    static const char spfx[] = "MALLOCSHIM-SAMPLE sp=";
    write(2, spfx, sizeof(spfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__sp);
    static const char fpfx[] = "MALLOCSHIM-SAMPLE fp=";
    write(2, fpfx, sizeof(fpfx) - 1);
    puthex((uintptr_t) uc->uc_mcontext->__ss.__fp);
    // SIMUWEB_STALLSAMPLE: keep sampling (a SpringBoard diagnostic, so a
    // translated-process stall still leaves a pc trail); SIMUWEB_SAMPLE keeps
    // the original one-shot 8-sample behavior.
    if (g_alarm_stall_sample) {
        if (++g_alarm_samples < 90)
            alarm(2);
        return;
    }
    if (++g_alarm_samples >= 8)
        _exit(0);
    alarm(2);
}

static void install_crash_handlers(void);

// Live SpringBoard path: IconServices cannot produce layer data without
// Metal, and libsimshim's ICRIconLayer hook calls the original method first,
// which can block in an XPC wait. When SIMUWEB_ICON_SOFT is set, replace the
// method with the flat-CGImage CALayer fallback and never call the original.
static IMP g_soft_icr_orig;
static int g_soft_icr_on = -1;

static int soft_icr_enabled(void) {
    if (g_soft_icr_on < 0) {
        const char* e = getenv("SIMUWEB_ICON_SOFT");
        // The guest environment is synthesized in build_environ and does not
        // carry the host's SIMUWEB_ICON_SOFT, so also enable the soft icon
        // path for SpringBoard itself. IconServices needs Metal; without this
        // SpringBoard blocks when it builds the first home-screen icon.
        g_soft_icr_on = (e && *e && *e != '0') ||
                        (g_exe_path[0] && str_contains(g_exe_path, "SpringBoard"));
    }
    return g_soft_icr_on;
}

static id soft_icr(id self, SEL sel) {
    if (!soft_icr_enabled())
        return ((id (*)(id, SEL)) g_soft_icr_orig)(self, sel);
    static int n;
    if (n++ < 3) {
        static const char msg[] = "MALLOCSHIM-ICON-SOFT\n";
        write(2, msg, sizeof(msg) - 1);
    }
    id image = ((id (*)(id, SEL)) objc_msgSend)(self, sel_registerName("CGImage"));
    Class ca = objc_getClass("CALayer");
    if (!image || !ca)
        return nil;
    Class tx = objc_getClass("CATransaction");
    bool bg = !pthread_main_np() && tx;
    if (bg) {
        ((void (*)(Class, SEL)) objc_msgSend)(tx, sel_registerName("begin"));
        if (class_respondsToSelector(object_getClass((id) tx), sel_registerName("activateBackground:")))
            ((void (*)(Class, SEL, BOOL)) objc_msgSend)(tx, sel_registerName("activateBackground:"), YES);
    }
    id layer = ((id (*)(Class, SEL)) objc_msgSend)(ca, sel_registerName("layer"));
    ((void (*)(id, SEL, id)) objc_msgSend)(layer, sel_registerName("setContents:"), image);
    double scale = ((double (*)(id, SEL)) objc_msgSend)(self, sel_registerName("scale"));
    if (scale > 0)
        ((void (*)(id, SEL, double)) objc_msgSend)(layer, sel_registerName("setContentsScale:"), scale);
    if (bg)
        ((void (*)(Class, SEL)) objc_msgSend)(tx, sel_registerName("commit"));
    return layer;
}

static volatile int g_soft_icr_installed;

static void soft_icr_added(const struct mach_header* mh, intptr_t slide) {
    (void) mh;
    (void) slide;
    Class c = objc_getClass("IFConcreteImage");
    Method m = c ? class_getInstanceMethod(c, sel_registerName("ICRIconLayer")) : NULL;
    if (!m)
        return;
    IMP cur = method_getImplementation(m);
    if (cur == (IMP) soft_icr) {
        g_soft_icr_installed = 1;
        return;
    }
    // libsimshim re-swizzles ICRIconLayer from ITS later initializer (it calls
    // the original first, which blocks in the IconServices XPC wait). Keep the
    // real original from the first install and take the slot back.
    IMP prev = method_setImplementation(m, (IMP) soft_icr);
    if (!g_soft_icr_orig)
        g_soft_icr_orig = prev;
    if (!g_soft_icr_installed) {
        g_soft_icr_installed = 1;
        static const char msg[] = "MALLOCSHIM-ICON-HOOK\n";
        write(2, msg, sizeof(msg) - 1);
    }
}

// libsimshim installs its ICRIconLayer hook lazily, long after the 5 s retry
// window (SpringBoard only realizes IFConcreteImage when it builds the first
// home-screen icon, minutes into boot). Keep re-asserting the soft hook.
__attribute__((target("no-lse,no-rcpc")))
static void* soft_icr_guard_thread(void* arg) {
    (void) arg;
    for (;;) {
        usleep(200000);
        soft_icr_added(NULL, 0);
        maybe_patch_new_images();
    }
    return NULL;
}

// The IFConcreteImage class may not be realized when the last constructor runs
// (libobjc's own initializers can still be pending), so retry for a few seconds
// on a small helper thread. Without this the soft ICRIconLayer hook silently
// never installs and SpringBoard's first icon call blocks in IconServices.
static void* soft_icr_retry_thread(void* arg) {
    (void) arg;
    for (int i = 0; i < 50 && !g_soft_icr_installed; i++) {
        usleep(100000);
        soft_icr_added(NULL, 0);
    }
    if (!g_soft_icr_installed) {
        static const char msg[] = "MALLOCSHIM-ICON-GIVEUP\n";
        write(2, msg, sizeof(msg) - 1);
    }
    return NULL;
}

// The shim is loaded after libsimshim, but that library can still install
// its own SIGSEGV/SIGTRAP handlers from a later initializer. Re-install ours
// from the last constructor so the TBI/LDAPR/UDOT emulation is what the guest
// finally runs (libsimshim's handler only logs and re-faults).
__attribute__((constructor(65535)))
static void shim_reinstall_handlers(void) {
    install_crash_handlers();
    patch_mtlsim_existing();
    __atomic_store_n(&g_last_image_count, (int) _dyld_image_count(), __ATOMIC_RELAXED);
    __atomic_store_n(&g_patch_watch_ready, 1, __ATOMIC_RELEASE);
    _dyld_register_func_for_add_image(patch_mtlsim_added);
    {
        int metal_late = g_exe_path[0] &&
            (str_contains(g_exe_path, "iconservicesagent") ||
             str_contains(g_exe_path, "backboardd"));
        if (metal_late) {
            pthread_t mt;
            if (pthread_create(&mt, NULL, mtlsim_poll_thread, NULL) == 0) {
                static const char mtm[] = "MALLOCSHIM-MTLSIM-POLL\n";
                write(2, mtm, sizeof(mtm) - 1);
            }
        }
    }
    if (soft_icr_enabled()) {
        soft_icr_added(NULL, 0);
        _dyld_register_func_for_add_image(soft_icr_added);
        if (!g_soft_icr_installed) {
            pthread_t th;
            pthread_create(&th, NULL, soft_icr_retry_thread, NULL);
        }
        pthread_t gt;
        int grc = pthread_create(&gt, NULL, soft_icr_guard_thread, NULL);
        shim_log_hex2("MALLOCSHIM-ICON-GUARDSPAWN", 1, (uintptr_t) (intptr_t) grc);
    }
}

static void install_crash_handlers(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = crash_handler;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGILL, &sa, NULL);
    sigaction(SIGSEGV, &sa, NULL);
    sigaction(SIGBUS, &sa, NULL);
    sigaction(SIGTRAP, &sa, NULL);
    // launchd_sim reports SIGABRT without a shim crash record; log its pc so
    // the abort site is identifiable, then let the default action run.
    sigaction(SIGABRT, &sa, NULL);
    struct sigaction ala;
    memset(&ala, 0, sizeof(ala));
    ala.sa_sigaction = alarm_handler;
    ala.sa_flags = SA_SIGINFO;
    sigemptyset(&ala.sa_mask);
    sigaction(SIGALRM, &ala, NULL);
    install_raw_trap_handlers();
}

extern char** environ;
static char** g_sim_environ;

static char*** shim_nsget_environ(void) {
    return &g_sim_environ;
}

// The simulator's libSystem never receives the guest environment, so getenv()
// sees NULL and libsystem_featureflags traps. Build an environment from the
// envp handed to __libkernel_init and point both environ and _NSGetEnviron at
// it. bump() is available because the malloc shim install has already run.
static void build_environ(const char** envp) {
    { static const char m[]="MALLOCSHIM-BUILD-START\n"; write(2,m,sizeof(m)-1); }
    size_t n = 0;
    if (envp) {
        while (envp[n])
            n++;
    }
    char** e = (char**) bump((n + 16) * sizeof(char*), 16);
    { static const char m[]="MALLOCSHIM-BUILD-BUMP\n"; write(2,m,sizeof(m)-1); }
    if (!e)
        return;
    size_t k = 0;
    int has_sqlite_zone = 0;
    for (size_t i = 0; i < n; i++) {
        e[k++] = (char*) envp[i];
        if (starts_with(envp[i], "SQLITE_MALLOC_ZONE="))
            has_sqlite_zone = 1;
    }
    // SQLite queries its selected zone's size callback directly. Use the same
    // zone for those queries and allocations redirected to the shim.
    if (!has_sqlite_zone)
        e[k++] = (char*) "SQLITE_MALLOC_ZONE=default";
    e[k++] = (char*) "SIMULATOR_ROOT=/Volumes/SystemRoot/runtime";
    e[k++] = (char*) "SIMULATOR_SHARED_RESOURCES_DIRECTORY=/Volumes/SystemRoot/runtime";
    e[k++] = (char*) "CFFIXED_USER_HOME=/Volumes/SystemRoot/work/home";
    e[k++] = (char*) "HOME=/Volumes/SystemRoot/work/home";
    e[k++] = (char*) "SIMULATOR_UDID=00000000-0000-0000-0000-000000000000";
    e[k++] = (char*) "SIMULATOR_DEVICE_NAME=SimuWeb";
    e[k++] = (char*) "SIMULATOR_HOST_HOME=/Volumes/SystemRoot/work/home";
    e[k++] = (char*) "executable_boothash=0000000000000000000000000000000000000000000000000000000000000000";
    // Carry the soft-icon fallback into every guest process: the host's
    // sim.env is not part of this synthesized environment, and without it
    // libsimshim's ICRIconLayer hook calls the original (blocking) method.
    e[k++] = (char*) "SIMUWEB_ICON_SOFT=1";
    e[k] = NULL;
    g_sim_environ = e;
    environ = e;
    // __NSGetEnviron loads its result from this GOT slot. Patch the slot
    // instead of the 16-byte function site, which would clobber the next
    // function's first instruction.
    // The cache's __DATA GOT page rejects mprotect, but its text page does
    // not. Map a writable page in a cache gap and redirect __NSGetEnviron to
    // load the environment pointer from there.
    uintptr_t page = 0x234001000ULL;
    void* m = mmap((void*) page, 0x1000, PROT_READ | PROT_WRITE,
                   MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    if (m == MAP_FAILED || (uintptr_t) m != page)
        page = 0;
    static const char mpx[] = "MALLOCSHIM-MAPPAGE ";
    write(2, mpx, sizeof(mpx) - 1);
    puthex(page);
    if (page) {
        *(uintptr_t*) page = (uintptr_t) &g_sim_environ;
        patch_load_ptr(0x1c8316640ULL, page, 0); // __NSGetEnviron
        uintptr_t got2 = (uintptr_t) ((char*** (*)(void)) 0x1c8316640ULL)();
        static const char npx[] = "MALLOCSHIM-NSE ";
        write(2, npx, sizeof(npx) - 1);
        puthex(got2);
    }
    static const char msg[] = "MALLOCSHIM-ENV\n";
    write(2, msg, sizeof(msg) - 1);
}

static int shim_libkernel_init_entered;

static const char* const g_boothash =
    "executable_boothash=0000000000000000000000000000000000000000000000000000000000000000";

// libmalloc's xzone reads executable_boothash from the apple vector with
// __simple_getenv. Copy the vector and append the boot argument.
static uintptr_t apple_hex(const char** apple, const char* key) {
    if (!apple) return 0;
    size_t kl = 0; while (key[kl]) kl++;
    for (; *apple; apple++) {
        const char* s = *apple;
        size_t i = 0;
        while (i < kl && s[i] == key[i]) i++;
        if (i != kl) continue;
        s += kl;
        uintptr_t v = 0; int digits = 0;
        for (;; s++) {
            int d;
            if (*s >= '0' && *s <= '9') d = *s - '0';
            else if (*s >= 'a' && *s <= 'f') d = *s - 'a' + 10;
            else if (*s >= 'A' && *s <= 'F') d = *s - 'A' + 10;
            else break;
            v = (v << 4) | (unsigned) d; digits++;
        }
        if (digits) return v;
    }
    return 0;
}

// The host libsystem_kernel (the one that implements fork) has its own
// _elfcalls. It is NULL in this launch path, so __darling_elf_postfork_child
// prints "elfcalls not found?" and aborts before launchd_sim can start. Point
// it at the elfcalls table named in the apple vector.
static uintptr_t find_cache_image_base(const char* suffix) {
    size_t m = 0;
    while (suffix[m]) m++;
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        const char* name = _dyld_get_image_name(i);
        if (!name) continue;
        size_t l = 0;
        while (name[l]) l++;
        if (l < m) continue;
        size_t k = 0;
        while (k < m && name[l - m + k] == suffix[k]) k++;
        if (k != m) continue;
        const struct mach_header* h = _dyld_get_image_header(i);
        if (h) return (uintptr_t) h;
    }
    return 0;
}

static void fix_host_elfcalls(const char** apple) {
    uintptr_t ec = apple_hex(apple, "elf_calls=");
    if (!ec) return;
    uintptr_t base = find_cache_image_base("/usr/lib/system/libsystem_kernel.dylib");
    static const char pfx[] = "MALLOCSHIM-HOST-ELF ";
    write(2, pfx, sizeof(pfx) - 1);
    puthex(base);
    if (base && base > 0x400000000ULL) {
        *(uintptr_t*) (base + 0xdc3a0) = ec;
        g_rpc_refresh = *(uintptr_t*) (ec + 0xd0);
        static const char ok[] = "MALLOCSHIM-HOST-ELF-SET\n";
        write(2, ok, sizeof(ok) - 1);
        static const char rp[] = "MALLOCSHIM-RPC-REFRESH ";
        write(2, rp, sizeof(rp) - 1);
        puthex(g_rpc_refresh);
        // Save the sigexc handler's ucontext pointer (x2) in the slot that
        // otherwise holds the caller's x20. The handler never returns on the
        // paths we are debugging, so losing that saved register is fine; the
        // core then records the original faulting ucontext at [x29-0x10].
        uintptr_t pc = base + 0x447c0;
        uintptr_t page = pc & ~(uintptr_t) 0xfff;
        if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) == 0) {
            ((uint32_t*) pc)[0] = 0xa9044fe2u; // stp x2, x19, [sp, #0x40]
            __builtin___clear_cache((char*) pc, (char*) pc + 4);
            mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
            static const char sp[] = "MALLOCSHIM-SIGEXC-UC-PATCH\n";
            write(2, sp, sizeof(sp) - 1);
        } else {
            static const char fe[] = "MALLOCSHIM-SIGEXC-PATCH-FAIL\n";
            write(2, fe, sizeof(fe) - 1);
        }
    }
}

static void remember_executable_path(const char** apple) {
    static const char key[] = "executable_path=";
    if (!apple || g_exe_path[0])
        return;
    for (; *apple; apple++) {
        if (!starts_with(*apple, key))
            continue;
        const char* path = *apple + sizeof(key) - 1;
        size_t len = 0;
        while (len < sizeof(g_exe_path) - 1 && path[len]) {
            g_exe_path[len] = path[len];
            len++;
        }
        g_exe_path[len] = '\0';
        return;
    }
}

static const char** augment_apple(const char** apple) {
    if (!apple)
        return apple;
    size_t n = 0;
    while (apple[n])
        n++;
    for (size_t i = 0; i < n; i++) {
        static const char pfx[] = "MALLOCSHIM-APPLE-ENTRY ";
        write(2, pfx, sizeof(pfx) - 1);
        const char* q = apple[i];
        for (int k = 0; q[k] && k < 120; k++)
            write(2, &q[k], 1);
        static const char nl[] = "\n";
        write(2, nl, 1);
    }
    // mldr reserves ten apple slots; the vector currently has five entries
    // plus a NULL. Write the boot argument into the reserved tail in place so
    // libSystem's stored apple pointer sees it.
    if (n + 2 <= 10) {
        ((const char**) apple)[n] = g_boothash;
        ((const char**) apple)[n + 1] = NULL;
        static const char msg[] = "MALLOCSHIM-APPLE-INPLACE\n";
        write(2, msg, sizeof(msg) - 1);
        return apple;
    }
    const char** out = (const char**) bump((n + 2) * sizeof(char*), 16);
    if (!out)
        return apple;
    for (size_t i = 0; i < n; i++)
        out[i] = apple[i];
    out[n] = g_boothash;
    out[n + 1] = NULL;
    static const char msg2[] = "MALLOCSHIM-APPLE-COPY\n";
    write(2, msg2, sizeof(msg2) - 1);
    return out;
}

static void shim_thread_checkin(void) {
    uintptr_t base = g_host_kernel_base;
    if (!base)
        return;
    uintptr_t tp;
    __asm__ volatile("mrs %0, tpidr_el0" : "=r"(tp));
    if (!tp)
        return;
    int* slot = (int*) (tp + 0x10);
    int oldfd = *slot;
    if (oldfd >= 3)
        return; // mldr already created and checked in this thread
    int fd = -1;
    if (g_rpc_refresh) {
        uintptr_t mldr = g_rpc_refresh - 0x78a4;
        int (*create)(void) = (int (*)(void)) (mldr + 0x3890);
        fd = create();
        if (fd >= 0)
            *slot = fd;
    }
    if (fd < 0)
        return;
    register long x0 __asm__("x0");
    register long x8 __asm__("x8") = 178;
    __asm__ volatile("svc #0" : "=r"(x0) : "r"(x8) : "memory");
    int tid = (int) x0;
    int (*checkin)(int, int, void*, int) =
        (int (*)(int, int, void*, int)) (base + 0x8d1b8);
    int rc = checkin(0, 0, 0, -1);
    static int n;
    if (n++ < 12) {
        static const char m[] = "MALLOCSHIM-THREAD-NEW tid=";
        write(2, m, sizeof(m) - 1);
        puthex((uintptr_t) tid);
        static const char o[] = "MALLOCSHIM-THREAD-NEW old=";
        write(2, o, sizeof(o) - 1);
        puthex((uintptr_t) oldfd);
        static const char f[] = "MALLOCSHIM-THREAD-NEW fd=";
        write(2, f, sizeof(f) - 1);
        puthex((uintptr_t) fd);
        static const char r[] = "MALLOCSHIM-THREAD-NEW rc=";
        write(2, r, sizeof(r) - 1);
        puthex((uintptr_t) rc);
    }
}

static void make_thread_tramp(uintptr_t page, uintptr_t target, uintptr_t resume,
                              uint32_t i0, uint32_t i1, uint32_t i2, uintptr_t checkin) {
    static const uint32_t prefix[22] = {
        0xa9bf07e0, 0xa9bf0fe2, 0xa9bf17e4, 0xa9bf1fe6,
        0xa9bf27e8, 0xa9bf2fea, 0xa9bf37ec, 0xa9bf3fee,
        0xa9bf47f0, 0xa9bf7bf2, 0x58000209, 0xd63f0120,
        0xa8c17bf2, 0xa8c147f0, 0xa8c13fee, 0xa8c137ec,
        0xa8c12fea, 0xa8c127e8, 0xa8c11fe6, 0xa8c117e4,
        0xa8c10fe2, 0xa8c107e0,
    };
    memcpy((void*) page, prefix, sizeof prefix);
    ((uint32_t*) page)[22] = i0;
    ((uint32_t*) page)[23] = i1;
    ((uint32_t*) page)[24] = i2;
    int64_t off = ((int64_t) resume - (int64_t) (page + 0x64)) >> 2;
    ((uint32_t*) page)[25] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    *(uintptr_t*) (page + 0x68) = checkin;
    __builtin___clear_cache((char*) page, (char*) page + 0x70);

    uintptr_t pg = target & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    off = ((int64_t) page - (int64_t) target) >> 2;
    *(uint32_t*) target = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) target, (char*) target + 4);
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
}

static int tid_seen(int tid) {
    static int seen[512];
    static int n;
    for (int i = 0; i < n; i++)
        if (seen[i] == tid) return 1;
    if (n < 512) seen[n++] = tid;
    return 0;
}

static void shim_thread_wq_checkin(void) {
    uintptr_t base = g_host_kernel_base;
    if (!base)
        return;
    register long x0 __asm__("x0");
    register long x8 __asm__("x8") = 178;
    __asm__ volatile("svc #0" : "=r"(x0) : "r"(x8) : "memory");
    int tid = (int) x0;
    if (tid_seen(tid)) return; // check in each workqueue tid once

    uintptr_t tp;
    __asm__ volatile("mrs %0, tpidr_el0" : "=r"(tp));
    int* slot = (int*) (tp + 0x10);
    int oldfd = *slot;
    int fd = -1;
    // mldr __mldr_create_rpc_socket: allocate a dedicated socket for this
    // thread instead of reusing the previous workqueue thread's stale slot.
    if (g_rpc_refresh) {
        uintptr_t mldr = g_rpc_refresh - 0x78a4;
        int (*create)(void) = (int (*)(void)) (mldr + 0x3890);
        fd = create();
        if (fd >= 0)
            *slot = fd;
    }
    int (*checkin)(int, int, void*, int) =
        (int (*)(int, int, void*, int)) (base + 0x8d1b8);
    int rc = checkin(0, 0, 0, -1);
    static int n;
    if (n++ < 12) {
        static const char m[] = "MALLOCSHIM-WQ-NEW tid=";
        write(2, m, sizeof(m) - 1);
        puthex((uintptr_t) tid);
        static const char o[] = "MALLOCSHIM-WQ-NEW old=";
        write(2, o, sizeof(o) - 1);
        puthex((uintptr_t) oldfd);
        static const char f[] = "MALLOCSHIM-WQ-NEW fd=";
        write(2, f, sizeof(f) - 1);
        puthex((uintptr_t) fd);
        static const char r[] = "MALLOCSHIM-WQ-NEW rc=";
        write(2, r, sizeof(r) - 1);
        puthex((uintptr_t) rc);
    }
}

struct shim_pctx { uintptr_t fn; uintptr_t arg; };
static struct shim_pctx g_pctx[1024];
static int g_pctx_n;
static volatile int g_pctx_lock;

static void* shim_make_ctx(uintptr_t fn, uintptr_t arg) {
    while (__atomic_test_and_set(&g_pctx_lock, __ATOMIC_ACQUIRE)) {}
    struct shim_pctx* c = 0;
    if (g_pctx_n < 1024) {
        c = &g_pctx[g_pctx_n++];
        c->fn = fn;
        c->arg = arg;
    }
    __atomic_clear(&g_pctx_lock, __ATOMIC_RELEASE);
    return c;
}

static void* shim_wrapped_start(void* p) {
    struct shim_pctx* c = (struct shim_pctx*) p;
    uintptr_t base = g_host_kernel_base;
    uintptr_t tp;
    __asm__ volatile("mrs %0, tpidr_el0" : "=r"(tp));
    if (base && tp) {
        int* slot = (int*) (tp + 0x10);
        if (*slot < 3 && g_rpc_refresh) {
            uintptr_t mldr = g_rpc_refresh - 0x78a4;
            int (*create)(void) = (int (*)(void)) (mldr + 0x3890);
            int fd = create();
            if (fd >= 0) {
                *slot = fd;
                int (*checkin)(int, int, void*, int) =
                    (int (*)(int, int, void*, int)) (base + 0x8d1b8);
                int rc = checkin(0, 0, 0, -1);
                register long t0 __asm__("x0");
                register long t8 __asm__("x8") = 178;
                __asm__ volatile("svc #0" : "=r"(t0) : "r"(t8) : "memory");
                static int n;
                if (n++ < 12) {
                    static const char m[] = "MALLOCSHIM-WRAP-NEW tid=";
                    write(2, m, sizeof(m) - 1);
                    puthex((uintptr_t) t0);
                    static const char f[] = "MALLOCSHIM-WRAP-NEW fd=";
                    write(2, f, sizeof(f) - 1);
                    puthex((uintptr_t) fd);
                    static const char r[] = "MALLOCSHIM-WRAP-NEW rc=";
                    write(2, r, sizeof(r) - 1);
                    puthex((uintptr_t) rc);
                    static const char s[] = "MALLOCSHIM-WRAP-NEW start=";
                    write(2, s, sizeof(s) - 1);
                    puthex(c ? c->fn : 0);
                }
            }
        }
    }
    if (!c)
        return 0;
    void* (*fn)(void*) = (void* (*)(void*)) c->fn;
    return fn((void*) c->arg);
}

static void install_pthread_create_wrap(uintptr_t base) {
    uintptr_t target = base + 0x6b7c; // __pthread_create
    if (*(uint32_t*) target != 0xd10203ffu)
        return;
    uintptr_t page = 0;
    for (uintptr_t cand = base + 0x620000; cand <= base + 0x7ff000; cand += 0x1000) {
        void* m = mmap((void*) cand, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
        if (m == (void*) cand) { page = cand; break; }
    }
    if (!page)
        return;
    static const uint32_t code[20] = {
        0xa9bf7bfd, 0xa9bf07e0, 0xa9bf0fe2, 0xa9bf17e4,
        0xaa0203e0, 0xaa0303e1, 0x58000149, 0xd63f0120,
        0xaa0003e3, 0x58000122, 0xa8c117e4, 0x910043ff,
        0xa8c107e0, 0xa8c17bfd, 0xd10203ff, 0xd503201f,
        0x00000000, 0x00000000, 0x00000000, 0x00000000,
    };
    memcpy((void*) page, code, sizeof code);
    int64_t off = ((int64_t) (base + 0x6b80) - (int64_t) (page + 0x3c)) >> 2;
    ((uint32_t*) page)[15] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    *(uintptr_t*) (page + 0x40) = (uintptr_t) shim_make_ctx;
    *(uintptr_t*) (page + 0x48) = (uintptr_t) shim_wrapped_start;
    __builtin___clear_cache((char*) page, (char*) page + sizeof code);

    uintptr_t pg = target & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    off = ((int64_t) page - (int64_t) target) >> 2;
    *(uint32_t*) target = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) target, (char*) target + 4);
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
    static const char m[] = "MALLOCSHIM-PTHREAD-WRAP-PATCH\n";
    write(2, m, sizeof(m) - 1);
}

static void install_pthread_start_refresh(uintptr_t checkin) {
    uintptr_t base = find_cache_image_base("/libsystem_pthread.dylib");
    if (!base || !checkin)
        return;
    uintptr_t page = 0;
    for (uintptr_t cand = base + 0x200000; cand <= base + 0x800000; cand += 0x100000) {
        void* m = mmap((void*) cand, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
        if (m == (void*) cand) { page = cand; break; }
    }
    if (!page)
        return;
    make_thread_tramp(page, base + 0x62f8, base + 0x6304,
                      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, checkin);

    // __pthread_wqthread reaches 0x81e4 after setup (or its skip path), when
    // the TSD exists. Check in there, then reproduce the original
    // tbnz w22,#0x17,0x821c with two out-of-range branches.
    static const uint32_t wq[27] = {
        0xa9bf07e0, 0xa9bf0fe2, 0xa9bf17e4, 0xa9bf1fe6,
        0xa9bf27e8, 0xa9bf2fea, 0xa9bf37ec, 0xa9bf3fee,
        0xa9bf47f0, 0xa9bf7bf2, 0x580001e9, 0xd63f0120,
        0xa8c17bf2, 0xa8c147f0, 0xa8c13fee, 0xa8c137ec,
        0xa8c12fea, 0xa8c127e8, 0xa8c11fe6, 0xa8c117e4,
        0xa8c10fe2, 0xa8c107e0, 0x36b80056, 0x14002087,
        0x1400207a, 0x9abcdef0, 0x12345678,
    };
    uintptr_t wqpage = page + 0x200;
    memcpy((void*) wqpage, wq, sizeof wq);
    int64_t woff = ((int64_t) (base + 0x821c) - (int64_t) (wqpage + 0x5c)) >> 2;
    ((uint32_t*) wqpage)[23] = 0x14000000u | ((uint32_t) woff & 0x03ffffffu);
    woff = ((int64_t) (base + 0x81e8) - (int64_t) (wqpage + 0x60)) >> 2;
    ((uint32_t*) wqpage)[24] = 0x14000000u | ((uint32_t) woff & 0x03ffffffu);
    *(uintptr_t*) (wqpage + 0x64) = (uintptr_t) shim_thread_wq_checkin;
    __builtin___clear_cache((char*) wqpage, (char*) wqpage + 0x6c);

    uintptr_t wcall = base + 0x81e4;
    uintptr_t wpg = wcall & ~(uintptr_t) 0xfff;
    if (mprotect((void*) wpg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) == 0) {
        woff = ((int64_t) wqpage - (int64_t) wcall) >> 2;
        *(uint32_t*) wcall = 0x14000000u | ((uint32_t) woff & 0x03ffffffu);
        __builtin___clear_cache((char*) wcall, (char*) wcall + 4);
        mprotect((void*) wpg, 0x1000, PROT_READ | PROT_EXEC);
    }
    static const char m[] = "MALLOCSHIM-WQ-COMMON-CHECKIN-PATCH\n";
    write(2, m, sizeof(m) - 1);
}

static uintptr_t g_host_kernel_base;

static int shim_host_socket_checkin(void) {
    int fd = g_host_socket_fn ? g_host_socket_fn() : -1;
    if (fd >= 0)
        return fd;
    if (g_host_kernel_base && !g_host_checkin_active && !g_no_refresh) {
        g_host_checkin_active = 1;
        // Give this thread its own dserver RPC socket, stored at TPIDR+0x10
        // by mldr's __darling_thread_rpc_socket_refresh. Without this the
        // host libsystem_kernel's __dserver_per_thread_socket returns -1 and
        // every explicit RPC fails with ECONNREFUSED.
        if (g_rpc_refresh)
            ((void (*)(void)) g_rpc_refresh)();
        fd = g_host_socket_fn ? g_host_socket_fn() : -1;
        int rc = -1;
        if (fd >= 0) {
            int (*explicit_checkin)(int, int, int, void*, int) =
                (int (*)(int, int, int, void*, int)) (g_host_kernel_base + 0x8c854);
            rc = explicit_checkin(fd, 0, 0, 0, -1);
        }
        static int n;
        if (n++ < 12) {
            static const char m[] = "MALLOCSHIM-HOST-SOCK-CHECKIN base=";
            write(2, m, sizeof(m) - 1);
            puthex(g_host_kernel_base);
            static const char t[] = "MALLOCSHIM-HOST-SOCK-CHECKIN tid=";
            write(2, t, sizeof(t) - 1);
            register long x0 __asm__("x0");
            register long x8 __asm__("x8") = 178;
            __asm__ volatile("svc #0" : "=r"(x0) : "r"(x8) : "memory");
            puthex((uintptr_t) x0);
            static const char f[] = "MALLOCSHIM-HOST-SOCK-CHECKIN fd=";
            write(2, f, sizeof(f) - 1);
            puthex((uintptr_t) fd);
            static const char r[] = "MALLOCSHIM-HOST-SOCK-CHECKIN rc=";
            write(2, r, sizeof(r) - 1);
            puthex((uintptr_t) rc);
        }
        g_host_checkin_active = 0;
        return fd;
    }
    return fd;
}

static void install_host_socket_checkin(uintptr_t ec, uintptr_t base) {
    uintptr_t fn = ec ? *(uintptr_t*) (ec + 0xc8) : 0;
    if (!fn || !base)
        return;
    g_host_socket_fn = (int (*)(void)) fn;
    g_host_addr_fn = ec ? (void* (*)(void)) *(uintptr_t*) (ec + 0xc0) : 0;
    g_host_kernel_base = base;

    // Replace the whole ___dserver_per_thread_socket entry: its only job is
    // to tail-call elfcalls[0xc8]; our replacement can also create and check
    // in a socket when that returns -1.
    uintptr_t page = 0;
    for (uintptr_t cand = base + 0x540000; cand <= base + 0x800000; cand += 0x100000) {
        void* m = mmap((void*) cand, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
        if (m == (void*) cand) { page = cand; break; }
    }
    if (!page)
        return;
    uint32_t* code = (uint32_t*) page;
    code[0] = 0x58000049u; // ldr x9, [pc, #8]
    code[1] = 0xd61f0120u; // br x9
    *(uintptr_t*) (page + 8) = (uintptr_t) shim_host_socket_checkin;
    __builtin___clear_cache((char*) page, (char*) page + 16);

    uintptr_t target = base + 0x45370;
    uintptr_t pg = target & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    int64_t off = ((int64_t) page - (int64_t) target) >> 2;
    *(uint32_t*) target = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) target, (char*) target + 4);
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
    static const char m[] = "MALLOCSHIM-HOST-SOCK-CHECKIN-PATCH ";
    write(2, m, sizeof(m) - 1);
    puthex(base);
}

static void install_interrupt_retry(uintptr_t base) {
    static const uint32_t code[26] = {
        0xb7f80040, 0xd503201f, 0xd280000a, 0xaa1503e0,
        0x910263e1, 0xd2800002, 0xd2801a68, 0xd4000001,
        0xb101bc1f, 0x54000121, 0x9100054a, 0xf101915f,
        0x540000c8, 0x10000120, 0xd2800001, 0xd2800ca8,
        0xd4000001, 0x17fffff2, 0xaa0003f3, 0xb7f80040,
        0xd503201f, 0xd503201f, 0x00000000, 0x00000000,
        0x000f4240, 0x00000000,
    };
    uintptr_t target = base + 0x915a4; // tbnz x0,#0x3f, bad-send path
    if (*(uint32_t*) target != 0xb7f802c0u)
        return;
    uintptr_t page = 0;
    for (uintptr_t cand = base + 0x600000; cand <= base + 0x7ff000; cand += 0x1000) {
        void* m = mmap((void*) cand, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
        if (m == (void*) cand) { page = cand; break; }
    }
    if (!page)
        return;
    memcpy((void*) page, code, sizeof code);
    int64_t off = ((int64_t) (base + 0x915a8) - (int64_t) (page + 0x04)) >> 2;
    ((uint32_t*) page)[1] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    off = ((int64_t) (base + 0x915a8) - (int64_t) (page + 0x50)) >> 2;
    ((uint32_t*) page)[20] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    off = ((int64_t) (base + 0x915fc) - (int64_t) (page + 0x54)) >> 2;
    ((uint32_t*) page)[21] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) page, (char*) page + sizeof code);

    uintptr_t pg = target & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    off = ((int64_t) page - (int64_t) target) >> 2;
    *(uint32_t*) target = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) target, (char*) target + 4);
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
    static const char m[] = "MALLOCSHIM-INT-RETRY-PATCH\n";
    write(2, m, sizeof(m) - 1);
}

static void install_err111_zero(uintptr_t base, uintptr_t retaddr, uintptr_t pageoff) {
    uintptr_t target = base + retaddr;
    if (*(uint32_t*) target != 0x2a1303e0u) // mov w0, w19
        return;
    uintptr_t page = 0;
    for (uintptr_t cand = base + pageoff; cand <= base + pageoff + 0x20000; cand += 0x1000) {
        void* m = mmap((void*) cand, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
        if (m == (void*) cand) { page = cand; break; }
    }
    if (!page)
        return;
    uint32_t* c = (uint32_t*) page;
    c[0] = 0x12800dc9u; // mov w9, #-111
    c[1] = 0x6b09027fu; // cmp w19, w9
    c[2] = 0x54000041u; // b.ne +8
    c[3] = 0x52800013u; // mov w19, #0
    c[4] = 0x2a1303e0u; // mov w0, w19
    int64_t off = ((int64_t) (target + 4) - (int64_t) (page + 20)) >> 2;
    c[5] = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) page, (char*) page + 24);

    uintptr_t pg = target & ~(uintptr_t) 0xfff;
    if (mprotect((void*) pg, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    off = ((int64_t) page - (int64_t) target) >> 2;
    *(uint32_t*) target = 0x14000000u | ((uint32_t) off & 0x03ffffffu);
    __builtin___clear_cache((char*) target, (char*) target + 4);
    mprotect((void*) pg, 0x1000, PROT_READ | PROT_EXEC);
    static const char m[] = "MALLOCSHIM-ERR111-ZERO ";
    write(2, m, sizeof(m) - 1);
    puthex(target);
}

static int envp_has_key(const char** envp, const char* key) {
    if (!envp) return 0;
    size_t kl = 0; while (key[kl]) kl++;
    for (const char** p = envp; *p; p++) {
        const char* s = *p;
        size_t i = 0; while (i < kl && s[i] == key[i]) i++;
        if (i == kl) return 1;
    }
    return 0;
}

static void shim_libkernel_init(void* fns, const char** envp, const char** apple, const void* vars) {
    if (shim_libkernel_init_entered)
        return;
    shim_libkernel_init_entered = 1;
    static const char msg[] = "MALLOCSHIM-LIBKERNEL\n";
    write(2, msg, sizeof(msg) - 1);
    static const char ppfx[] = "MALLOCSHIM-LIBKERNEL-PID ";
    write(2, ppfx, sizeof(ppfx) - 1);
    puthex((uintptr_t) getpid());

    uintptr_t slot = apple_tsd_slot(apple);
    static const char spfx[] = "MALLOCSHIM-TSDSLOT ";
    write(2, spfx, sizeof(spfx) - 1);
    puthex(slot);
    if (slot >= 16 && slot <= 32760 && (slot & 7) == 0) {
        void** p = (void**) ((uintptr_t) __builtin_thread_pointer() + slot);
        if (*p == NULL)
            *p = g_tsd_zero_page;

        static const uintptr_t candidates[] = { 0x502000000ULL, 0x1000000000ULL, 0x100000000ULL };
        size_t rewritten = 0;
        // Shared-cache libdyld has the same TSD pair as dyld_sim; mldr's
        // rewrite did not reach it. Without this, new threads read
        // TPIDRRO_EL0 == 0 and fault / lose their dserver slot.
        size_t libdyld = rewrite_image_tsd(0x1c0094000ULL, slot);
        {
            static const char ldp[] = "MALLOCSHIM-LIBDYLD-REWRITE ";
            write(2, ldp, sizeof(ldp) - 1);
            puthex(libdyld);
        }
        rewritten += libdyld;
        for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
            int mapped = page_mapped(candidates[i]);
            static const char cpfx[] = "MALLOCSHIM-CAND ";
            write(2, cpfx, sizeof(cpfx) - 1);
            puthex(candidates[i]);
            static const char mpfx[] = "MALLOCSHIM-MAPPED ";
            write(2, mpfx, sizeof(mpfx) - 1);
            puthex((uintptr_t) mapped);
            if (!mapped)
                continue;
            uint32_t m0 = *(uint32_t*) candidates[i];
            static const char wpfx[] = "MALLOCSHIM-MAGIC ";
            write(2, wpfx, sizeof(wpfx) - 1);
            puthex(m0);
            size_t n = rewrite_image_tsd(candidates[i], slot);
            if (n) {
                static const char ipfx[] = "MALLOCSHIM-REWRITE-BASE ";
                write(2, ipfx, sizeof(ipfx) - 1);
                puthex(candidates[i]);
                rewritten += n;
                break;
            }
        }
        static const char rpfx[] = "MALLOCSHIM-REWRITE-COUNT ";
        write(2, rpfx, sizeof(rpfx) - 1);
        puthex(rewritten);
    }

    darling_sim_mallocshim_install();
    install_crash_handlers();
    remember_executable_path(apple);
    build_environ(envp);


    // The dyld stub tail-branches to this interposer, so the caller's return
    // address is still live. libsystem_kernel here is Darling's own build
    // (UUID cc8f...), whose ___libkernel_init is at +0x32adc. dlsym(RTLD_NEXT)
    // and the interpose data relocation both resolve back to this interposer.
    uintptr_t ra = (uintptr_t) __builtin_return_address(0);
    int32_t imm = (int32_t) (*(uint32_t*) (ra - 4) & 0x03ffffffu);
    if (imm & 0x02000000)
        imm |= (int32_t) 0xfc000000u;
    uintptr_t stub = (uintptr_t) ((intptr_t) (ra - 4) + ((intptr_t) imm << 2));

    uint32_t count = _dyld_image_count();
    for (uint32_t i = 0; i < count; i++) {
        const char* name = _dyld_get_image_name(i);
        if (!name)
            continue;
        int is_kernel = 0;
        for (const char* q = name; *q; q++) {
            if (q[0] == 'l' && q[1] == 'i' && q[2] == 'b' && q[3] == 's' &&
                q[4] == 'y' && q[5] == 's' && q[6] == 't' && q[7] == 'e' && q[8] == 'm' &&
                q[9] == '_' && q[10] == 'k' && q[11] == 'e' && q[12] == 'r' && q[13] == 'n' &&
                q[14] == 'e' && q[15] == 'l') {
                is_kernel = 1;
                break;
            }
        }
        if (!is_kernel)
            continue;
        uintptr_t base = (uintptr_t) _dyld_get_image_header(i);
        if (!base)
            continue;
        uintptr_t real = base + 0x32adc;
        if (real == stub)
            continue;
        uint32_t w0 = *(uint32_t*) real;
        if ((w0 & 0xff000000u) == 0) // not an instruction
            continue;
        static const char kpfx[] = "MALLOCSHIM-KREAL ";
        write(2, kpfx, sizeof(kpfx) - 1);
        puthex(real);
        // Do not call getenv() before the real libkernel init on 27.3: it
        // reaches the host libsystem_kernel's elfcalls path before we have
        // populated _elfcalls and aborts ("elfcalls not found?"). Scan envp.
        if (envp_has_key(envp, "SIMUWEB_LAUNCHD="))
            fix_host_elfcalls(apple);
        {
            uintptr_t ec = apple_hex(apple, "elf_calls=");
            if (ec) {
                g_rpc_refresh = *(uintptr_t*) (ec + 0xd0);
                g_host_kernel_base = base;
                install_host_socket_checkin(ec, base);
                install_interrupt_retry(base);
                install_err111_zero(base, 0x97900, 0x610000); // pthread_kill
                install_err111_zero(base, 0xa3cfc, 0x611000); // semaphore_timedwait
            }
            install_pthread_start_refresh((uintptr_t) shim_thread_checkin);
        }

        ((libkernel_init_fn) real)(fns, envp, apple, vars);
        // _elfcalls exists now; libmalloc's xzone initializer runs later.
        augment_apple(apple);
        static const char done[] = "MALLOCSHIM-AFTER\n";
        write(2, done, sizeof(done) - 1);
        if (getenv("SIMUWEB_SAMPLE") != NULL || getenv("SIMUWEB_STALLSAMPLE") != NULL) {
            g_alarm_stall_sample = getenv("SIMUWEB_STALLSAMPLE") != NULL;
            alarm(2);
            static const char armed[] = "MALLOCSHIM-SAMPLE-ARMED\n";
            write(2, armed, sizeof(armed) - 1);
        }
        // environ exists only now; the constructor cannot see this.  Do not
        // create threads here: this still runs inside early dyld init, and a
        // pthread_create at this point kills SpringBoard during dyld.  Record
        // the main thread port and let the first normal allocation below
        // start the sampler once init has settled.
        if (getenv("SIMUWEB_PCSAMPLE") != NULL && !g_sample_thread_port) {
            g_sample_thread_port = pthread_mach_thread_np(pthread_self());
            atomic_store(&g_pcsample_pending, 1);
        }
        shim_libkernel_init_entered = 0;
        return;
    }
    shim_libkernel_init_entered = 0;
}

struct shim_pthread_wrap { void* (*fn)(void*); void* arg; };
static void* shim_thread_start(void* p) {
    struct shim_pthread_wrap* w = (struct shim_pthread_wrap*) p;
    void* (*fn)(void*) = w->fn;
    void* arg = w->arg;
    return fn(arg);
}
static int shim_pthread_create(pthread_t* t, const pthread_attr_t* a, void* (*fn)(void*), void* arg) {
    static int wrap_count;
    if (wrap_count++ < 3) {
        static const char m[] = "MALLOCSHIM-PTHREAD-WRAP\n";
        write(2, m, sizeof(m) - 1);
    }
    if (!g_real_pthread_create)
        ; // set by shim_init_pthread_orig
    struct shim_pthread_wrap* w = (struct shim_pthread_wrap*) bump(sizeof *w, 16);
    if (!w)
        return ENOMEM;
    w->fn = fn;
    w->arg = arg;
    return g_real_pthread_create(t, a, shim_thread_start, w);
}

static int shim_pthread_create_from_mach(pthread_t* t, const pthread_attr_t* a, void* (*fn)(void*), void* arg) {
    if (!g_real_pthread_create_from_mach)
        return EAGAIN;
    struct shim_pthread_wrap* w = (struct shim_pthread_wrap*) bump(sizeof *w, 16);
    if (!w)
        return ENOMEM;
    w->fn = fn;
    w->arg = arg;
    return g_real_pthread_create_from_mach(t, a, shim_thread_start, w);
}

extern void vfree(void*);


// launchd_sim sets MACH_PORT_LIMITS_INFO on its bootstrap port right after
// startup. The emulated kernel (kwemu/dserver) rejects it with
// KERN_INVALID_VALUE, and launchd_sim turns that into a fatal assertion
// ("assertion failed: launchd_sim + 64592 ... 0x11"), taking the whole
// simulator userspace down. The limit is purely advisory, so report success
// for that one flavor while leaving every other attribute query intact.
static kern_return_t (*g_real_mach_port_set_attributes)(ipc_space_t, mach_port_name_t,
                                                        mach_port_flavor_t, mach_port_info_t,
                                                        mach_msg_type_number_t);

static kern_return_t shim_mach_port_set_attributes(ipc_space_t task, mach_port_name_t name,
                                                   mach_port_flavor_t flavor,
                                                   mach_port_info_t info,
                                                   mach_msg_type_number_t count) {
    // If dyld resolved the replacee back to this interposer (as it does for
    // __libkernel_init), calling it would recurse. Treat that as "no real
    // implementation" and answer optimistically.
    kern_return_t kr = KERN_SUCCESS;
    if (g_real_mach_port_set_attributes &&
        (const void*) g_real_mach_port_set_attributes != (const void*) shim_mach_port_set_attributes)
        kr = g_real_mach_port_set_attributes(task, name, flavor, info, count);
    if (flavor == 1 /* MACH_PORT_LIMITS_INFO */ && kr == KERN_INVALID_VALUE) {
        static int printed;
        if (printed++ < 8) {
            static const char m[] = "MALLOCSHIM-PORT-LIMITS\n";
            write(2, m, sizeof(m) - 1);
        }
        return KERN_SUCCESS;
    }
    return kr;
}

#define INTERPOSE(repl, orig) { (const void*) (repl), (const void*) (orig) }

// Application-level asserts call into libsystem, so these references *are*
// interposable (unlike libsystem's internal abort/__abort_with_payload calls).
// Record the message and return so a crash-looping daemon can be diagnosed.
extern void __assert_rtn(const char* func, const char* file, int line, const char* assertion);

static void write_str(const char* s) {
    uintptr_t p = (uintptr_t) s;
    if (!s || p < 0x1000 || !page_mapped(p))
        return;
    size_t l = 0;
    while (l < 300 && s[l]) {
        if ((((uintptr_t) (s + l)) & 0xfff) == 0 && !page_mapped((uintptr_t) (s + l)))
            break;
        l++;
    }
    if (l)
        write(2, s, l);
}

static void shim_assert_rtn(const char* func, const char* file, int line, const char* assertion) {
    static int n;
    if (n++ < 24) {
        static const char m[] = "MALLOCSHIM-ASSERT-RTN func=";
        write(2, m, sizeof(m) - 1);
        write_str(func);
        static const char f[] = " file=";
        write(2, f, sizeof(f) - 1);
        write_str(file);
        static const char l[] = " line=";
        write(2, l, sizeof(l) - 1);
        puthex((uintptr_t) (long) line);
        static const char a[] = " assert=";
        write(2, a, sizeof(a) - 1);
        write_str(assertion);
        char nl = '\n';
        write(2, &nl, 1);
    }
}

static void shim_abort(void) {
    static int n;
    if (n++ < 16) {
        static const char m[] = "MALLOCSHIM-ABORT-CALL ";
        write(2, m, sizeof(m) - 1);
        // patch_abs tail-branches here with `br`, so our return address is
        // abort's original caller.
        puthex((uintptr_t) __builtin_return_address(0));
        uintptr_t fp;
        __asm__ volatile("mov %0, x29" : "=r"(fp));
        for (int i = 0; i < 10; i++) {
            if (fp < 0x1000 || (fp & 7))
                break;
            uintptr_t nf = *(uintptr_t*) fp;
            uintptr_t lr = *(uintptr_t*) (fp + 8);
            static const char b[] = "MALLOCSHIM-ABORT-BT ";
            write(2, b, sizeof(b) - 1);
            puthex(lr);
            if (nf <= fp || (nf - fp) > 0x100000 || (nf & 7))
                break;
            fp = nf;
        }
    }
}

extern void __abort_with_payload(uint32_t reason_namespace, uint64_t reason_code,
                                 void* payload, uint32_t payload_size,
                                 const char* reason_string, uint64_t reason_flags);
static void shim_abort_with_payload(uint32_t ns, uint64_t code, void* payload,
                                    uint32_t size, const char* reason, uint64_t flags) {
    (void) payload; (void) size; (void) flags;
    static int n;
    if (n++ < 16) {
        static const char m[] = "MALLOCSHIM-ABORT-PAYLOAD ";
        write(2, m, sizeof(m) - 1);
        puthex(ns);
        puthex(code);
        if (reason) {
            static const char r[] = "MALLOCSHIM-ABORT-REASON ";
            write(2, r, sizeof(r) - 1);
            size_t l = 0;
            while (l < 240 && reason[l])
                l++;
            if (l)
                write(2, reason, l);
            char nl = '\n';
            write(2, &nl, 1);
        }
    }
}

// Exit tracing. Real SpringBoard leaves the launchd job with `exited due to
// exit(0)` while the main thread sits in the dserver RPC receive hook, so the
// decision comes from another thread. Log the exiting thread's return address
// and frame chain, plus every thread's pc/lr at that instant.
static void (*g_real_exit_fn)(int);
static void (*g_real__exit_fn)(int);
static void shim_exit(int code);
static void shim__exit(int code);

static void exit_trace_threads(void) {
    thread_act_array_t threads = NULL;
    mach_msg_type_number_t count = 0;
    kern_return_t kr = task_threads(mach_task_self(), &threads, &count);
    static const char h[] = "MALLOCSHIM-EXIT-THREADS kr=";
    write(2, h, sizeof(h) - 1);
    puthex((uintptr_t) kr);
    if (kr != KERN_SUCCESS || !threads)
        return;
    mach_msg_type_number_t max = count < 64 ? count : 64;
    for (mach_msg_type_number_t i = 0; i < max; i++) {
        arm_thread_state64_t st;
        mach_msg_type_number_t cnt = ARM_THREAD_STATE64_COUNT;
        kern_return_t k = thread_get_state(threads[i], ARM_THREAD_STATE64,
                                           (thread_state_t) &st, &cnt);
        static const char t[] = "MALLOCSHIM-EXIT-THREAD kr=";
        write(2, t, sizeof(t) - 1);
        puthex((uintptr_t) k);
        puthex((uintptr_t) st.__pc);
        puthex((uintptr_t) st.__lr);
        puthex((uintptr_t) st.__sp);
        puthex((uintptr_t) st.__fp);
    }
    vm_address_t addr = (vm_address_t) threads;
    vm_size_t size = (vm_size_t) count * sizeof(thread_t);
    vm_deallocate(mach_task_self(), addr, size);
}

static void exit_trace(const char* which, int code) {
    if (!g_exe_path[0] || !str_contains(g_exe_path, "SpringBoard"))
        return;
    static int n;
    if (n++ >= 4)
        return;
    static const char m[] = "MALLOCSHIM-EXIT-CALL which=";
    write(2, m, sizeof(m) - 1);
    size_t l = 0;
    while (which[l])
        l++;
    write(2, which, l);
    static const char c[] = " code=";
    write(2, c, sizeof(c) - 1);
    puthex((uintptr_t) (long) code);
    static const char r[] = "MALLOCSHIM-EXIT-RET ";
    write(2, r, sizeof(r) - 1);
    puthex((uintptr_t) __builtin_return_address(0));
    uintptr_t fp;
    __asm__ volatile("mov %0, x29" : "=r"(fp));
    for (int i = 0; i < 24; i++) {
        if (fp < 0x1000 || (fp & 7))
            break;
        uintptr_t nf = *(uintptr_t*) fp;
        uintptr_t lr = *(uintptr_t*) (fp + 8);
        static const char b[] = "MALLOCSHIM-EXIT-BT ";
        write(2, b, sizeof(b) - 1);
        puthex(lr);
        if (nf <= fp || (nf - fp) > 0x100000 || (nf & 7))
            break;
        fp = nf;
    }
    exit_trace_threads();
}

// A ProactiveSupport/AppPredictionClient background task calls _exit(2) after
// failing to reach com.apple.proactive.ActionPrediction.predictions. That is a
// background thread, not the lock-screen main thread; terminate just the
// caller with pthread_exit so SpringBoard keeps running. Gated by
// SIMUWEB_IGNORE_EXIT2 and limited to the Proactive/AppPrediction ranges.
static int exit_should_ignore(int code, void* ra) {
    static int enabled = -1;
    if (enabled < 0)
        enabled = getenv("SIMUWEB_IGNORE_EXIT2") != NULL;
    if (!enabled || code != 2)
        return 0;
    uintptr_t a = (uintptr_t) ra;
    return (a >= 0x1e5b00000 && a < 0x1e5b60000) ||
           (a >= 0x1f8a00000 && a < 0x1f8b00000);
}
static void exit_ignored_log(const char* which, void* ra) {
    static const char m[] = "MALLOCSHIM-EXIT-IGNORED which=";
    write(2, m, sizeof(m) - 1);
    size_t l = 0;
    while (which[l])
        l++;
    write(2, which, l);
    static const char r[] = " ra=";
    write(2, r, sizeof(r) - 1);
    puthex((uintptr_t) ra);
}

// Park the fatal Proactive thread instead of unwinding it (pthread_exit
// corrupted its pthread_t in run-123) or killing SpringBoard.
static void exit_park(const char* which, void* ra) {
    static const char m[] = "MALLOCSHIM-EXIT-PARK which=";
    write(2, m, sizeof(m) - 1);
    size_t l = 0;
    while (which[l])
        l++;
    write(2, which, l);
    static const char r[] = " ra=";
    write(2, r, sizeof(r) - 1);
    puthex((uintptr_t) ra);
    for (;;)
        pause();
}

static void shim_exit(int code) {
    void* ra = __builtin_return_address(0);
    exit_trace("exit", code);
    if (exit_should_ignore(code, ra)) {
        exit_ignored_log("exit", ra);
        exit_park("exit", ra);
    }
    if (g_real_exit_fn && g_real_exit_fn != shim_exit)
        g_real_exit_fn(code);
    if (g_real__exit_fn && g_real__exit_fn != shim__exit)
        g_real__exit_fn(code);
    __builtin_trap();
}

static void shim__exit(int code) {
    void* ra = __builtin_return_address(0);
    exit_trace("_exit", code);
    if (exit_should_ignore(code, ra)) {
        exit_ignored_log("_exit", ra);
        exit_park("_exit", ra);
    }
    if (g_real__exit_fn && g_real__exit_fn != shim__exit)
        g_real__exit_fn(code);
    // Called before the interposer constructor captured the real _exit (dyld
    // failure, very early startup): dying is better than hanging launchd.
    __builtin_trap();
}

static void shim___Exit(int code) {
    shim__exit(code);
}

// Keep our crash handler installed: if backboardd (or libsystem) later
// replaces the SIGABRT/SIGSEGV disposition, its SIGABRT would be invisible.
static int (*g_real_sigaction_fn)(int, const struct sigaction*, struct sigaction*);
static int shim_sigaction(int sig, const struct sigaction* act, struct sigaction* oact);

static void ensure_real_sigaction(void) {
    if (!g_real_sigaction_fn) {
        void* p = dlsym(RTLD_NEXT, "sigaction");
        if (p && p != (void*) shim_sigaction)
            g_real_sigaction_fn = (int (*)(int, const struct sigaction*, struct sigaction*)) p;
    }
}

static int shim_sigaction(int sig, const struct sigaction* act, struct sigaction* oact) {
    ensure_real_sigaction();
    if (!g_real_sigaction_fn)
        return 0;
    if (act && (sig == SIGABRT || sig == SIGSEGV || sig == SIGILL || sig == SIGBUS || sig == SIGTRAP)) {
        if (act->sa_sigaction != crash_handler) {
            static int n;
            if (n++ < 12) {
                static const char m[] = "MALLOCSHIM-SIGACTION-KEEP ";
                write(2, m, sizeof(m) - 1);
                puthex((uintptr_t) (long) sig);
            }
            struct sigaction mine;
            memset(&mine, 0, sizeof(mine));
            mine.sa_sigaction = crash_handler;
            mine.sa_flags = SA_SIGINFO;
            sigemptyset(&mine.sa_mask);
            return g_real_sigaction_fn(sig, &mine, oact);
        }
    }
    return g_real_sigaction_fn(sig, act, oact);
}

static int (*g_real_pthread_kill_fn)(pthread_t, int);

// dserver forwards a guest pthread_kill() to a host tgkill(). abort() resets
// SIGABRT to SIG_DFL first, so the guest handler cannot swallow it and the
// host process dies. Swallow SIGABRT here (and log the caller) so a stray
// pthread_kill(SIGABRT) cannot take launchd_sim / a daemon down; every other
// signal is forwarded unchanged.
static int shim_pthread_kill(pthread_t thread, int sig) {
    if (sig == SIGABRT) {
        static int n;
        if (n++ < 12) {
            static const char m[] = "MALLOCSHIM-PTHREAD-KILL-ABRT ";
            write(2, m, sizeof(m) - 1);
            puthex((uintptr_t) __builtin_return_address(0));
            puthex((uintptr_t) thread);
            // Frame-walk the abort caller: this runs inside libsystem's
            // abort(), so the chain leads to the assertion/abort site that
            // makes lsd/configd_sim/runningboardd crash-loop.
            uintptr_t fp;
            __asm__ volatile("mov %0, x29" : "=r"(fp));
            for (int i = 0; i < 12; i++) {
                if (fp < 0x1000 || (fp & 7))
                    break;
                uintptr_t nf = 0, lr = 0;
                memcpy(&nf, (void*) fp, 8);
                memcpy(&lr, (void*) (fp + 8), 8);
                static const char b[] = "MALLOCSHIM-ABORT-BT ";
                write(2, b, sizeof(b) - 1);
                puthex(lr);
                if (lr > 0x1000 && lr < 0x800000000000ULL) {
                    static const char p[] = "  ";
                    write(2, p, sizeof(p) - 1);
                    puthex(fp);
                }
                if (nf <= fp || (nf - fp) > 0x100000 || (nf & 7))
                    break;
                fp = nf;
            }
        }
        return 0;
    }
    if (!g_real_pthread_kill_fn) {
        void* p = dlsym(RTLD_NEXT, "pthread_kill");
        if (p && p != (void*) shim_pthread_kill)
            g_real_pthread_kill_fn = (int (*)(pthread_t, int)) p;
    }
    if (g_real_pthread_kill_fn && (const void*) g_real_pthread_kill_fn != (const void*) shim_pthread_kill)
        return g_real_pthread_kill_fn(thread, sig);
    return 0;
}

static void* shim_dlopen(const char* path, int mode);
static char* shim_csg(void* client, const char* identifier, uint64_t* error);
extern char* container_system_group_path_for_identifier(void*, const char*, uint64_t*);

#define INTERPOSE(repl, orig) { (const void*) (repl), (const void*) (orig) }
__attribute__((used, section("__DATA,__interpose")))
static const struct { const void* replacement; const void* replacee; } interposers[] = {
    INTERPOSE(shim_malloc, malloc),
    INTERPOSE(shim_calloc, calloc),
    INTERPOSE(shim_realloc, realloc),
    INTERPOSE(shim_free, free),
    INTERPOSE(shim_malloc_size, malloc_size),
    INTERPOSE(shim_malloc_good_size, malloc_good_size),
    INTERPOSE(shim_posix_memalign, posix_memalign),
    INTERPOSE(shim_default_zone, malloc_default_zone),
    INTERPOSE(shim_zone_malloc, malloc_zone_malloc),
    INTERPOSE(shim_zone_calloc, malloc_zone_calloc),
    INTERPOSE(shim_zone_realloc, malloc_zone_realloc),
    INTERPOSE(shim_zone_free, malloc_zone_free),
    INTERPOSE(shim_zone_register, malloc_zone_register),
    INTERPOSE(shim_zone_unregister, malloc_zone_unregister),
    INTERPOSE(shim_zone_get_name, malloc_get_zone_name),
    INTERPOSE(shim_csg, container_system_group_path_for_identifier),
    INTERPOSE(shim_xpc_create_mach, xpc_connection_create_mach_service),
    INTERPOSE(shim_xpc_create, xpc_connection_create),
    INTERPOSE(shim_xpc_send_sync, xpc_connection_send_message_with_reply_sync),
    INTERPOSE(shim_xpc_send_reply, xpc_connection_send_message_with_reply),
    INTERPOSE(shim_xpc_set_mach_send, xpc_dictionary_set_mach_send),
    INTERPOSE(shim_xpc_release, xpc_release),
    INTERPOSE(shim_libkernel_init, __libkernel_init),
    INTERPOSE(shim_mach_port_set_attributes, mach_port_set_attributes),
    INTERPOSE(shim_abort, abort),
    INTERPOSE(shim_abort_with_payload, __abort_with_payload),
    INTERPOSE(shim_exit, exit),
    INTERPOSE(shim__exit, _exit),
    INTERPOSE(shim___Exit, _Exit),
    INTERPOSE(shim_assert_rtn, __assert_rtn),
    INTERPOSE(shim_sigaction, sigaction),
    INTERPOSE(shim_pthread_kill, pthread_kill),
};

static void patch_container_metadata_name(void);

// containermanagerd reports only the opaque WRITE_METADATA_DICTIONARY code to
// clients. Log the container_error_t that lsd actually receives (path, POSIX
// errno and message) so the failing filesystem/config detail is visible.
typedef uint64_t container_error_t;
extern const char* container_error_get_type(container_error_t);
extern const char* container_error_get_path(container_error_t);
extern const char* container_error_get_message(container_error_t);
extern int container_error_get_posix_errno(container_error_t);

static char* (*g_real_csg)(void*, const char*, container_error_t*);

static char* shim_csg(void* client, const char* identifier, container_error_t* error) {
    // The emulated containermanagerd answers the first system-group query but
    // hangs the follow-up legacy lookup (container_query sync XPC, no reply).
    // A system group path is a real, deterministic location under the device
    // data tree, so when that directory exists resolve it locally instead of
    // waiting forever. Env-gated; everything else falls through to the CM.
    static int local;
    static int local_init;
    if (!local_init) {
        local_init = 1;
        local = getenv("SIMUWEB_CSG_LOCAL") != NULL;
    }
    if (local && identifier && strncmp(identifier, "systemgroup.", 12) == 0) {
        char p[512];
        int n = snprintf(p, sizeof p,
            "/Volumes/SystemRoot/work/device-a64/data/Containers/Shared/SystemGroup/%s",
            identifier);
        int exists = n > 0 && (size_t) n < sizeof p && access(p, F_OK) == 0;
        if (!exists && n > 0 && (size_t) n < sizeof p) {
            // The emulated containermanagerd does not materialize system
            // group containers (iconscache fails with container_error 7), so
            // create the deterministic directory on first use.
            if (mkdir(p, 0755) == 0 || access(p, F_OK) == 0) {
                exists = 1;
                static int mkseen;
                if (mkseen++ < 16) {
                    char m2[640];
                    int mm = snprintf(m2, sizeof m2,
                        "MALLOCSHIM-CSGF-MKDIR id=%s path=%s\n", identifier, p);
                    if (mm > 0)
                        write(2, m2, (size_t) (mm < (int) sizeof m2 ? mm : (int) sizeof m2 - 1));
                }
            }
        }
        if (exists) {
            char* out = (char*) bump((size_t) n + 1, 16);
            if (out) {
                memcpy(out, p, (size_t) n + 1);
                if (error)
                    *error = 0;
                static int seen;
                if (seen++ < 16) {
                    char msg[640];
                    int m = snprintf(msg, sizeof msg,
                        "MALLOCSHIM-CSGF local id=%s path=%s\n", identifier, p);
                    if (m > 0)
                        write(2, msg, (size_t) (m < (int) sizeof msg ? m : (int) sizeof msg - 1));
                }
                return out;
            }
        }
    }
    if (!g_real_csg)
        return 0;
    char* path = g_real_csg(client, identifier, error);
    container_error_t e = error ? *error : 0;
    char buf[1536];
    int n;
    if (path) {
        n = snprintf(buf, sizeof(buf), "MALLOCSHIM-CSGF ok id=%s path=%s\n",
            identifier ? identifier : "(null)", path);
    } else {
        const char* type = "(invalid)";
        const char* ep = "(invalid)";
        const char* msg = "(invalid)";
        int posix = -1;
        if (e && page_mapped((uintptr_t) e)) {
            type = container_error_get_type(e);
            ep = container_error_get_path(e);
            msg = container_error_get_message(e);
            posix = container_error_get_posix_errno(e);
        }
        n = snprintf(buf, sizeof(buf), "MALLOCSHIM-CSGF fail id=%s err=%llu type=%s path=%s posix=%d msg=%s\n",
            identifier ? identifier : "(null)", (unsigned long long) e,
            type ? type : "(null)", ep ? ep : "(null)",
            posix, msg ? msg : "(null)");
    }
    if (n > 0) write(2, buf, (size_t) (n < (int) sizeof(buf) ? n : (int) sizeof(buf) - 1));
    return path;
}

__attribute__((constructor))
static void shim_init_pthread_orig(void) {
    patch_container_metadata_name();
    for (size_t i = 0; i < sizeof(interposers) / sizeof(interposers[0]); i++) {
        if (interposers[i].replacement == (const void*) shim_csg) {
            g_real_csg = (char* (*)(void*, const char*, container_error_t*)) interposers[i].replacee;
            if (g_real_csg == (void*) shim_csg)
                g_real_csg = 0;
            static const char m0[] = "MALLOCSHIM-CSGF-ORIG ";
            write(2, m0, sizeof(m0) - 1);
            puthex((uintptr_t) g_real_csg);
        }
        if (interposers[i].replacement == (const void*) shim_pthread_create) {
            g_real_pthread_create = (int (*)(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*))
                interposers[i].replacee;
            static const char m[] = "MALLOCSHIM-PTHREAD-ORIG ";
            write(2, m, sizeof(m) - 1);
            puthex((uintptr_t) g_real_pthread_create);
        }
        if (interposers[i].replacement == (const void*) shim_pthread_create_from_mach) {
            g_real_pthread_create_from_mach = (int (*)(pthread_t*, const pthread_attr_t*, void* (*)(void*), void*))
                interposers[i].replacee;
            static const char m2[] = "MALLOCSHIM-MACHTHREAD-ORIG ";
            write(2, m2, sizeof(m2) - 1);
            puthex((uintptr_t) g_real_pthread_create_from_mach);
        }
        if (interposers[i].replacement == (const void*) shim_mach_port_set_attributes) {
            g_real_mach_port_set_attributes = (kern_return_t (*)(ipc_space_t, mach_port_name_t,
                mach_port_flavor_t, mach_port_info_t, mach_msg_type_number_t))
                interposers[i].replacee;
            static const char m3[] = "MALLOCSHIM-PORTSETATTR-ORIG ";
            write(2, m3, sizeof(m3) - 1);
            puthex((uintptr_t) g_real_mach_port_set_attributes);
        }
        if (interposers[i].replacement == (const void*) shim_sigaction) {
            g_real_sigaction_fn = (int (*)(int, const struct sigaction*, struct sigaction*))
                interposers[i].replacee;
            if ((const void*) g_real_sigaction_fn == (const void*) shim_sigaction)
                g_real_sigaction_fn = 0;
            static const char m6[] = "MALLOCSHIM-SIGACTION-ORIG ";
            write(2, m6, sizeof(m6) - 1);
            puthex((uintptr_t) g_real_sigaction_fn);
        }
        // Interposition misses libsystem-internal calls to abort/__os_crash.
        // Patch the real bodies so every abort (including backboardd's)
        // reaches our logger instead of dying silently.
        if (interposers[i].replacement == (const void*) shim_abort) {
            uintptr_t real = (uintptr_t) interposers[i].replacee;
            if (real > 0x1000 && real != (uintptr_t) shim_abort) {
                patch_abs(real, (void*) shim_abort);
                static const char m4[] = "MALLOCSHIM-ABORT-PATCHED ";
                write(2, m4, sizeof(m4) - 1);
                puthex(real);
            }
        }
        if (interposers[i].replacement == (const void*) shim_abort_with_payload) {
            uintptr_t real = (uintptr_t) interposers[i].replacee;
            if (real > 0x1000 && real != (uintptr_t) shim_abort_with_payload) {
                patch_abs(real, (void*) shim_abort_with_payload);
                static const char m5[] = "MALLOCSHIM-ABORTPAYLOAD-PATCHED ";
                write(2, m5, sizeof(m5) - 1);
                puthex(real);
            }
        }
        if (interposers[i].replacement == (const void*) shim_exit) {
            g_real_exit_fn = (void (*)(int)) interposers[i].replacee;
            if (g_real_exit_fn == shim_exit)
                g_real_exit_fn = 0;
            static const char me[] = "MALLOCSHIM-EXIT-ORIG ";
            write(2, me, sizeof(me) - 1);
            puthex((uintptr_t) g_real_exit_fn);
        }
        if (interposers[i].replacement == (const void*) shim__exit) {
            g_real__exit_fn = (void (*)(int)) interposers[i].replacee;
            if (g_real__exit_fn == shim__exit)
                g_real__exit_fn = 0;
            static const char mxe[] = "MALLOCSHIM-_EXIT-ORIG ";
            write(2, mxe, sizeof(mxe) - 1);
            puthex((uintptr_t) g_real__exit_fn);
        }
        if (interposers[i].replacement == (const void*) shim_pthread_kill) {
            g_real_pthread_kill_fn = (int (*)(pthread_t, int)) interposers[i].replacee;
            if ((const void*) g_real_pthread_kill_fn == (const void*) shim_pthread_kill)
                g_real_pthread_kill_fn = 0;
            static const char m7[] = "MALLOCSHIM-PTHREADKILL-ORIG ";
            write(2, m7, sizeof(m7) - 1);
            puthex((uintptr_t) g_real_pthread_kill_fn);
        }
    }
    // g_real_sigaction_fn is now known; make sure our handlers win.
    install_crash_handlers();
}

#define SIM_CACHE_BASE 0x1c0000000ULL

// iOS's container sandbox denies the literal basename
// ".com.apple.mobile_container_manager.metadata.plist": FileManager's atomic
// write creates and fsyncs its temp file, then rename() to the stock basename
// returns EPERM, so containermanagerd answers WRITE_METADATA_DICTIONARY and lsd
// aborts in _LSDefaults. Rewrite the equal-length cstring in the shared cache so
// every container consumer uses a name the policy allows. The five sites are
// ContainerManagerCommon, DMCUtilities, MobileInstallation, SafariCore and
// libsystem_containermanager; each is guarded by a full literal compare.
#define CM_META_OLD ".com.apple.mobile_container_manager.metadata.plist"
#define CM_META_NEW ".com.kdt.LiveSimBooter.container-metadata.v1.plist"

static void patch_container_metadata_name(void) {
    static const uintptr_t sites[] = {
        0x1e4ebcd77ULL,
        0x1e6c78453ULL,
        0x223be43f3ULL,
        0x233e879b0ULL,
        0x233ee75ebULL,
    };
    int patched = 0;
    for (size_t i = 0; i < sizeof(sites) / sizeof(sites[0]); i++) {
        char* p = (char*) sites[i];
        if (memcmp(p, CM_META_OLD, sizeof(CM_META_OLD)) != 0)
            continue;
        uintptr_t page = sites[i] & ~(uintptr_t) 0xfff;
        if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
            continue;
        memcpy(p, CM_META_NEW, sizeof(CM_META_OLD));
        mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
        patched++;
    }
    if (patched) {
        static const char m[] = "MALLOCSHIM-CONTAINER-METADATA ";
        write(2, m, sizeof(m) - 1);
        puthex((uintptr_t) patched);
    }
}

static void patch_abs(uintptr_t addr, void* fn) {
    uintptr_t page = addr & ~(uintptr_t) 0xfff;
    if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        static const char m[] = "MALLOCSHIM-PATCH-FAIL ";
        write(2, m, sizeof(m) - 1);
        puthex(addr);
        return;
    }
    uint32_t* p = (uint32_t*) addr;
    p[0] = 0x58000050u; // ldr x16, #8
    p[1] = 0xd61f0200u; // br x16
    *(void**)(p + 2) = fn;
    __builtin___clear_cache((char*) addr, (char*) addr + 16);
    mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
}

static void patch_insns(uintptr_t addr, uint32_t i0, uint32_t i1) {
    uintptr_t page = addr & ~(uintptr_t) 0xfff;
    if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    ((uint32_t*) addr)[0] = i0;
    ((uint32_t*) addr)[1] = i1;
    __builtin___clear_cache((char*) addr, (char*) addr + 8);
    mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
}

static void patch_insn1(uintptr_t addr, uint32_t i0) {
    uintptr_t page = addr & ~(uintptr_t) 0xfff;
    if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    ((uint32_t*) addr)[0] = i0;
    __builtin___clear_cache((char*) addr, (char*) addr + 4);
    mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
}

static void patch_load_ptr(uintptr_t addr, uintptr_t page, unsigned off) {
    uintptr_t text = addr & ~(uintptr_t) 0xfff;
    if (mprotect((void*) text, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    int64_t delta = (int64_t) (page & ~(uintptr_t) 0xfff) - (int64_t) text;
    int64_t imm = delta >> 12;
    uint32_t immlo = (uint32_t) (imm & 3);
    uint32_t immhi = (uint32_t) ((imm >> 2) & 0x7ffff);
    uint32_t adrp = 0x90000008u | (immlo << 29) | (immhi << 5); // adrp x8
    uint32_t ldr = 0xf9400000u | ((off / 8) << 10) | (8 << 5);  // ldr x0,[x8,#off]
    ((uint32_t*) addr)[0] = adrp;
    ((uint32_t*) addr)[1] = ldr;
    ((uint32_t*) addr)[2] = 0xd65f03c0u;
    __builtin___clear_cache((char*) addr, (char*) addr + 12);
    mprotect((void*) text, 0x1000, PROT_READ | PROT_EXEC);
}

static void patch_return_ptr(uintptr_t addr, uintptr_t ptr) {
    uintptr_t page = addr & ~(uintptr_t) 0xfff;
    if (mprotect((void*) page, 0x1000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    int64_t delta = (int64_t) (ptr & ~(uintptr_t) 0xfff) - (int64_t) page;
    int64_t imm = delta >> 12;
    uint32_t immlo = (uint32_t) (imm & 3);
    uint32_t immhi = (uint32_t) ((imm >> 2) & 0x7ffff);
    uint32_t adrp = 0x90000000u | (immlo << 29) | (immhi << 5); // adrp x0
    uint32_t add = 0x91000000u | (uint32_t) ((ptr & 0xfff) << 10); // add x0,x0,#off
    uint32_t ret = 0xd65f03c0u;
    ((uint32_t*) addr)[0] = adrp;
    ((uint32_t*) addr)[1] = add;
    ((uint32_t*) addr)[2] = ret;
    __builtin___clear_cache((char*) addr, (char*) addr + 12);
    mprotect((void*) page, 0x1000, PROT_READ | PROT_EXEC);
}

static int patch_ldapr_image(uintptr_t base) {
    struct mach_header_64* mh = (struct mach_header_64*) base;
    if (mh->magic != MH_MAGIC_64)
        return 0;
    int patched = 0;
    uint8_t* p = (uint8_t*) (mh + 1);
    for (uint32_t i = 0; i < mh->ncmds; i++) {
        struct load_command* lc = (struct load_command*) p;
        if (lc->cmd == LC_SEGMENT_64) {
            struct segment_command_64* seg = (struct segment_command_64*) lc;
            if (starts_with(seg->segname, "__TEXT")) {
                struct section_64* sect = (struct section_64*) (seg + 1);
                for (uint32_t j = 0; j < seg->nsects; j++, sect++) {
                    if (!(sect->flags & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS)))
                        continue;
                    if (sect->addr < seg->vmaddr)
                        continue;
                    uintptr_t addr = base + (uintptr_t) (sect->addr - seg->vmaddr);
                    size_t cnt = (size_t) (sect->size / 4);
                    if (!cnt || cnt > (1u << 22))
                        continue;
                    uintptr_t first = addr & ~(uintptr_t) 0xfff;
                    uintptr_t end = (addr + cnt * 4 + 0xfff) & ~(uintptr_t) 0xfff;
                    if (mprotect((void*) first, end - first, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
                        static int mprot_logged;
                        if (mprot_logged++ < 4) {
                            static const char mp[] = "MALLOCSHIM-MPROT-FAIL errno=";
                            write(2, mp, sizeof(mp) - 1);
                            puthex((uintptr_t) errno);
                        }
                        continue;
                    }
                    uint32_t* q = (uint32_t*) addr;
                    for (size_t k = 0; k < cnt; k++) {
                        uint32_t insn = q[k], repl = 0;
                        if ((insn & 0xfffffc00u) == 0xf8bfc000u) repl = 0xc8dffc00u | (insn & 0x3ffu);
                        else if ((insn & 0xfffffc00u) == 0xb8bfc000u) repl = 0x88dffc00u | (insn & 0x3ffu);
                        else if ((insn & 0xfffffc00u) == 0x78bfc000u) repl = 0x48dffc00u | (insn & 0x3ffu);
                        else if ((insn & 0xfffffc00u) == 0x38bfc000u) repl = 0x08dffc00u | (insn & 0x3ffu);
                        if (repl) { q[k] = repl; patched++; }
                    }
                    __builtin___clear_cache((char*) addr, (char*) (addr + cnt * 4));
                    mprotect((void*) first, end - first, PROT_READ | PROT_EXEC);
                }
            }
        }
        if (lc->cmdsize == 0)
            break;
        p += lc->cmdsize;
    }
    return patched;
}

static int str_contains(const char* s, const char* sub) {
    size_t n = 0;
    while (sub[n]) n++;
    for (; *s; s++) {
        size_t k = 0;
        while (k < n && s[k] == sub[k]) k++;
        if (k == n) return 1;
    }
    return 0;
}

static int patch_libdispatch_image(void) {
    int total = 0;
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        const char* name = _dyld_get_image_name(i);
        if (!name || !str_contains(name, "libdispatch.dylib"))
            continue;
        const struct mach_header* h = _dyld_get_image_header(i);
        if (!h)
            continue;
        static const char npx[] = "MALLOCSHIM-DISPATCH-BASE ";
        write(2, npx, sizeof(npx) - 1);
        puthex((uintptr_t) h);
        total += patch_ldapr_image((uintptr_t) h);
        // configd_sim/metalhostd/launchctl take a libdispatch cold-path
        // `brk #1` while a voucher activity is created. The instruction word
        // is checked first so a different cache layout is left untouched.
        // voucher_activity_create_with_data_2 calls four noreturn libdispatch
        // assertion helpers (entries at +0x3b1c8, +0x3b1f0, +0x3b218,
        // +0x3b240). Their `brk #1` takes configd_sim, metalhostd and the
        // staged launchctl down. Skip just those calls from this function so
        // the runtime can continue; other callers keep the assertions.
        {
            static const uintptr_t helpers[4] = { 0x3b1c8, 0x3b1f0, 0x3b218, 0x3b240 };
            int nop_count = 0;
            for (uintptr_t a = (uintptr_t) h + 0x2b380; a < (uintptr_t) h + 0x2b430; a += 4) {
                uint32_t w = *(uint32_t*) a;
                if ((w & 0xfc000000u) != 0x94000000u)
                    continue;
                int32_t imm = (int32_t) (w & 0x3ffffffu);
                if (imm & 0x2000000)
                    imm -= 0x4000000;
                uintptr_t tgt = a + (intptr_t) ((int64_t) imm * 4);
                for (int k = 0; k < 4; k++) {
                    if (tgt == (uintptr_t) h + helpers[k]) {
                        patch_insn1(a, 0xd503201fu); // nop
                        nop_count++;
                        break;
                    }
                }
            }
            if (nop_count) {
                static const char dp[] = "MALLOCSHIM-DISPATCH-ASSERT-SKIP ";
                write(2, dp, sizeof(dp) - 1);
                puthex((uintptr_t) nop_count);
            }
        }
        // A failed firehose reconnect has five assert exits in this build
        // (mach_port_construct, both mach_make_memory_entry_64 calls,
        // firehose_send_register, and the invalid-buffer-size check). The old
        // fallback patched only the first memory-entry call. Any of the other
        // four reaches __stack_chk_fail/brk and kills SpringBoard and the
        // daemons. Route every one to the native failure return at +0x2b4c0
        // (`mov w23, #-1; b unlock/epilogue`). The sanity words guard against a
        // cache layout change.
        uintptr_t base = (uintptr_t) h;
        if (*(uint32_t*) (base + 0x2b23c) == 0x35000d00u &&
            *(uint32_t*) (base + 0x2b4c0) == 0x12800017u &&
            *(uint32_t*) (base + 0x2b4c4) == 0x17ffff94u) {
            static const struct { uintptr_t off; uint32_t bl; uint32_t b; } sites[] = {
                { 0x2b3bc, 0x94003f83u, 0x14000041u },
                { 0x2b3dc, 0x94003f85u, 0x14000039u },
                { 0x2b3f0, 0x94003f8au, 0x14000034u },
                { 0x2b3f4, 0x94003f7fu, 0x14000033u },
                { 0x2b404, 0x94003f8fu, 0x1400002fu },
            };
            int firehose_patched = 0;
            for (size_t s = 0; s < sizeof(sites) / sizeof(sites[0]); s++) {
                uint32_t* p = (uint32_t*) (base + sites[s].off);
                // The earlier DISPATCH-ASSERT-SKIP loop sees these same BLs
                // (they target the shared assertion helpers) and NOPs them. The
                // NOPs at +0x2b3f0/+0x2b3f4 fall straight into the
                // __stack_chk_fail call at +0x2b3f8, which is the configd/lsd
                // SIGSEGV. Convert both the original BL and the NOP to the
                // native failure return.
                if (*p == sites[s].bl || *p == 0xd503201fu) {
                    patch_insn1((uintptr_t) p, sites[s].b);
                    firehose_patched++;
                }
            }
            if (firehose_patched) {
                static const char fh[] = "MALLOCSHIM-FIREHOSE-FALLBACK ";
                write(2, fh, sizeof(fh) - 1);
                puthex((uintptr_t) firehose_patched);
            }
        }
    }
    return total;
}

// Images already scanned by patch_ldapr_image. Without this, every dyld image
// addition rescanned SpringBoard/UIKit/libobjc, which turned startup into an
// O(images x image-size) loop and kept SpringBoard busy before main().
static uintptr_t g_patched_images[512];
static int g_patched_image_count;

static int image_patched(uintptr_t h) {
    for (int i = 0; i < g_patched_image_count; i++)
        if (g_patched_images[i] == h)
            return 1;
    return 0;
}

static void mark_image_patched(uintptr_t h) {
    if (image_patched(h) || g_patched_image_count >= 512)
        return;
    g_patched_images[g_patched_image_count++] = h;
}

// Run only in the SpringBoard guest process. Both callers run before the
// shim's environ exists, so do not call getenv here.
static int is_patch_target(const char* name) {
    int all = g_exe_path[0] && str_contains(g_exe_path, "SpringBoard");
    int named = str_contains(name, "launchd_sim") || str_contains(name, "hello-ios-sim") ||
                str_contains(name, "Fps") || str_contains(name, "SoftFixture") ||
                str_contains(name, "libswiftCore.dylib") || str_contains(name, "libobjc");
    // Live SpringBoard path: patch LDAPR in the UI images before they run,
    // so no SIGILL/interrupt-exit dserver handshake is needed.
    if (all && (str_contains(name, "SpringBoard") || str_contains(name, "UIKitCore") ||
                str_contains(name, "UIKit") || str_contains(name, "libobjc")))
        named = 1;
    return named;
}

static int patch_one_image(const struct mach_header* h, const char* tag) {
    if (!h || image_patched((uintptr_t) h))
        return 0;
    if (tag)
        write(2, tag, strlen(tag));
    puthex((uintptr_t) h);
    int total = patch_ldapr_image((uintptr_t) h);
    mark_image_patched((uintptr_t) h);
    return total;
}

static int patch_named_images(void) {
    int total = 0;
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        const char* name = _dyld_get_image_name(i);
        if (!name || !is_patch_target(name))
            continue;
        total += patch_one_image(_dyld_get_image_header(i), "MALLOCSHIM-MAIN-BASE ");
    }
    return total;
}

// configd_sim's SimulatorSupport plugin asks SCDynamicStoreCreateWithOptions
// for the *host* server: it sets kSCDynamicStoreUseHostServer=kCFBooleanTrue
// and then asserts store_host != NULL. Darling has no host configd, so the
// create returns NULL and the follow-on dereference kills configd every ~30s.
// Point the option at kCFBooleanFalse so the store is created locally. The
// kCFBooleanTrue/False GOT slots are adjacent; the guarded word is the
// `ldr x8,[x8,#0xa70]` at configd_sim+0x29760.
static void patch_configd_host_store(void) {
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        const char* name = _dyld_get_image_name(i);
        if (!name || !str_contains(name, "configd_sim"))
            continue;
        const struct mach_header* h = _dyld_get_image_header(i);
        if (!h)
            continue;
        uint32_t* p = (uint32_t*) ((uintptr_t) h + 0x29760);
        if (*p != 0xf9453908u) // ldr x8, [x8, #0xa70] (kCFBooleanTrue)
            continue;
        patch_insn1((uintptr_t) p, 0xf9453508u); // ... #0xa68 (kCFBooleanFalse)
        static const char m[] = "MALLOCSHIM-CONFIGD-LOCAL-STORE\n";
        write(2, m, sizeof(m) - 1);
        return;
    }
}

static void patch_ldapr_added(const struct mach_header* mh, intptr_t slide) {
    (void) slide;
    if (!mh || image_patched((uintptr_t) mh))
        return;
    const char* name = 0;
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n; i++) {
        if (_dyld_get_image_header(i) == mh) {
            name = _dyld_get_image_name(i);
            break;
        }
    }
    if (!name || !is_patch_target(name))
        return;
    patch_one_image(mh, "MALLOCSHIM-ADD-BASE ");
}

__attribute__((visibility("default")))
void darling_sim_mallocshim_install(void) {
    if (mprotect((void*) SIM_CACHE_BASE, 0x1000, PROT_READ) != 0)
        return;
    patch_abs(SIM_CACHE_BASE + 0x00e9938, (void*) shim_malloc);
    patch_abs(SIM_CACHE_BASE + 0x00e9968, (void*) shim_calloc);
    // Patch the real implementations, not the tiny public wrappers: a
    // 16-byte far-branch trampoline placed on an 4/8-byte wrapper clobbers the
    // next function (27.3 crashed in __malloc_zone_valloc via malloc_type_aligned_alloc).
    patch_abs(SIM_CACHE_BASE + 0x00e9980, (void*) shim_free);          // __free
    patch_abs(SIM_CACHE_BASE + 0x00e99d8, (void*) shim_realloc);       // __realloc
    patch_abs(SIM_CACHE_BASE + 0x00e9bec, (void*) shim_realloc);       // reallocf
    patch_abs(SIM_CACHE_BASE + 0x00e9c5c, (void*) shim_malloc_size);
    patch_abs(SIM_CACHE_BASE + 0x00e9d5c, (void*) shim_malloc_good_size);
    patch_abs(SIM_CACHE_BASE + 0x00e8ae0, (void*) shim_zone_malloc);   // __malloc_zone_malloc
    patch_abs(SIM_CACHE_BASE + 0x00e8d24, (void*) shim_zone_calloc);   // __malloc_zone_calloc
    patch_abs(SIM_CACHE_BASE + 0x00e8f18, (void*) shim_zone_valloc);   // __malloc_zone_valloc
    patch_abs(SIM_CACHE_BASE + 0x00e90b0, (void*) shim_zone_realloc);  // __malloc_zone_realloc
    {
        // malloc_zone_memalign: far branch at the entry, never returns to the
        // original body (the replacement returns to the caller directly).
        uintptr_t t = SIM_CACHE_BASE + 0x0e9424;
        size_t pg = (size_t) getpagesize();
        void* page = (void*) (t & ~(uintptr_t) (pg - 1));
        if (mprotect(page, pg, PROT_READ | PROT_WRITE | PROT_EXEC) == 0) {
            uint32_t* w = (uint32_t*) t;
            w[0] = 0x58000050u;
            w[1] = 0xd61f0200u;
            *(uintptr_t*) (t + 8) = (uintptr_t) shim_malloc_zone_memalign;
            __builtin___clear_cache((char*) t, (char*) (t + 16));
            mprotect(page, pg, PROT_READ | PROT_EXEC);
            static const char msg[] = "MALLOCSHIM-ZMEMALIGN\n";
            write(2, msg, sizeof(msg) - 1);
        }
    }
    patch_abs(SIM_CACHE_BASE + 0x00e9228, (void*) shim_zone_free);
    patch_abs(SIM_CACHE_BASE + 0x00e9300, (void*) shim_default_zone);
    // Neutralize the shared-cache abort() body too: internal libsystem
    // callers (__assert_rtn, libdispatch) jump straight to it, and its
    // pthread_kill(SIGABRT) becomes a host tgkill that kills launchd_sim.
    patch_abs(SIM_CACHE_BASE + 0x8378658, (void*) shim_abort);
    // Fill a malloc_zone_t with the shim allocator and publish it as the
    // cache's first zone, so the unnamed zone helper does not dereference poison.
    uintptr_t* z = (uintptr_t*) g_zone;
    z[2] = (uintptr_t) shim_zone_size;
    z[3] = (uintptr_t) shim_zone_malloc;
    z[4] = (uintptr_t) shim_zone_calloc;
    z[5] = (uintptr_t) shim_zone_valloc;
    z[6] = (uintptr_t) shim_zone_free;
    z[7] = (uintptr_t) shim_zone_realloc;
    z[8] = (uintptr_t) shim_zone_free;
    z[9] = (uintptr_t) "SimuWeb";
    // Extended (version >= 4) zone fields. libmalloc's malloc_zone_memalign
    // dispatches through zone->memalign; leaving that slot NULL made
    // SpringBoard crash at pc=0 right after applicationDidFinishLaunching.
    ((uint32_t *) z)[22] = 4;                 /* version */
    z[12] = (uintptr_t) shim_zone_memalign;   /* memalign */
    z[13] = (uintptr_t) shim_zone_free;       /* free_definite_size */
    z[14] = (uintptr_t) shim_zone_register;   /* pressure_relief (no-op) */
    static uintptr_t zones[64];
    // Publish an array that covers the cache's own malloc_num_zones count
    // (0x22d928320 in 27.3). A one-element array left the count at its original value,
    // so zone walkers (MTLCompilerService's ProbGuard check) read past the end
    // and reached an entry whose zone_name is NULL; that crashed the compiler
    // service in strncmp before any shader could be compiled.
    uint32_t nz = *(volatile uint32_t*) 0x22d928320;
    if (nz < 1 || nz > 64)
        nz = 1;
    for (uint32_t i = 0; i < nz; i++)
        zones[i] = (uintptr_t) g_zone;
    uintptr_t slot = 0x22d920148ULL;
    uintptr_t spage = slot & ~(uintptr_t) 0xfff;
    if (mprotect((void*) spage, 0x1000, PROT_READ | PROT_WRITE) == 0) {
        *(uintptr_t*) slot = (uintptr_t) zones;
        *(volatile uint32_t*) 0x22d928320 = nz;
        static const char msg[] = "MALLOCSHIM-GLOBAL\n";
        write(2, msg, sizeof(msg) - 1);
    }
    // No BackBoard/display service is running yet. Report display start success
    // (mov w0,#1; ret) so UIKit can continue to scene/window setup.
    // Make malloc_default_zone return the shim zone through a mapped slot.
    void* zp = mmap((void*) 0x234000000ULL, 0x1000, PROT_READ | PROT_WRITE,
                    MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    if (zp != MAP_FAILED) {
        *(uintptr_t*) 0x234000000ULL = (uintptr_t) g_zone;
        g_gap_zone_page = 0x234000000ULL;
        patch_load_ptr(0x1c00e8130ULL, 0x234000000ULL, 0); // malloc_default_zone
    }
    patch_insns(0x1c8fc1640ULL, 0x52800020u, 0xd65f03c0u); // BKSDisplayServicesStart
    static const char bks[] = "MALLOCSHIM-BKS\n";
    int ldap = patch_ldapr_image(0x1e6d11000ULL); // libdispatch preferred base (27.3)
    ldap += patch_libdispatch_image();
    ldap += patch_named_images();
    patch_configd_host_store();
    if (g_exe_path[0] && str_contains(g_exe_path, "SpringBoard"))
        _dyld_register_func_for_add_image(patch_ldapr_added);
    // FrontBoardServices 27.2 hits a fatal trap stub while SpringBoard is
    // bringing up the display. The trap is handled in crash_handler by
    // unwinding the frame (the old `ret` patch self-looped because LR was the
    // trap address).
    {
        static const char fp[] = "MALLOCSHIM-FBS-UNWIND-HOOK\n";
        write(2, fp, sizeof(fp) - 1);
    }
    // GraphicsServices' _GSRegisterPurpleNamedPortInPrivateNamespace logs
    // "Couldn't register ... with the bootstrap server" and aborts when the
    // Purple port is already owned by launchd (it is, via the service's
    // MachServices). The port is still usable through launchd, so skip the
    // fatal `bl abort` at GraphicsServices+0x1924 instead of terminating the
    // process (applies to backboardd, SpringBoard and launchd_sim alike).
    patch_insn1(0x21d7a8924ULL, 0xd503201f); // nop
    {
        static const char gs[] = "MALLOCSHIM-GS-PURPLE-NOABORT\n";
        write(2, gs, sizeof(gs) - 1);
    }
    // launchd_sim reaches mach_port_set_attributes through a local mach-trap
    // stub (a direct `bl`), not the interposed libsystem symbol, so the
    // interposer's KERN_SUCCESS is bypassed: the call returns
    // KERN_INVALID_VALUE (0x11) for MACH_PORT_LIMITS_INFO and launchd_sim
    // aborts at __TEXT+0xfc4c ("assertion failed: launchd_sim + 64592 ...
    // 0x11"), taking the simulator userspace down with it. Force the success
    // edge at __TEXT+0xfc44 (`cbz w0, +0xc` -> `b +0xc`) so the advisory
    // limit failure is ignored.
    if (g_exe_path[0] && str_contains(g_exe_path, "launchd_sim")) {
        uintptr_t a = 0x10000fc44ULL;
        uint32_t old = *(uint32_t*) a;
        if (old == 0x34000060u) {
            patch_insn1(a, 0x14000003u); // b 0x10000fc50 (continue)
            static const char lp[] = "MALLOCSHIM-LAUNCHD-SETATTR-SKIP\n";
            write(2, lp, sizeof(lp) - 1);
        } else {
            static const char lf[] = "MALLOCSHIM-LAUNCHD-SETATTR-UNEXPECTED ";
            write(2, lf, sizeof(lf) - 1);
            puthex(old);
        }
    }
    // libobjc's lock slow path executes LDAPR in two hot sites:
    //   cache+0x5f8c0: ldapr x0,[x8]
    //   cache+0x6028c: ldapr x21,[x8]
    // kwemu has no LDAPR, and the SIGILL/interrupt-exit handshake can
    // deadlock dserver before SpringBoard's constructor. Patch these exact
    // words to LDAR; do not rewrite the whole image.
    // 27.3 libobjc has 27 LDAPR sites; patch_named_images scans the image instead of
    // patching fixed offsets (the 27.2 sites moved).
    // libc++/libc++abi use LDAPRB in their atomics; kwemu traps there too.
    // These are the two sites seen in launchctl/SpringBoard logs.
    patch_insn1(0x1d4553224ULL, 0x08dffd08u);
    patch_insn1(0x25970dea0ULL, 0x08dffc08u);
    {
        static const char ob[] = "MALLOCSHIM-LIBCXX-LDAPR\n";
        write(2, ob, sizeof(ob) - 1);
    }
    // The libdispatch trap is common to launchctl, configd and metalhostd.
    // Its address is in the loaded shared cache, not the on-disk introspection
    // dylib, so do not patch it blindly; the crash record logs the instruction
    // word at pc for the next experiment.
    static const char ldp[] = "MALLOCSHIM-LDAPR-IMAGE ";
    write(2, ldp, sizeof(ldp) - 1);
    puthex((uintptr_t) ldap);
    write(2, bks, sizeof(bks) - 1);

}
