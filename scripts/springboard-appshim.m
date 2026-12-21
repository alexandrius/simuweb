// appshim v18 -- in-app shim for the live simulator's Preferences (Settings) app.
// Loaded by /work/stderr-log.dylib when Preferences execs. Provides:
//   * real in-app IOHID touch injection from /work/app-touch.log
//   * UI capture to /work/app-frame.png (window/drawViewHierarchy/root, tunable scale)
//   * honest lifecycle files: app-focus (frontmost+ready), app-ready, app-heartbeat
//   * readiness gated on UIApplicationStateActive + scene ForegroundActive
//   * single settled capture after touch end (~500 ms) instead of 2 captures
#define _DARWIN_C_SOURCE 1
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <mach/mach_time.h>
#include <dlfcn.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <IOSurface/IOSurfaceRef.h>
#include <ImageIO/ImageIO.h>

#define WORKDIR "/Volumes/SystemRoot/work"
// Temps mailbox shared with the host bridge's in-namespace perl helper.
// tmpfs is coherent & low-latency (unlike 9p host->guest file updates, whose
// inode attr cache can hide appends for seconds).
#define TOUCH_MAILBOX WORKDIR "/device-a64/data/tmp/simuweb-app-touch.log"
#define HEARTBEAT_FILE WORKDIR "/app-heartbeat"
#define APP_VERSION "APPSHIM19.4"
#define CAPTURE_DELAY_MS 30

static long long now_ms(void) {
    struct timeval tv; gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000LL + tv.tv_usec / 1000;
}
static void lg(const char *fmt, ...) {
    char b[1200];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (n > 0) write(2, b, n < (int)sizeof b ? (size_t)n : sizeof b - 1);
}

static int raw_write_cpath(const char *path, const void *bytes, size_t len) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return -1;
    const uint8_t *buf = (const uint8_t *)bytes;
    size_t left = len, off = 0;
    while (left > 0) {
        ssize_t n = write(fd, buf + off, left);
        if (n <= 0) { close(fd); return -1; }
        off += (size_t)n; left -= (size_t)n;
    }
    close(fd);
    return 0;
}
static void touch_flag(const char *name) {
    char p[256];
    snprintf(p, sizeof p, WORKDIR "/%s", name);
    int fd = open(p, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) close(fd);
}
static void remove_flag(const char *name) {
    char p[256];
    snprintf(p, sizeof p, WORKDIR "/%s", name);
    unlink(p);
}

static IMP g_orig_add_animation;
static volatile long g_anim_dropped;
__attribute__((unused)) static void hook_add_animation(id self, SEL _cmd, id anim, id key) {
    // Swallow CoreAnimation animations: SwiftUI/UIKit page transitions on this
    // 1-vCPU software renderer otherwise spend 17-100 s rendering transition
    // frames while the main thread waits. Model layer values are already final,
    // so dropping the animation snaps to the destination page immediately.
    long n = ++g_anim_dropped;
    if (n <= 8) lg("ANIM_DROPPED n=%ld key=%s ts=%lld\n", n, key ? [[key description] UTF8String] : "(nil)", now_ms());
    (void)self; (void)anim;
}

static IMP g_orig_am_full;
static id hook_am_full(id self, SEL _cmd, id name, id bundle, long idiom, long lock, long allowMissing, long type) {
    id r = ((id(*)(id, SEL, id, id, long, long, long, long))g_orig_am_full)(self, _cmd, name, bundle, idiom, lock, 1, type);
    if (!r) lg("AM_FULL_NIL name=%s\n", name ? [[name description] UTF8String] : "(nil)");
    return r;
}

static int capture_now(const char *tag);

// ---- in-app HID touch injection ----
typedef void *(*hid_create_digitizer_t)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t,
                                        double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef void *(*hid_create_finger_t)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t,
                                     double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef void (*hid_append_t)(void *, void *, uint32_t);
typedef void (*hid_setint_t)(void *, uint32_t, int);
typedef void (*hid_setfloat_t)(void *, uint32_t, double);
static hid_create_digitizer_t g_hid_dig;
static hid_create_finger_t g_hid_fin;
static hid_append_t g_hid_app;
static hid_setint_t g_hid_setint;
static hid_setfloat_t g_hid_setfloat;
static int g_hid_ready;
static double g_px_w = 402.0, g_px_h = 874.0;
typedef void (*setdig_t)(void*, uint32_t, uint8_t, uint8_t, CFStringRef, double, float);
typedef void (*setsender_t)(void*, uint64_t);
static setdig_t g_setdig;
static setsender_t g_setsender;

static int hid_resolve(void) {
    if (g_hid_ready) return g_hid_ready;
    g_hid_dig = (hid_create_digitizer_t)dlsym(RTLD_DEFAULT, "IOHIDEventCreateDigitizerEvent");
    g_hid_fin = (hid_create_finger_t)dlsym(RTLD_DEFAULT, "IOHIDEventCreateDigitizerFingerEvent");
    g_hid_app = (hid_append_t)dlsym(RTLD_DEFAULT, "IOHIDEventAppendEvent");
    g_hid_setint = (hid_setint_t)dlsym(RTLD_DEFAULT, "IOHIDEventSetIntegerValue");
    g_hid_setfloat = (hid_setfloat_t)dlsym(RTLD_DEFAULT, "IOHIDEventSetFloatValue");
    g_setdig = (setdig_t)dlsym(RTLD_DEFAULT, "BKSHIDEventSetDigitizerInfo");
    if (!g_setdig) {
        void *h = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW);
        g_setdig = (setdig_t)dlsym(RTLD_DEFAULT, "BKSHIDEventSetDigitizerInfo");
        lg("HID setdig retry via dlopen(%p)\n", h);
    }
    g_setsender = (setsender_t)dlsym(RTLD_DEFAULT, "IOHIDEventSetSenderID");
    lg("HID resolve dig=%p fin=%p app=%p setint=%p setfloat=%p setdig=%p setsender=%p ts=%lld\n",
       (void*)g_hid_dig, (void*)g_hid_fin, (void*)g_hid_app, (void*)g_hid_setint, (void*)g_hid_setfloat,
       (void*)g_setdig, (void*)g_setsender, now_ms());
    if (g_hid_dig && g_hid_fin && g_hid_app && g_hid_setint) g_hid_ready = 1;
    return g_hid_ready;
}

static void hid_update_screen(void) {
    @autoreleasepool {
        UIApplication *app = [UIApplication sharedApplication];
        UIWindow *w = app.windows.firstObject;
        if (w) {
            CGSize sz = w.bounds.size;
            if (sz.width > 1 && sz.height > 1) {
                g_px_w = sz.width;
                g_px_h = sz.height;
            }
            lg("HID screen bounds=%.1fx%.1f pt-coords=%.1fx%.1f ts=%lld\n", (double)sz.width, (double)sz.height, g_px_w, g_px_h, now_ms());
        }
    }
}

static id g_fetcher;
static void find_fetcher(UIApplication *app) {
    if (g_fetcher) return;
    int total = 0;
    for (Class c = [UIApplication class]; c && c != [NSObject class]; c = class_getSuperclass(c)) {
        unsigned n = 0;
        Ivar *ivs = class_copyIvarList(c, &n);
        for (unsigned i = 0; i < n; i++) {
            const char *tn = ivar_getTypeEncoding(ivs[i]);
            if (!tn || tn[0] != '@') continue;
            total++;
            @try {
                id v = object_getIvar(app, ivs[i]);
                if (!v) continue;
                Class vc = object_getClass(v);
                const char *cn = vc ? class_getName(vc) : "?";
                if (strstr(cn, "EventFetcher")) {
                    lg("HIDFETCH ivar=%s class=%s ptr=%p\n", ivar_getName(ivs[i]), cn, (__bridge void*)v);
                    if (!g_fetcher) g_fetcher = v;
                }
            } @catch (NSException *e) {}
        }
        free(ivs);
    }
    void *fp = (__bridge void*)g_fetcher;
    lg("HIDFETCH scan ivars=%d fetcher=%p\n", total, fp);
    if (g_fetcher) {
        Class fc = object_getClass(g_fetcher);
        unsigned mn = 0;
        Method *ml = class_copyMethodList(fc, &mn);
        for (unsigned i = 0; i < mn; i++) {
            const char *sn = sel_getName(method_getName(ml[i]));
            if (strstr(sn, "HID") || strstr(sn, "ingest") || strstr(sn, "receive") || strstr(sn, "eventFetcher"))
                lg("HIDFETCH method %s imp=%p\n", sn, (void*)method_getImplementation(ml[i]));
        }
        free(ml);
        lg("HIDFETCH responds ingest=%d receive=%d methods=%u\n",
           (int)[g_fetcher respondsToSelector:NSSelectorFromString(@"ingestHIDEvent:")],
           (int)[g_fetcher respondsToSelector:NSSelectorFromString(@"_receiveHIDEvent:")], mn);
    }
}

static uint32_t g_cid;
static void resolve_cid(UIApplication *app) {
    if (g_cid) return;
    SEL csel = sel_registerName("_contextId");
    for (UIWindow *w in app.windows) {
        uint32_t c = 0;
        if ([w respondsToSelector:csel]) c = (uint32_t)((uintptr_t(*)(id,SEL))objc_msgSend)(w, csel);
        lg("HIDWIN win=%s key=%d hidden=%d cid=0x%x\n", class_getName(object_getClass(w)), (int)w.isKeyWindow, (int)w.hidden, c);
        if (c && (!g_cid || w.isKeyWindow)) g_cid = c;
    }
    if (!g_cid) {
        SEL ssel = sel_registerName("_contextId");
        for (UIWindow *w in app.windows) {
            id scene = w.windowScene;
            if (scene && [scene respondsToSelector:ssel]) {
                uint32_t c = (uint32_t)((uintptr_t(*)(id,SEL))objc_msgSend)(scene, ssel);
                if (c) { g_cid = c; lg("HIDWIN scene cid=0x%x\n", c); break; }
            }
        }
    }
    lg("HIDWIN selected cid=0x%x\n", g_cid);
}

static void inject_touch_phase(const char *mode, const char *phase, double nx, double ny) {
    if (!hid_resolve()) { lg("HIDINJ no symbols\n"); return; }
    UIApplication *app = [UIApplication sharedApplication];
    if (!app) { lg("HIDINJ no app\n"); return; }
    find_fetcher(app);
    int isDown = (strcmp(phase, "down") == 0);
    int isUp = (strcmp(phase, "up") == 0);
    uint32_t mask = isUp ? 0x06u : 0x07u;
    Boolean range = (Boolean)(isDown || !isUp);
    Boolean touch = (Boolean)(isDown || !isUp);
    if (strcmp(phase, "down") != 0 && !isUp) { range = (Boolean)1; touch = (Boolean)1; }
    double px = nx * g_px_w;
    double py = ny * g_px_h;
    uint64_t ts = mach_absolute_time();
    void *parent = g_hid_dig(NULL, ts, 0x23u /*hand*/, 0, 0, 0x07u, 0,
                             0.0, 0.0, 0.0, 0.0, 0.0, (Boolean)1, (Boolean)1, 0);
    if (!parent) { lg("HIDINJ parent nil\n"); return; }
    g_hid_setint(parent, 0xB0019u /*IsDisplayIntegrated*/, 1);
    void *finger = g_hid_fin(NULL, ts, 1u, 2u, mask,
                             px, py, 0.0, 0.0, 0.0, range, touch, 0);
    if (!finger) { lg("HIDINJ finger nil\n"); CFRelease((CFTypeRef)parent); return; }
    if (g_hid_setfloat) {
        g_hid_setfloat(finger, 0xB0014u /*MajorRadius*/, 0.04);
        g_hid_setfloat(finger, 0xB0015u /*MinorRadius*/, 0.04);
    }
    g_hid_app(parent, finger, 0);
    void *fp = (__bridge void *)g_fetcher;
    resolve_cid(app);
    int noSender = (strstr(mode, "ns") != NULL);
    if (g_setdig) g_setdig(parent, g_cid, 0, 0, NULL, 0.0, 0.0f);
    if (g_setsender && !noSender) g_setsender(parent, 0x000000010000027FULL);
    lg("HIDINJ mode=%s phase=%s n=(%.3f,%.3f) px=(%.1f,%.1f) mask=0x%x cid=0x%x setdig=%d sender=%d fetcher=%p ts=%lld\n",
       mode, phase, nx, ny, px, py, mask, g_cid, g_setdig?1:0, noSender?0:1, fp, now_ms());
    int doEnq = (strncmp(mode, "enq", 3) == 0 || strcmp(mode, "both") == 0);
    int doDir = (strcmp(mode, "direct") == 0 || strcmp(mode, "ingest") == 0 || strcmp(mode, "both") == 0);
    int mfn = (strncmp(mode, "fn", 2) == 0);
    int mcb = (strncmp(mode, "cb", 2) == 0);
    if (doEnq) {
        SEL enq = sel_registerName("_enqueueHIDEvent:");
        if ([app respondsToSelector:enq]) {
            @try { ((void(*)(id, SEL, id))objc_msgSend)(app, enq, (__bridge id)parent); lg("HIDINJ enqueued %s\n", phase); }
            @catch (NSException *ex) { lg("HIDINJ enq EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]); }
        } else lg("HIDINJ no _enqueueHIDEvent:\n");
    }
    if (doDir || mfn || mcb) {
        if (g_fetcher) {
            CFRetain((CFTypeRef)parent);
            id fetcher = g_fetcher;
            dispatch_async(dispatch_get_main_queue(), ^{
                @autoreleasepool {
                    @try {
                        if (doDir) {
                            ((void(*)(id,SEL,id))objc_msgSend)(fetcher, sel_registerName("ingestHIDEvent:"), (__bridge id)parent);
                            lg("HIDINJ ingestHIDEvent %s done\n", phase);
                        } else {
                            Dl_info di; memset(&di, 0, sizeof di);
                            if (dladdr((__bridge void *)[UIApplication class], &di) && di.dli_fbase) {
                                if (mfn) {
                                    void (*fn)(id, id) = (void (*)(id, id))((char *)di.dli_fbase + 0xA182D4UL);
                                    lg("HIDINJ fn call fn=%p\n", (void*)fn);
                                    fn(fetcher, (__bridge id)parent);
                                    lg("HIDINJ fn %s done\n", phase);
                                } else {
                                    void (*fn)(id, id, id, id) = (void (*)(id, id, id, id))((char *)di.dli_fbase + 0xA17DF8UL);
                                    lg("HIDINJ cb call fn=%p\n", (void*)fn);
                                    fn(fetcher, nil, nil, (__bridge id)parent);
                                    lg("HIDINJ cb %s done\n", phase);
                                }
                            } else lg("HIDINJ dladdr failed\n");
                        }
                    } @catch (NSException *ex) {
                        lg("HIDINJ EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
                    }
                    CFRelease((CFTypeRef)parent);
                }
            });
        } else lg("HIDINJ no fetcher\n");
    }
    CFRelease((CFTypeRef)parent);
}

// ---- capture tuning ----
// Methods: 0=root-layer (fast, proven), 1=win-layer (identical output).
// drawViewHierarchyInRect renders black and takes 7-27 s in this simulator, so
// only CALayer renderInContext is supported.
static int g_cap_method = 0;
static double g_cap_scale = 0.75;
static const char *cap_method_name(int m) {
    return m == 1 ? "win-layer" : "root-layer";
}
static void parse_cap_method(const char *s, int *method, double *scale) {
    if (strcasecmp(s, "root-layer") == 0 || strcmp(s, "0") == 0) *method = 0;
    else if (strcasecmp(s, "win-layer") == 0 || strcmp(s, "1") == 0) *method = 1;
    if (scale && *scale >= 0.5 && *scale <= 2.0) g_cap_scale = *scale;
}
static void load_cap_cfg(void) { /* fixed default: root-layer @ 0.75x (fast; push/pop ~0.8-0.9 s) */ }

// ---- app lifecycle / readiness ----
static dispatch_source_t g_touch_timer;
static dispatch_source_t g_state_timer;
static volatile long long g_last_poll_ms;
static volatile long long g_main_tick_ms;
static volatile long long g_capture_start_ms;
static volatile int g_capturing;
static volatile long g_touch_count;
static int g_ready;
static long g_touch_seq;
static int g_wrote_init;
static volatile int g_did_ready_once;
static long long g_windows_first_seen_ms;
static long g_last_state_log_app = -99, g_last_state_log_scene = -99;
static unsigned long g_last_state_log_wins = 999;

static uint32_t layer_ctx_id(CALayer *l) {
    if (!l) return 0;
    id ctx = nil;
    SEL cs = sel_registerName("context");
    if ([l respondsToSelector:cs]) ctx = ((id (*)(id, SEL))objc_msgSend)(l, cs);
    if (!ctx) return 0;
    SEL is = sel_registerName("contextId");
    if ([ctx respondsToSelector:is]) return (uint32_t)((uintptr_t (*)(id, SEL))objc_msgSend)(ctx, is);
    return 0;
}
static uint64_t layer_render_id(CALayer *l) {
    static uint64_t (*fn)(id);
    static dispatch_once_t once;
    dispatch_once(&once, ^{ fn = (uint64_t (*)(id))dlsym(RTLD_DEFAULT, "CALayerGetRenderId"); });
    return (fn && l) ? fn(l) : 0;
}
static int g_layer_total, g_layer_contents;
static int g_rid_logged;
static void walk_layers(CALayer *l, int depth, int *total, int *withContents, int mark) {
    if (!l || depth > 24 || *total > 2000) return;
    (*total)++;
    if (l.contents) (*withContents)++;
    if (mark) {
        [l setNeedsDisplay];
        if (g_rid_logged < 400) {
            g_rid_logged++;
            lg("CADIAG rid cls=%s rid=0x%llx cid=0x%x f=(%.0f,%.0f %.0fx%.0f)\n", class_getName(object_getClass(l)),
               layer_render_id(l), layer_ctx_id(l), (double)l.frame.origin.x, (double)l.frame.origin.y, (double)l.frame.size.width, (double)l.frame.size.height);
        }
    }
    for (CALayer *s in l.sublayers) walk_layers(s, depth + 1, total, withContents, mark);
}
static void force_redraw(UIWindow *w) {
    if (!w) return;
    int total = 0, wc = 0;
    walk_layers(w.layer, 0, &total, &wc, 1);
    UIView *rv = w.rootViewController ? w.rootViewController.view : nil;
    if (rv) { [rv setNeedsLayout]; [rv layoutIfNeeded]; }
    [CATransaction begin];
    [CATransaction setCompletionBlock:^{ lg("FORCE_DRAW commitDone ts=%lld\n", now_ms()); }];
    [CATransaction commit];
    lg("FORCE_DRAW marked=%d hadContents=%d ts=%lld\n", total, wc, now_ms());
}

static void dump_layer(CALayer *l, int depth, int *count) {
    if (!l || depth > 8 || *count > 120) return;
    (*count)++;
    uint32_t cid = layer_ctx_id(l);
    lg("CADIAG layer d=%d cls=%s cid=0x%x f=(%.0f,%.0f %.0fx%.0f) hid=%d op=%.2f contents=%s filters=%lu bgfilters=%lu comp=%s masks=%d subs=%lu\n",
       depth, class_getName(object_getClass(l)), cid, (double)l.frame.origin.x, (double)l.frame.origin.y,
       (double)l.frame.size.width, (double)l.frame.size.height, (int)l.hidden, (double)l.opacity,
       l.contents ? class_getName(object_getClass(l.contents)) : "(nil)", (unsigned long)l.filters.count, (unsigned long)l.backgroundFilters.count,
       l.compositingFilter ? class_getName(object_getClass(l.compositingFilter)) : "(nil)", (int)l.masksToBounds,
       (unsigned long)l.sublayers.count);
    for (CALayer *s in l.sublayers) dump_layer(s, depth + 1, count);
}

static void diag_render_ctx(UIWindow *w, const char *tag) {
    @autoreleasepool {
        @try {
            if (!w) return;
            SEL cs = sel_registerName("context");
            id ctx = [w.layer respondsToSelector:cs] ? ((id (*)(id, SEL))objc_msgSend)(w.layer, cs) : nil;
            SEL is = sel_registerName("contextId");
            uint32_t cid = (ctx && [ctx respondsToSelector:is]) ? (uint32_t)((uintptr_t (*)(id, SEL))objc_msgSend)(ctx, is) : 0;
            static bool (*snap)(mach_port_t, CFDictionaryRef);
            static NSString *mode, *layerMode, *displayName, *contextId, *layerId, *destination, *transform;
            static dispatch_once_t once;
            dispatch_once(&once, ^{
                NSString *(^named)(const char *) = ^NSString *(const char *name) {
                    void **found = dlsym(RTLD_DEFAULT, name);
                    return found ? (__bridge NSString *)*found : nil;
                };
                snap = (bool (*)(mach_port_t, CFDictionaryRef))dlsym(RTLD_DEFAULT, "CARenderServerSnapshot");
                mode = named("kCASnapshotMode"); layerMode = named("kCASnapshotModeLayer"); displayName = named("kCASnapshotDisplayName");
                contextId = named("kCASnapshotContextId"); layerId = named("kCASnapshotLayerId");
                destination = named("kCASnapshotDestination"); transform = named("kCASnapshotTransform");
            });
            lg("CTXSNAP[%s] snap=%p mode=%p layerMode=%p ctx=%p cid=0x%x layer=%p\n", tag, (void *)snap, (__bridge void *)mode, (__bridge void *)layerMode, (__bridge void *)ctx, cid, (__bridge void *)w.layer);
            if (!snap || !mode || !layerMode || !contextId || !layerId || !destination || !transform) return;
            size_t width = (size_t)lround(w.bounds.size.width), height = (size_t)lround(w.bounds.size.height);
            if (width < 10 || height < 10) return;
            IOSurfaceRef surf = IOSurfaceCreate((__bridge CFDictionaryRef)@{(id)kIOSurfaceWidth: @(width), (id)kIOSurfaceHeight: @(height), (id)kIOSurfaceBytesPerElement: @4, (id)kIOSurfacePixelFormat: @0x42475241});
            if (!surf) { lg("CTXSNAP[%s] no surface\n", tag); return; }
            NSMutableDictionary *options = [@{mode: layerMode, contextId: @(cid), layerId: @((uint64_t)(uintptr_t)w.layer), destination: (__bridge id)surf,
                                              transform: [NSValue valueWithCATransform3D:CATransform3DMakeScale(1.0, 1.0, 1.0)]} mutableCopy];
            if (displayName) options[displayName] = @"LCD";
            BOOL ok = snap(0, (__bridge CFDictionaryRef)options);
            IOSurfaceLock(surf, kIOSurfaceLockReadOnly, NULL);
            uint8_t *base = (uint8_t *)IOSurfaceGetBaseAddress(surf);
            size_t stride = IOSurfaceGetBytesPerRow(surf);
            unsigned long long sum[4] = {0, 0, 0, 0}; size_t nz = 0, n = 0, step = 53;
            for (size_t y = 0; y < height; y += 7) {
                uint8_t *row = base + y * stride;
                for (size_t x = 0; x < width; x += 7) {
                    uint8_t *p = row + x * 4;
                    sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; sum[3] += p[3]; n++;
                    if (p[0] | p[1] | p[2]) nz++;
                }
            }
            lg("CTXSNAP[%s] ok=%d %zux%zu avg=(%llu,%llu,%llu,%llu) nonzero=%zu/%zu\n", tag, (int)ok, width, height,
               sum[0] / (n ? n : 1), sum[1] / (n ? n : 1), sum[2] / (n ? n : 1), sum[3] / (n ? n : 1), nz, n);
            // save PNG from surface (BGRA)
            CGColorSpaceRef cspace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGDataProviderRef prov = CGDataProviderCreateWithData(NULL, base, stride * height, NULL);
            CGImageRef img = CGImageCreate(width, height, 8, 32, stride, cspace, kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little, prov, NULL, false, kCGRenderingIntentDefault);
            if (img) {
                char path[160]; snprintf(path, sizeof path, "/Volumes/SystemRoot/work/ctxsnap-%s.png", tag);
                CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, (CFIndex)strlen(path), false);
                CGImageDestinationRef dst = url ? CGImageDestinationCreateWithURL(url, CFSTR("public.png"), 1, NULL) : NULL;
                if (dst) { CGImageDestinationAddImage(dst, img, NULL); CGImageDestinationFinalize(dst); CFRelease(dst); }
                if (url) CFRelease(url);
                CGImageRelease(img);
            }
            if (prov) CGDataProviderRelease(prov);
            if (cspace) CGColorSpaceRelease(cspace);
            IOSurfaceUnlock(surf, kIOSurfaceLockReadOnly, NULL);
            CFRelease(surf);
        } @catch (NSException *ex) {
            lg("CTXSNAP[%s] EXC %s: %s\n", tag, [[ex name] UTF8String], [[ex reason] UTF8String]);
        }
    }
}

static void diag_ca(const char *tag) {
    @autoreleasepool {
        UIApplication *app = [UIApplication sharedApplication];
        NSArray<UIWindow *> *wins = app.windows;
        lg("CADIAG[%s] appState=%ld windows=%lu ts=%lld\n", tag, app ? (long)app.applicationState : -1L, (unsigned long)wins.count, now_ms());
        for (UIWindow *w in wins) {
            SEL wc = sel_registerName("_contextId");
            uint32_t wcid = [w respondsToSelector:wc] ? (uint32_t)((uintptr_t (*)(id, SEL))objc_msgSend)(w, wc) : 0;
            uint32_t lcid = layer_ctx_id(w.layer);
            uint32_t vcid = w.rootViewController && w.rootViewController.isViewLoaded ? layer_ctx_id(w.rootViewController.view.layer) : 0;
            lg("CADIAG[%s] win=%p cls=%s key=%d hid=%d alpha=%.2f winCid=0x%x layerCid=0x%x rootCid=0x%x renderId=0x%llx rootRenderId=0x%llx layerSubs=%lu winScene=%s state=%ld\n",
               tag, (__bridge void *)w, class_getName(object_getClass(w)), (int)w.isKeyWindow, (int)w.hidden, (double)w.alpha,
               wcid, lcid, vcid, layer_render_id(w.layer), w.rootViewController && w.rootViewController.isViewLoaded ? layer_render_id(w.rootViewController.view.layer) : 0ULL, (unsigned long)w.layer.sublayers.count,
               w.windowScene ? class_getName(object_getClass(w.windowScene)) : "(nil)",
               w.windowScene ? (long)w.windowScene.activationState : -1L);
            if (strcmp(tag, "ready1.5") == 0) {
                int count = 0;
                dump_layer(w.layer, 0, &count);
                UIView *rv = w.rootViewController ? w.rootViewController.view : nil;
                lg("CADIAG[%s] rootVC=%s rootView=%s rvSubs=%lu\n", tag, w.rootViewController ? class_getName(object_getClass(w.rootViewController)) : "(nil)",
                   rv ? class_getName(object_getClass(rv)) : "(nil)", (unsigned long)rv.subviews.count);
                for (UIView *sv in rv.subviews) {
                    lg("CADIAG[%s]   rvSub=%s f=(%.0f,%.0f %.0fx%.0f) layer=%s subs=%lu\n", tag, class_getName(object_getClass(sv)),
                       (double)sv.frame.origin.x, (double)sv.frame.origin.y, (double)sv.frame.size.width, (double)sv.frame.size.height,
                       class_getName(object_getClass(sv.layer)), (unsigned long)sv.subviews.count);
                }
            }
        }
        [CATransaction begin];
        [CATransaction setCompletionBlock:^{ lg("CADIAG[%s] commitDone ts=%lld\n", tag, now_ms()); }];
        if (wins.count) [wins.firstObject.layer setNeedsLayout];
        [CATransaction commit];
        lg("CADIAG[%s] flushed ts=%lld\n", tag, now_ms());
        if (strcmp(tag, "ready5") == 0 && wins.count) {
            UIWindow *w0 = wins.firstObject;
            force_redraw(w0);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2500ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                int total = 0, wc = 0;
                walk_layers(w0.layer, 0, &total, &wc, 0);
                lg("FORCE_DRAW later total=%d contents=%d ts=%lld\n", total, wc, now_ms());
            });
        }
    }
}

static void mark_ready(const char *why) {
    if (g_ready) return;
    // After Home -> reopen the scene's HID context/window context ID can change;
    // drop cached fetcher/cid so in-app HID injection uses the new foreground scene.
    g_fetcher = nil;
    g_cid = 0;
    g_ready = 1;
    g_did_ready_once = 1;
    touch_flag("app-focus");
    touch_flag("app-ready");
    remove_flag("app-booting");
    lg("APPREADY why=%s ts=%lld pid=%d\n", why, now_ms(), (int)getpid());
    hid_update_screen();
    int wrote = capture_now("init");
    g_wrote_init = wrote;
    (void)g_wrote_init;
#ifdef SIMUWEB_APP_DIAG
    diag_ca("ready0");
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1500ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ diag_ca("ready1.5"); });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5000ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ diag_ca("ready5"); });
#endif
}
static void mark_unready(const char *why, int remove_focus) {
    if (!g_ready && !remove_focus) return;
    g_ready = 0;
    if (remove_focus) { remove_flag("app-focus"); remove_flag("app-ready"); }
    lg("APPUNREADY why=%s ts=%lld\n", why, now_ms());
}
static int app_is_ready_now(void) {
    @autoreleasepool {
        UIApplication *app = [UIApplication sharedApplication];
        if (!app || app.windows.count == 0) return 0;
        if ((long)app.applicationState != 0) return 0; // UIApplicationStateActive
        UIWindow *w = app.windows.firstObject;
        if (w.windowScene && (long)w.windowScene.activationState != 0) return 0; // ForegroundActive
        return 1;
    }
}
static void state_tick(void) {
    g_main_tick_ms = now_ms();
    @autoreleasepool {
        UIApplication *app = [UIApplication sharedApplication];
        NSArray<UIWindow*> *wins = app ? app.windows : nil;
        unsigned long nwins = (unsigned long)wins.count;
        long appState = app ? (long)app.applicationState : -1;
        long sceneState = -2;
        if (nwins) {
            UIWindow *w = wins.firstObject;
            sceneState = w.windowScene ? (long)w.windowScene.activationState : -1;
        }
        if (nwins && !g_windows_first_seen_ms) g_windows_first_seen_ms = now_ms();
        if (appState != g_last_state_log_app || sceneState != g_last_state_log_scene || nwins != g_last_state_log_wins) {
            g_last_state_log_app = appState; g_last_state_log_scene = sceneState; g_last_state_log_wins = nwins;
            lg("STATE app=%ld scene=%ld wins=%lu ready=%d ts=%lld\n", appState, sceneState, nwins, g_ready, now_ms());
        }
        long long nowp = now_ms();
        if (g_touch_timer && g_last_poll_ms && nowp - g_last_poll_ms > 2500) {
            lg("TOUCHPOLL_REARM gapMs=%lld ts=%lld\n", nowp - g_last_poll_ms, nowp);
            g_last_poll_ms = nowp;
            dispatch_source_set_timer(g_touch_timer, dispatch_time(DISPATCH_TIME_NOW, 0), 40ull * NSEC_PER_MSEC, 10ull * NSEC_PER_MSEC);
        }
        int readyNow = app_is_ready_now();
        if (!g_ready && readyNow) {
            mark_ready("active");
        } else if (g_ready && !readyNow) {
            // app went to background (Home) or resigned active
            mark_unready(appState == 2 ? "background" : "inactive", 1);
        }
    }
}

static dispatch_queue_t g_touch_queue;
static long g_touch_off = 0;
static char g_touch_carry[512];
static size_t g_touch_carry_len = 0;

static void poll_touch_file(void) {
    @autoreleasepool {
        long long nowp = now_ms();
        g_last_poll_ms = nowp;
        static long long last_hb_ms;
        if (nowp - last_hb_ms >= 500) {
            last_hb_ms = nowp;
            char hb[200];
            int hn = snprintf(hb, sizeof hb, "poll=%lld main=%lld capturing=%d capStart=%lld ready=%d touches=%ld\n",
                              nowp, g_main_tick_ms, g_capturing, g_capture_start_ms, g_ready, g_touch_count);
            if (hn > 0) raw_write_cpath(HEARTBEAT_FILE, hb, (size_t)hn);
        }
        static int open_state;
        int fd = open(TOUCH_MAILBOX, O_RDONLY);
        if (fd < 0) {
            if (open_state != -1) { open_state = -1; lg("TOUCHFILE open fail errno=%d ts=%lld\n", errno, now_ms()); }
            return;
        }
        if (open_state != 1) { open_state = 1; lg("TOUCHFILE opened ts=%lld\n", now_ms()); }
        off_t sz = lseek(fd, 0, SEEK_END);
        if (sz < 0) { close(fd); return; }
        if (sz < g_touch_off) { g_touch_off = 0; g_touch_carry_len = 0; }
        if (sz == g_touch_off) { close(fd); return; }
        if (lseek(fd, g_touch_off, SEEK_SET) < 0) { close(fd); return; }
        char buf[1024];
        ssize_t n = read(fd, buf, sizeof buf - 1);
        close(fd);
        if (n <= 0) return;
        buf[n] = 0;
        g_touch_off += n;
        size_t copy = (size_t)n;
        if (copy > sizeof g_touch_carry - 1 - g_touch_carry_len) copy = sizeof g_touch_carry - 1 - g_touch_carry_len;
        memcpy(g_touch_carry + g_touch_carry_len, buf, copy);
        g_touch_carry_len += copy;
        g_touch_carry[g_touch_carry_len] = 0;
        char *line = g_touch_carry;
        for (;;) {
            char *nl = strchr(line, '\n');
            if (!nl) break;
            *nl = 0;
            char a[16], b[16], ph[16]; double x = 0, y = 0;
            if (strcmp(line, "capture") == 0) {
                dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool { capture_now("cmd"); } });
            } else if (strncmp(line, "capcfg ", 7) == 0) {
                char m[32]; double sc = 0;
                if (sscanf(line + 7, "%31s %lf", m, &sc) >= 1) {
                    int method = g_cap_method;
                    g_cap_scale = sc >= 0.5 && sc <= 2.0 ? sc : g_cap_scale;
                    parse_cap_method(m, &method, NULL);
                    g_cap_method = method;
                    lg("CAPCFG method=%s scale=%.2f ts=%lld\n", cap_method_name(g_cap_method), g_cap_scale, now_ms());
                    dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool { capture_now("cfg"); } });
                }
            } else if (strcmp(line, "winlayerhidden") == 0 || strcmp(line, "winlayeropacity0") == 0 || strcmp(line, "winreset") == 0) {
                int lh = (strcmp(line, "winlayerhidden") == 0);
                int lo = (strcmp(line, "winlayeropacity0") == 0);
                dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool {
                    UIApplication *a = [UIApplication sharedApplication];
                    NSArray<UIWindow*> *ws = a.windows;
                    for (UIWindow *w in ws) {
                        if (lh) w.layer.hidden = YES;
                        else if (lo) w.layer.opacity = 0.0f;
                        else { w.hidden = NO; w.layer.hidden = NO; w.layer.opacity = 1.0f; }
                    }
                    lg("WINLAYER mode=%s windows=%lu ts=%lld\n", lh ? "hidden" : (lo ? "opacity0" : "reset"), (unsigned long)ws.count, now_ms());
                } });
            } else if (strcmp(line, "winhide") == 0 || strcmp(line, "winshow") == 0) {
                int hide = (strcmp(line, "winhide") == 0);
                dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool {
                    UIApplication *a = [UIApplication sharedApplication];
                    NSArray<UIWindow*> *ws = a.windows;
                    for (UIWindow *w in ws) w.hidden = hide ? YES : NO;
                    lg("WIN%s windows=%lu ts=%lld\n", hide ? "HIDE" : "SHOW", (unsigned long)ws.count, now_ms());
                } });
            } else if (strcmp(line, "info") == 0) {
                hid_update_screen();
            } else if (strcmp(line, "fetcher") == 0) {
                g_fetcher = nil;
                find_fetcher([UIApplication sharedApplication]);
            } else if (strcmp(line, "ready") == 0) {
                dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool { mark_ready("cmd"); } });
            } else if (sscanf(line, "%15s %15s %lf %lf", a, ph, &x, &y) == 4 &&
                       (strcmp(a, "direct") == 0 || strcmp(a, "ingest") == 0 || strcmp(a, "enq") == 0 ||
                        strcmp(a, "enqns") == 0 || strcmp(a, "both") == 0 || strcmp(a, "fn") == 0 ||
                        strcmp(a, "cb") == 0 || strcmp(a, "cbns") == 0 || strcmp(a, "fnns") == 0 || strcmp(a, "receive") == 0)) {
                inject_touch_phase(a, ph, x, y);
                if (strcmp(ph, "down") == 0) g_touch_count++;
            } else if (sscanf(line, "%15s %lf %lf", ph, &x, &y) == 3 &&
                       (strcmp(ph, "down") == 0 || strcmp(ph, "move") == 0 || strcmp(ph, "up") == 0)) {
                inject_touch_phase("enq", ph, x, y);
                if (strcmp(ph, "down") == 0) g_touch_count++;
            } else if (sscanf(line, "%15s %15s %15s %lf %lf", a, b, ph, &x, &y) == 5 &&
                       (strcmp(a, "direct") == 0 || strcmp(a, "enq") == 0 || strcmp(a, "fn") == 0 || strcmp(a, "cb") == 0)) {
                inject_touch_phase(a, ph, x, y);
            } else if (line[0]) {
                lg("TOUCHFILE bad line [%s]\n", line);
            }
            line = nl + 1;
        }
        size_t rem = g_touch_carry_len - (size_t)(line - g_touch_carry);
        if (rem && line != g_touch_carry) memmove(g_touch_carry, line, rem);
        g_touch_carry_len = rem;
        g_touch_carry[rem] = 0;
    }
}

static NSData *g_last_png;
static int g_capture_busy;
static int g_touch_dragging;
static long long g_touch_last_move_ms;
static int g_drag_capture_queued;
static double g_capture_scale_override;
static void schedule_drag_capture(void);
static int capture_now(const char *tag) {
#ifdef SIMUWEB_NO_CAPTURE
    (void)tag;
    return 0;
#else
    static int logged_self;
    double override_scale = g_capture_scale_override;
    g_capture_scale_override = 0.0;
    if (access(WORKDIR "/app-self-rendered", F_OK) == 0) {
        if (!logged_self) { logged_self = 1; lg("CAP_SKIP self-rendered ts=%lld\n", now_ms()); }
        return 0;
    }
    if (g_capture_busy) return 0;
    UIApplication *app = [UIApplication sharedApplication];
    if (!app) return 0;
    NSArray<UIWindow*> *wins = app.windows;
    if (wins.count == 0) return 0;
    UIWindow *w = wins.firstObject;
    for (UIWindow *cand in wins) { if (cand.isKeyWindow) { w = cand; break; } }
    UIViewController *rvc = w.rootViewController;
    UIView *root = rvc && rvc.isViewLoaded ? rvc.view : w;
    CGRect b = w.bounds;
    if (b.size.width < 1 || b.size.height < 1) return 0;
    load_cap_cfg();
    int method = g_cap_method;
    double scale = override_scale > 0.0 ? override_scale : g_cap_scale;
    if (method == 0 && (!rvc || !rvc.isViewLoaded)) method = 1;
    g_capture_busy = 1;
    g_capturing = 1;
    g_capture_start_ms = now_ms();
    int wrote = 0;
    CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
    @try {
        UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat defaultFormat];
        fmt.scale = scale; fmt.opaque = YES;
        UIGraphicsImageRenderer *r = [[UIGraphicsImageRenderer alloc] initWithSize:b.size format:fmt];
        __block BOOL drawOK = YES;
        UIImage *img = [r imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
            @try {
                if (method == 0) [root.layer renderInContext:ctx.CGContext];
                else [w.layer renderInContext:ctx.CGContext];
            }
            @catch (NSException *ex) { lg("CAP EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]); drawOK = NO; }
        }];
        if (!img || !img.CGImage) { lg("CAP[%s] img nil ts=%lld\n", tag, now_ms()); return 0; }
        CFAbsoluteTime t1 = CFAbsoluteTimeGetCurrent();
        NSData *png = UIImagePNGRepresentation(img);
        if (!png.length) { lg("CAP[%s] png nil ts=%lld\n", tag, now_ms()); return 0; }
        CFAbsoluteTime t2 = CFAbsoluteTimeGetCurrent();
        if (g_last_png && [png isEqualToData:g_last_png]) {
            lg("CAP[%s] same len=%lu render=%.0fms png=%.0fms method=%s scale=%.2f drawOK=%d ts=%lld\n",
               tag, (unsigned long)png.length, (t1 - t0) * 1000.0, (t2 - t1) * 1000.0,
               cap_method_name(method), scale, (int)drawOK, now_ms());
            return 0;
        }
        const char *tmp = WORKDIR "/app-frame.tmp.png";
        const char *final = WORKDIR "/app-frame.png";
        if (raw_write_cpath(tmp, png.bytes, png.length) != 0) {
            lg("CAP[%s] write tmp failed errno=%d\n", tag, errno);
            return 0;
        }
        if (rename(tmp, final) != 0) {
            if (raw_write_cpath(final, png.bytes, png.length) != 0) {
                lg("CAP[%s] write final failed errno=%d\n", tag, errno);
                return 0;
            }
        }
        g_last_png = [png copy];
        wrote = 1;
        lg("CAP[%s] wrote len=%lu render=%.0fms png=%.0fms method=%s scale=%.2f drawOK=%d img=%zux%zu ts=%lld\n",
           tag, (unsigned long)png.length, (t1 - t0) * 1000.0, (t2 - t1) * 1000.0,
           cap_method_name(method), scale, (int)drawOK, CGImageGetWidth(img.CGImage), CGImageGetHeight(img.CGImage), now_ms());
    } @catch (NSException *ex) {
        lg("CAP EXC2 %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
    } @finally {
        g_capture_busy = 0;
        g_capturing = 0;
    }
    return wrote;
#endif
}

// During a drag/scroll, capture-ahead frames used to wait until touch-up, so
// the viewer only saw one frame per swipe ("slideshow"). Render throttled
// lower-resolution preview frames while the finger is moving; the normal
// 0.75x settled capture still runs on touch end. One render+png costs ~150-300
// ms on software CoreGraphics, so the capture loop itself paces the preview.
static void schedule_drag_capture(void) {
#ifdef SIMUWEB_NO_CAPTURE
    return;
#endif
    if (!g_ready || g_capture_busy || g_drag_capture_queued) return;
    g_drag_capture_queued = 1;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        @autoreleasepool {
            g_drag_capture_queued = 0;
            if (!g_ready || !g_touch_dragging) return;
            if (now_ms() - g_touch_last_move_ms > 250) return;
            double ds = g_cap_scale * 0.67;
            if (ds > 0.5) ds = 0.5;
            if (ds < 0.4) ds = 0.4;
            g_capture_scale_override = ds;
            capture_now("drag");
            if (g_touch_dragging && now_ms() - g_touch_last_move_ms <= 250)
                schedule_drag_capture();
        }
    });
}

static void schedule_touch_capture(void) {
#ifdef SIMUWEB_NO_CAPTURE
    return;
#endif
    if (!g_ready) return;
    long seq = ++g_touch_seq;
    // Capture as soon as the main runloop can do it after a short layout beat.
    // A long late-reschedule here made every click feel laggy ("redrawing…");
    // when the main thread is already busy rendering the new state, running this
    // block on return gives the settled frame immediately.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)CAPTURE_DELAY_MS * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (seq != g_touch_seq) return;
            if (!g_ready) return;
            capture_now("touch");
        }
    });
}

static IMP g_orig_app_send;
static void app_send_event(id self, SEL _cmd, UIEvent *ev) {
    if (ev && ev.type == UIEventTypeTouches) {
        UITouch *t = ev.allTouches.anyObject;
        if (t) {
            CGPoint p = [t locationInView:nil];
            lg("APPTOUCH app phase=%ld pt=(%.1f,%.1f) win=%s ready=%d ts=%lld\n", (long)t.phase, (double)p.x, (double)p.y,
               t.window ? class_getName(object_getClass(t.window)) : "(nil)", g_ready, now_ms());
        }
        UITouchPhase ph = t ? t.phase : (UITouchPhase)-1;
        if (ph == UITouchPhaseBegan) {
            g_touch_dragging = 1;
            g_touch_last_move_ms = now_ms();
        } else if (ph == UITouchPhaseMoved) {
            g_touch_dragging = 1;
            g_touch_last_move_ms = now_ms();
            schedule_drag_capture();
        } else if (ph == UITouchPhaseEnded || ph == UITouchPhaseCancelled) {
            g_touch_dragging = 0;
            schedule_touch_capture();
        }
    }
    ((void(*)(id,SEL,UIEvent*))g_orig_app_send)(self, _cmd, ev);
}

static IMP g_orig_win_send;
static void app_send_win(id self, SEL _cmd, UIEvent *ev) {
    if (ev && ev.type == UIEventTypeTouches) {
        UITouch *t = ev.allTouches.anyObject;
        if (t) {
            CGPoint p = [t locationInView:(UIWindow*)self];
            lg("APPTOUCH win=%s phase=%ld pt=(%.1f,%.1f) ts=%lld\n", class_getName(object_getClass(self)), (long)t.phase,
               (double)p.x, (double)p.y, now_ms());
        }
    }
    ((void(*)(id,SEL,UIEvent*))g_orig_win_send)(self, _cmd, ev);
}

static void wait_for_ui(int tries) {
    UIApplication *app = [UIApplication sharedApplication];
    if (app && app.windows.count > 0) {
        lg("CAP ui found windows=%lu ts=%lld\n", (unsigned long)app.windows.count, now_ms());
        hid_update_screen();
        return;
    }
    if (tries <= 0) { lg("CAP no ui ts=%lld\n", now_ms()); return; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 500ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        wait_for_ui(tries - 1);
    });
}

__attribute__((constructor)) static void appshim_init(void) {
    setenv("SIMUWEB_NSXPC_NIL", "com.apple.iconservices", 1);
    unsetenv("SIMUWEB_XPC_FAILFAST_SELF_ONLY");
    setenv("SIMUWEB_XPC_FAILFAST_SELF", "com.apple.iconservices,com.apple.linkd.registry,com.apple.spotlightknowledged,com.apple.spotlight.IndexAgent,com.apple.accountsd.accountmanager,com.apple.corefollowup.agent,com.apple.assistant.settings,com.apple.assistant.multiuser.service,com.apple.commcenter.coretelephony.xpc,com.apple.familycircle.agent,com.apple.duetexpertd.SettingsActions", 1);
    unsetenv("SIMUWEB_XPC_TRACE_SYNC");
    unsetenv("SIMUWEB_XPC_TRACE_MAIN");
    unsetenv("SIMUWEB_XPC_TRACE_MATCH");
    unsetenv("SIMUWEB_XPC_TRACE_RET");
    lg("%s start pid=%d ts=%lld\n", APP_VERSION, (int)getpid(), now_ms());
    // clean stale lifecycle files from any previous app process
    remove_flag("app-focus");
    remove_flag("app-ready");
    unlink(TOUCH_MAILBOX);
    unlink(WORKDIR "/app-heartbeat");
    @try {
        Class am = objc_getClass("_UIAssetManager");
        if (am) {
            Method mf = class_getInstanceMethod(am, sel_registerName("_initWithName:inBundle:idiom:lock:allowMissingCatalog:type:"));
            if (mf) { g_orig_am_full = method_setImplementation(mf, (IMP)hook_am_full); lg("AM_FULL hooked\n"); }
        }
        Method ase = class_getInstanceMethod([UIApplication class], sel_registerName("sendEvent:"));
        if (ase) { g_orig_app_send = method_setImplementation(ase, (IMP)app_send_event); lg("APPEVENT hooked\n"); }
        Method wse = class_getInstanceMethod([UIWindow class], sel_registerName("sendEvent:"));
        if (wse) { g_orig_win_send = method_setImplementation(wse, (IMP)app_send_win); lg("WINEVENT hooked\n"); }
    } @catch (NSException *ex) {
        lg("%s EXC %s: %s\n", APP_VERSION, [[ex name] UTF8String], [[ex reason] UTF8String]);
    }
    g_touch_queue = dispatch_queue_create("simuweb.appshim.touchpoll", DISPATCH_QUEUE_SERIAL);
    g_last_poll_ms = now_ms();
    g_touch_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, g_touch_queue);
    dispatch_source_set_timer(g_touch_timer, dispatch_time(DISPATCH_TIME_NOW, 60ull * NSEC_PER_MSEC), 40ull * NSEC_PER_MSEC, 10ull * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(g_touch_timer, ^{ poll_touch_file(); });
    dispatch_resume(g_touch_timer);
    lg("TOUCHPOLL started\n");
    g_state_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(g_state_timer, dispatch_time(DISPATCH_TIME_NOW, 300ull * NSEC_PER_MSEC), 1000ull * NSEC_PER_MSEC, 50ull * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(g_state_timer, ^{ state_tick(); });
    dispatch_resume(g_state_timer);
    dispatch_async(dispatch_get_main_queue(), ^{ @autoreleasepool { wait_for_ui(120); } });
}
