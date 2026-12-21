#define _DARWIN_C_SOURCE 1
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <stdlib.h>
#include <stdint.h>
#include <unistd.h>
#include <signal.h>
#include <ucontext.h>
#include <fcntl.h>
#include <errno.h>
#include <dlfcn.h>
#include <mach-o/dyld.h>

static FILE *g_f;
static void lg(const char *fmt, ...) { if (!g_f) return; va_list ap; va_start(ap, fmt); vfprintf(g_f, fmt, ap); va_end(ap); fflush(g_f); }
static const char *cn(id o) {
    if (!o) return "(nil)";
    uintptr_t u = (uintptr_t)o;
    if (u < 0x100000000UL || u > 0x00007fffffffffffUL) return "(badptr)";
    Class c = object_getClass(o);
    if (!c) return "(noclass)";
    const char *n = class_getName(c);
    return n ? n : "(?)";
}
static void *pp(unsigned long off) { return *(void **)(0xc36000000UL + off); }

// ---- async-signal-safe diagnostic logger to fd 2 ----
static int g_sigfd = -1;
static void sw(const char *s, size_t n) { int fd = g_sigfd >= 0 ? g_sigfd : 2; ssize_t r = write(fd, s, n); (void)r; }
static void puthex(uintptr_t v) {
    char b[18];
    for (int i = 0; i < 16; i++) { int d = (v >> (60 - 4*i)) & 0xf; b[i] = d < 10 ? '0'+d : 'a'+d-10; }
    sw(b, 16);
}
static void emit1(const char *tag, uintptr_t a) { sw(tag, strlen(tag)); puthex(a); sw("\n", 1); }
static void emit2(const char *tag, uintptr_t a, uintptr_t b) { sw(tag, strlen(tag)); puthex(a); sw(" ", 1); puthex(b); sw("\n", 1); }
static void emit3(const char *tag, uintptr_t a, uintptr_t b, uintptr_t c) { sw(tag, strlen(tag)); puthex(a); sw(" ", 1); puthex(b); sw(" ", 1); puthex(c); sw("\n", 1); }
static void emit4(const char *tag, uintptr_t a, uintptr_t b, uintptr_t c, uintptr_t d) { sw(tag, strlen(tag)); puthex(a); sw(" ", 1); puthex(b); sw(" ", 1); puthex(c); sw(" ", 1); puthex(d); sw("\n", 1); }

static struct sigaction g_old[128];
static volatile int g_traps, g_crashes, g_ill;
static void bt_from(uintptr_t fp, uintptr_t sp) {
    uintptr_t cur = fp;
    for (int i = 0; i < 28; i++) {
        if (cur < 0x100000000UL || cur > 0x00007fffffffffffUL || (cur & 7)) break;
        if (i == 0) {
            if (cur < sp || cur - sp > 0x4000000UL) break;
        } else {
            if (cur <= fp || cur - fp > 0x4000000UL) break;
        }
        uintptr_t prev = 0, ra = 0;
        memcpy(&prev, (void*)cur, 8);
        memcpy(&ra, (void*)(cur + 8), 8);
        emit3("P24-BT", (uintptr_t)i, ra, cur);
        if (!prev || prev <= cur || (prev & 7)) break;
        cur = prev;
    }
}
static void probe_sig(int sig, siginfo_t *si, void *ctx) {
    ucontext_t *uc = (ucontext_t*)ctx;
    uintptr_t pc = (uintptr_t)uc->uc_mcontext->__ss.__pc;
    uintptr_t lr = (uintptr_t)uc->uc_mcontext->__ss.__lr;
    uintptr_t sp = (uintptr_t)uc->uc_mcontext->__ss.__sp;
    uintptr_t fp = (uintptr_t)uc->uc_mcontext->__ss.__fp;
    int do_log = 0;
    if (sig == SIGTRAP) { do_log = (g_traps++ < 24); }
    else if (g_crashes++ == 0) do_log = 1;
    if (do_log) {
        emit4("P24-SIG sig pc lr sp fp", (uintptr_t)sig, pc, lr, sp);
        emit1("P24-SIG fp", fp);
        if (sig != SIGTRAP) {
            emit1("P24-SIG fault", (uintptr_t)(si ? si->si_addr : 0));
            uintptr_t x[32];
            for (int i = 0; i < 29; i++) x[i] = (uintptr_t)uc->uc_mcontext->__ss.__x[i];
            emit4("P24-REG x0 x1 x2 x3", x[0], x[1], x[2], x[3]);
            emit4("P24-REG x4 x5 x19 x20", x[4], x[5], x[19], x[20]);
            emit4("P24-REG x21 x22 x23 x24", x[21], x[22], x[23], x[24]);
            emit4("P24-REG x25 x26 x27 x28", x[25], x[26], x[27], x[28]);
        }
        // Try x29/fp frame chain; if fp looks invalid use LR only
        bt_from(fp, sp);
        // Also if fp chain length 0, walk from sp (some functions use sp-based frames)
        if (!fp || fp < sp || fp > sp + 0x4000000UL) bt_from(sp, sp);
    }
    struct sigaction *o = &g_old[sig];
    if (o->sa_flags & SA_SIGINFO) {
        if (o->sa_sigaction && o->sa_sigaction != (void*)probe_sig) { o->sa_sigaction(sig, si, ctx); return; }
    } else {
        if (o->sa_handler == SIG_IGN) return;
        if (o->sa_handler && o->sa_handler != (void*)probe_sig) { o->sa_handler(sig); return; }
    }
    signal(sig, SIG_DFL);
}
static int (*g_real_sa)(int, const struct sigaction*, struct sigaction*);
static void install_sigs(void) {
    // Read MALLOCSHIM's g_real_sigaction_fn (it resolves the real libsystem sigaction).
    void *p = NULL;
    uintptr_t slot = 0x50f000000UL + 0x19138;
    memcpy(&p, (void*)slot, sizeof p);
    g_real_sa = (int (*)(int, const struct sigaction*, struct sigaction*))p;
    lg("SIGINSTALL slot=%p real_sa=%p direct=%p\n", (void*)slot, (void*)p, (void*)&sigaction);
    if (!g_real_sa) return;
    struct sigaction sa; memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = probe_sig; sigemptyset(&sa.sa_mask); sa.sa_flags = SA_SIGINFO | SA_NODEFER;
    int sigs[] = { SIGSEGV, SIGBUS, SIGTRAP, SIGILL, SIGABRT };
    for (unsigned i = 0; i < sizeof(sigs)/sizeof(sigs[0]); i++) {
        int s = sigs[i];
        memset(&g_old[s], 0, sizeof g_old[s]);
        int r0 = g_real_sa(s, NULL, &g_old[s]);
        int r1 = g_real_sa(s, &sa, NULL);
        struct sigaction chk; memset(&chk, 0, sizeof chk);
        int r2 = g_real_sa(s, NULL, &chk);
        lg("SIGINSTALL sig=%d old=%p oldflags=%x r0=%d r1=%d now=%p r2=%d\n", s, (void*)g_old[s].sa_sigaction, (unsigned)g_old[s].sa_flags, r0, r1, (void*)chk.sa_sigaction, r2);
    }
}
static IMP g_origApply, g_origPrepare, g_origComplete;
static void hook_didApply(id self, SEL _cmd, id scene, id ctx) {
    uintptr_t s = (uintptr_t)scene;
    int bad = (s < 0x100000000UL || s > 0x00007fffffffffffUL);
    if (bad) { lg("HOOK didApply INVALID self=%p/%s scene=%p ctx=%p\n", (__bridge void*)self, cn(self), (__bridge void*)scene, (__bridge void*)ctx); emit3("P24-HOOK-BAD didApply scene ctx self", s, (uintptr_t)ctx, (uintptr_t)self); return; }
    ((void(*)(id, SEL, id, id))g_origApply)(self, _cmd, scene, ctx);
}
static int g_dp_log, g_dp_fixed, g_dp_skip;
static void *read_ivar_ptr(id obj, size_t off) {
    void *v = NULL; memcpy(&v, (char *)(__bridge void *)obj + off, sizeof v); return v;
}
static void write_ivar_ptr(id obj, size_t off, void *v) {
    memcpy((char *)(__bridge void *)obj + off, &v, sizeof v);
}
static int didprepare_apply_fix(id self_, const char *tag) {
    // FBSceneWorkspace _identifier at 0x58; _processManager at 0x8.
    id ident = (__bridge id)read_ivar_ptr(self_, 0x58);
    id pm = (__bridge id)read_ivar_ptr(self_, 0x8);
    id ed = nil;
    if (pm) { ed = ((id(*)(id,SEL))objc_msgSend)(pm, sel_registerName("eventDispatcher")); }
    // FBWorkspaceEventDispatcher _domain at 0x8; FBWorkspaceDomain _reconnectableWorkspaces at 0x78.
    id domain = ed ? (__bridge id)read_ivar_ptr(ed, 0x8) : nil;
    id rec = domain ? (__bridge id)read_ivar_ptr(domain, 0x78) : nil;
    int has = 0;
    if (rec && ident) has = (int)((BOOL(*)(id,SEL,id))objc_msgSend)(rec, sel_registerName("containsObject:"), ident);
    int fixed = 0;
    if (!has && ident) {
        if (!domain) {
            if (g_dp_log < 20) { g_dp_log++; lg("DIDPREP_NODOM %s self=%p ident=%s pm=%p ed=%p domain=nil rec=nil\\n", tag, (__bridge void*)self_, ident ? [[ident description] UTF8String] : "(nil)", (__bridge void*)pm, (__bridge void*)ed); }
            return 0;
        }
        NSMutableSet *ns = rec ? [rec mutableCopy] : [NSMutableSet set];
        if (!ns) ns = [NSMutableSet set];
        if (ident) [ns addObject:ident];
        // Keep alive via autorelease pool/assoc? Write strong ivar via object_setIvar.
        Ivar iv = class_getInstanceVariable(object_getClass(domain), "_reconnectableWorkspaces");
        if (iv) object_setIvar(domain, iv, ns);
        else write_ivar_ptr(domain, 0x78, (__bridge void *)ns);
        rec = ns; has = 1; fixed = 1; g_dp_fixed++;
        lg("FIX_RECONNECT %s self=%p ident=%s domain=%p oldrec=%p newrec=%s\\n", tag, (__bridge void*)self_, ident ? [[ident description] UTF8String] : "(nil)", (__bridge void*)domain, (__bridge void*)rec, [[ns description] UTF8String]);
    }
    if (g_dp_log < 20) {
        g_dp_log++;
        lg("DIDPREP %s self=%p ident=%s pm=%p/%s ed=%p/%s domain=%p/%s rec=%p/%s has=%d fixed=%d\\n",
           tag, (__bridge void*)self_, ident ? [[ident description] UTF8String] : "(nil)", (__bridge void*)pm, cn(pm),
           (__bridge void*)ed, cn(ed), (__bridge void*)domain, cn(domain), (__bridge void*)rec, rec ? [[rec description] UTF8String] : "(nil)", has, fixed);
    }
    return has;
}
static void hook_didPrepare(id self, SEL _cmd, id scene, id ctx) {
    uintptr_t s = (uintptr_t)scene;
    int bad = (s < 0x100000000UL || s > 0x00007fffffffffffUL);
    if (bad) { lg("HOOK didPrepare INVALID scene=%p ctx=%p\\n", (__bridge void*)scene, (__bridge void*)ctx); return; }
    int ok = didprepare_apply_fix(self, "prep");
    if (!ok) { g_dp_skip++; if (g_dp_skip < 20) lg("SKIP_PREP self=%p scene=%p ctx=%p skip=%d\\n", (__bridge void*)self, (__bridge void*)scene, (__bridge void*)ctx, g_dp_skip); return; }
    ((void(*)(id, SEL, id, id))g_origPrepare)(self, _cmd, scene, ctx);
}
static void hook_didComplete(id self, SEL _cmd, id scene, id ctx) {
    uintptr_t s = (uintptr_t)scene;
    int bad = (s < 0x100000000UL || s > 0x00007fffffffffffUL);
    if (bad) { lg("HOOK didComplete INVALID scene=%p ctx=%p\n", (__bridge void*)scene, (__bridge void*)ctx); return; }
    ((void(*)(id, SEL, id, id))g_origComplete)(self, _cmd, scene, ctx);
}

static IMP g_origWin;
static int g_sys_skip = 0;
static void sw_winSend(id self, SEL _cmd, UIEvent *ev) {
    const char *wn = cn(self);
    if (strstr(wn, "_UISystemGestureWindow")) { if (!g_sys_skip) { g_sys_skip = 1; lg("SKIP_SYSGEST\n"); } return; }
    if (ev && ev.type == UIEventTypeTouches) {
        UITouch *t = ev.allTouches.anyObject;
        CGPoint p = t ? [t locationInView:(UIWindow*)self] : CGPointZero;
        UIView *hit = nil; @try { hit = [(UIWindow*)self hitTest:p withEvent:ev]; } @catch (__unused NSException *e) {}
        lg("TOUCH win=%p/%s phase=%ld pt=(%.1f,%.1f) hit=%p/%s\n", (__bridge void*)self, wn, t ? (long)t.phase : -1L, p.x, p.y, (__bridge void*)hit, cn(hit));
    }
    ((void(*)(id, SEL, UIEvent *))g_origWin)(self, _cmd, ev);
}

#ifndef SIMUWEB_APPSHIM_DYLIB
#define SIMUWEB_APPSHIM_DYLIB "/Volumes/SystemRoot/work/appshim.dylib"
#endif

static id enrich_launch_env(id d) {
    NSMutableDictionary *m = d ? [d mutableCopy] : [NSMutableDictionary dictionary];
    if (!m) m = [NSMutableDictionary dictionary];
    [m setObject:@"com.apple.iconservices" forKey:@"SIMUWEB_NSXPC_NIL"];
    [m setObject:@"com.apple.iconservices" forKey:@"SIMUWEB_XPC_FAILFAST_SELF"];
    [m removeObjectForKey:@"SIMUWEB_XPC_FAILFAST_SELF_ONLY"];
    [m setObject:@"" forKey:@"SIMUWEB_XPC_TRACE_MATCH"];
    id ins = [m objectForKey:@"DYLD_INSERT_LIBRARIES"];
    NSString *shim = @SIMUWEB_APPSHIM_DYLIB;
    if (![ins isKindOfClass:[NSString class]] || [(NSString*)ins length] == 0)
        [m setObject:shim forKey:@"DYLD_INSERT_LIBRARIES"];
    else if (![(NSString*)ins containsString:shim])
        [m setObject:[(NSString*)ins stringByAppendingFormat:@":%@", shim] forKey:@"DYLD_INSERT_LIBRARIES"];
    return [m copy];
}
static IMP g_fbec_get, g_fbec_set, g_rbs_get, g_rbs_set;
static id h_fbec_get(id self, SEL _cmd) { return enrich_launch_env(((id(*)(id,SEL))g_fbec_get)(self,_cmd)); }
static void h_fbec_set(id self, SEL _cmd, id d) { ((void(*)(id,SEL,id))g_fbec_set)(self,_cmd,enrich_launch_env(d)); }
static id h_rbs_get(id self, SEL _cmd) { return enrich_launch_env(((id(*)(id,SEL))g_rbs_get)(self,_cmd)); }
static void h_rbs_set(id self, SEL _cmd, id d) { ((void(*)(id,SEL,id))g_rbs_set)(self,_cmd,enrich_launch_env(d)); }
static void install_env_hooks(void) {
    Class c = objc_getClass("FBProcessExecutionContext");
    if (c) {
        Method g = class_getInstanceMethod(c, sel_registerName("environment"));
        Method s = class_getInstanceMethod(c, sel_registerName("setEnvironment:"));
        if (g) g_fbec_get = method_setImplementation(g, (IMP)h_fbec_get);
        if (s) g_fbec_set = method_setImplementation(s, (IMP)h_fbec_set);
        lg("ENV_HOOK FBProcessExecutionContext get=%p/%p set=%p/%p\n", (void*)g, (void*)g_fbec_get, (void*)s, (void*)g_fbec_set);
    } else lg("ENV_HOOK no FBProcessExecutionContext\n");
    Class r = objc_getClass("RBSLaunchContext");
    if (r) {
        Method g = class_getInstanceMethod(r, sel_registerName("environment"));
        Method s = class_getInstanceMethod(r, sel_registerName("setEnvironment:"));
        if (g) g_rbs_get = method_setImplementation(g, (IMP)h_rbs_get);
        if (s) g_rbs_set = method_setImplementation(s, (IMP)h_rbs_set);
        lg("ENV_HOOK RBSLaunchContext get=%p/%p set=%p/%p\n", (void*)g, (void*)g_rbs_get, (void*)s, (void*)g_rbs_set);
    } else lg("ENV_HOOK no RBSLaunchContext\n");
}
static uintptr_t hook_axSend(id self, SEL _cmd, id msg, void *errOut) {
    (void)self; (void)msg;
    if (errOut) *(void**)errOut = 0;
    return 0;
}
static IMP g_out_imp, g_err_imp;
static void install_applog_urls(void) {
    Class c = objc_getClass("FBProcessExecutionContext");
    if (!c) { lg("APPLOG no class\n"); return; }
    id (^ob)(id) = ^id(id self_){ (void)self_; return [NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/appout.log"]; };
    id (^eb)(id) = ^id(id self_){ (void)self_; return [NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/apperr.log"]; };
    g_out_imp = imp_implementationWithBlock(ob);
    g_err_imp = imp_implementationWithBlock(eb);
    SEL so = sel_registerName("standardOutputURL"), se = sel_registerName("standardErrorURL");
    Method mo = class_getInstanceMethod(c, so), me = class_getInstanceMethod(c, se);
    if (mo) method_setImplementation(mo, g_out_imp);
    if (me) method_setImplementation(me, g_err_imp);
    lg("APPLOG_SWZ out=%p err=%p\n", (void*)mo, (void*)me);
}
__attribute__((constructor)) static void probe10_init(void) {
    const char *cur = getenv("SIMUWEB_NSXPC_NIL");
    char buf[768];
    snprintf(buf, sizeof buf, "com.apple.iconservices");
    setenv("SIMUWEB_NSXPC_NIL", buf, 1);
    if (cur) lg("OLD_NIL=%s\n", cur);
    g_sigfd = open("/Volumes/SystemRoot/work/swprobe24.sig.log", O_WRONLY|O_CREAT|O_APPEND, 0644);
    g_f = fopen("/Volumes/SystemRoot/work/swprobe24.log", "a");
    if (!g_f) g_f = fopen("/work/swprobe24.log", "a");
    install_sigs();
    if (!g_f) return;
    lg("\nP24 start pid=%d nil=%s\n", (int)getpid(), buf);
    Class wsc = objc_getClass("FBSceneWorkspace");
    if (wsc) {
        Method m;
        m = class_getInstanceMethod(wsc, sel_registerName("scene:didApplyUpdate:"));
        if (m) g_origApply = method_setImplementation(m, (IMP)hook_didApply);
        m = class_getInstanceMethod(wsc, sel_registerName("scene:didPrepareUpdate:"));
        if (m) g_origPrepare = method_setImplementation(m, (IMP)hook_didPrepare);
        m = class_getInstanceMethod(wsc, sel_registerName("scene:didCompleteUpdate:"));
        if (m) g_origComplete = method_setImplementation(m, (IMP)hook_didComplete);
        lg("SWZ workspace apply=%p prepare=%p complete=%p\n", (void*)g_origApply, (void*)g_origPrepare, (void*)g_origComplete);
    }

    UIView *homeRoot = (__bridge UIView *)pp(0x28910);
    UIWindow *probe = (__bridge UIWindow *)pp(0x28940);
    UIWindow *homeWin = (__bridge UIWindow *)pp(0x28900);
    UIView *tv = (__bridge UIView *)pp(0x288d0);
    UIView *marker = (__bridge UIView *)pp(0x288c8);
    @try {
        if (homeRoot && homeWin) {
            if (homeRoot.superview != homeWin) { [homeRoot removeFromSuperview]; homeRoot.frame = homeWin.bounds; [homeWin addSubview:homeRoot]; }
            homeRoot.hidden = NO; homeRoot.alpha = 1.0; homeRoot.userInteractionEnabled = YES;
            homeWin.hidden = NO; homeWin.alpha = 1.0; homeWin.userInteractionEnabled = YES;
            lg("ATTACH homeRoot=%p/%s super=%p/%s win=%p/%s subs=%lu\n", (__bridge void*)homeRoot, cn(homeRoot), (__bridge void*)homeRoot.superview, cn(homeRoot.superview), (__bridge void*)homeWin, cn(homeWin), (unsigned long)homeRoot.subviews.count);
        }
        if (probe) { probe.userInteractionEnabled = NO; if (probe.rootViewController && probe.rootViewController.view) probe.rootViewController.view.userInteractionEnabled = NO; }
        if (tv) tv.userInteractionEnabled = NO;
        if (marker) { marker.hidden = YES; marker.userInteractionEnabled = NO; }
    } @catch (NSException *ex) { lg("ATTACH EXC %s\n", [[ex description] UTF8String]); }
    Method mw = class_getInstanceMethod([UIWindow class], @selector(sendEvent:));
    if (mw) { g_origWin = method_setImplementation(mw, (IMP)sw_winSend); lg("SWZ sendEvent orig=%p\n", (void*)g_origWin); }
    install_applog_urls();
    install_env_hooks();
    { Class axc = objc_getClass("AXIPCClient"); if (axc) { Method am = class_getInstanceMethod(axc, sel_registerName("sendMessage:withError:")); if (am) { method_setImplementation(am, (IMP)hook_axSend); lg("AXIPC_SWZ %p\n", (void*)am); } else lg("AXIPC no method\n"); } else lg("AXIPC no class\n"); }
    lg("P24 ready pid=%d\n", (int)getpid());
}
