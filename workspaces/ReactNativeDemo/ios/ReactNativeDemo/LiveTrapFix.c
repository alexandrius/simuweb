// Minimal SIGILL adapter for the prebuilt React Native shell on kwemu/WASM.
//
// Hermes executes ARMv8.3 FJCVTZS (JavaScript ToInt32); kwemu traps it as
// SIGILL. mallocshim already installs a raw Linux SIGILL handler for its own
// instruction emulations; this installs a small front handler after launch
// that emulates FJCVTZS and chains every other signal to the existing handler.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

struct raw_ksa {
  void* handler;
  unsigned long flags;
  void* restorer;
  unsigned long mask;
};

static struct raw_ksa g_old;
static int g_installed;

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
  return (int)raw_syscall4(134, (long)sig, (long)act, (long)old, 8);
}

__attribute__((naked)) static void raw_restorer(void) {
  __asm__ volatile("mov x8, #139\n svc #0\n");
}

static unsigned find_fpsimd(void* lv) {
  unsigned char* l = (unsigned char*)lv;
  uint32_t off = 0x1d0;
  while (off + 8 <= 0x11c0) {
    uint32_t magic = *(uint32_t*)(l + off);
    uint32_t size = *(uint32_t*)(l + off + 4);
    if (!magic || !size) break;
    if (magic == 0x46508001u) return off;
    off += size;
  }
  return 0;
}

static void fjcvtzs_handler(int lsig, void* lsi, void* lv) {
  if (lsig == 4 && lv) {
    unsigned char* l = (unsigned char*)lv;
    uint64_t pc = *(uint64_t*)(l + 0x1b8);
    if (pc) {
      uint32_t insn = *(uint32_t*)(uintptr_t)pc;
      if ((insn & 0xfffffc00u) == 0x1e7e0000u) {
        uint64_t* x = (uint64_t*)(l + 0xb8);
        unsigned rd = insn & 0x1f;
        unsigned rn = (insn >> 5) & 0x1f;
        unsigned fpoff = find_fpsimd(lv);
        uint64_t bits = fpoff ? *(uint64_t*)(l + fpoff + 0x10 + rn * 16) : 0;
        uint64_t sign = bits >> 63;
        unsigned exp = (unsigned)((bits >> 52) & 0x7ffu);
        uint64_t frac = bits & 0x000fffffffffffffULL;
        uint32_t mag = 0;
        int exact = 0;
        if (exp == 0x7ffu) {
          mag = 0;
          exact = 0;
        } else if (exp == 0) {
          mag = 0;
          exact = (!sign && frac == 0) ? 1 : 0;
        } else {
          int e = (int)exp - 1023;
          uint64_t m = (1ULL << 52) | frac;
          if (e < 0) {
            mag = 0;
            exact = 0;
          } else if (e < 52) {
            int sh = 52 - e;
            uint64_t full = m >> sh;
            uint64_t rem = m & ((1ULL << sh) - 1);
            mag = (uint32_t)full;
            exact = (rem == 0) &&
                    (sign ? (full <= 0x80000000ULL) : (full <= 0x7fffffffULL));
          } else {
            int sh = e - 52;
            mag = (sh < 32) ? (uint32_t)(m << sh) : 0;
            exact = 0;
          }
        }
        uint32_t result = sign ? (0u - mag) : mag;
        if (rd != 31) x[rd] = (uint64_t)result;
        uint32_t cpsr = *(uint32_t*)(l + 0x1c0) & ~(0xfu << 28);
        if (exact) cpsr |= (1u << 30);
        *(uint32_t*)(l + 0x1c0) = cpsr;
        *(uint64_t*)(l + 0x1b8) = pc + 4;
        return;
      }
    }
  }
  typedef void (*raw_handler_t)(int, void*, void*);
  raw_handler_t old = (raw_handler_t)g_old.handler;
  if (old && old != (raw_handler_t)fjcvtzs_handler) {
    old(lsig, lsi, lv);
  } else if (g_old.handler) {
    raw_rt_sigaction(4, &g_old, NULL);
  }
}

__attribute__((used)) void simuweb_install_fjcvtzs(void) {
  if (g_installed) return;
  struct raw_ksa cur;
  memset(&cur, 0, sizeof(cur));
  if (raw_rt_sigaction(4, NULL, &cur) != 0) return;
  g_old = cur;
  struct raw_ksa act = cur;
  act.handler = (void*)fjcvtzs_handler;
  if (!act.restorer) act.restorer = (void*)raw_restorer;
  act.flags |= 0x04000004UL;
  raw_rt_sigaction(4, &act, NULL);
  g_installed = 1;
}
