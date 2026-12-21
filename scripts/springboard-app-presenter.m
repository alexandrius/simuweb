#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <errno.h>

static FILE *g_log;
static void lg(const char *fmt, ...) {
    if (!g_log) g_log = fopen("/Volumes/SystemRoot/work/present_v14.log", "a");
    if (!g_log) return;
    va_list ap; va_start(ap, fmt); vfprintf(g_log, fmt, ap); va_end(ap); fflush(g_log);
}
static void *pp(unsigned long off) { return *(void **)(0xc36000000UL + off); }
static UIWindow *g_probe;
static UIView *g_tv;
static UIView *g_marker;
static UIView *g_homeRoot;
static UIWindow *g_homeWin;
static int g_toggle;
static int g_present_count;
static dispatch_source_t g_poll_timer;
static long long g_last_mtime;
static long long g_last_size;

static void unhide_tree(UIView *v, int depth) {
    if (!v || depth > 8) return;
    v.hidden = NO;
    v.alpha = 1.0;
    for (UIView *s in v.subviews) unhide_tree(s, depth + 1);
}

static void ensure_probe_visible(void) {
    if (!g_probe) return;
    @try {
        g_probe.hidden = NO;
        g_probe.alpha = 1.0;
        g_probe.userInteractionEnabled = NO;
        if (g_probe.rootViewController && g_probe.rootViewController.view) {
            g_probe.rootViewController.view.hidden = NO;
            g_probe.rootViewController.view.alpha = 1.0;
            g_probe.rootViewController.view.userInteractionEnabled = NO;
            unhide_tree(g_probe.rootViewController.view, 0);
        }
        for (UIView *v in g_probe.subviews) unhide_tree(v, 0);
        if (g_tv) { g_tv.hidden = NO; g_tv.alpha = 1.0; g_tv.userInteractionEnabled = NO; }
        if (g_marker) { g_marker.hidden = YES; g_marker.alpha = 0.0; g_marker.userInteractionEnabled = NO; }
    } @catch (NSException *ex) {
        lg("ENSURE EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
    }
}

static void present_image(UIImage *img, const char *why) {
    if (!g_tv || !img) return;
    @try {
        g_present_count++;
        ensure_probe_visible();
        [g_tv setValue:img forKey:@"img"];
        [g_tv setNeedsDisplay];
        [g_tv.layer setNeedsDisplay];
        [g_tv.layer displayIfNeeded];
        g_toggle = !g_toggle;
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        g_tv.alpha = g_toggle ? 0.99 : 1.0;
        [CATransaction commit];
        [CATransaction flush];
        lg("PRESENT n=%d why=%s img=%p size=%.0fx%.0f alpha=%.2f tv=%p super=%p\n",
           g_present_count, why, img, (double)img.size.width, (double)img.size.height, (double)g_tv.alpha,
           g_tv, g_tv.superview);
    } @catch (NSException *ex) {
        lg("PRESENT EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
    }
}

static void poll_app_frame(void) {
    static int err_logged;
    static int poll_n;
    poll_n++;
    if ((poll_n % 20) == 1) lg("POLL n=%d\n", poll_n);
    const char *path = "/Volumes/SystemRoot/work/app-frame.png";
    FILE *f = fopen(path, "rb");
    if (!f) {
        if (err_logged < 5) { err_logged++; lg("OPEN fail n=%d errno=%d\n", poll_n, errno); }
        return;
    }
    int fd = fileno(f);
    struct stat st;
    memset(&st, 0, sizeof st);
    if (fstat(fd, &st) != 0) {
        if (err_logged < 5) { err_logged++; lg("FSTAT fail n=%d errno=%d\n", poll_n, errno); }
        fclose(f);
        return;
    }
    fclose(f);
    long long mt = (long long)st.st_mtimespec.tv_sec * 1000000000LL + (long long)st.st_mtimespec.tv_nsec;
    long long sz = (long long)st.st_size;
    if (sz <= 0) return;
    if (mt == g_last_mtime && sz == g_last_size) return;
    UIImage *img = [UIImage imageWithContentsOfFile:@"/Volumes/SystemRoot/work/app-frame.png"];
    if (!img || !img.CGImage) { lg("POLL image nil n=%d size=%lld\n", poll_n, sz); return; }
    g_last_mtime = mt; g_last_size = sz;
    lg("POLL new frame n=%d size=%lld\n", poll_n, sz);
    present_image(img, "poll");
}

__attribute__((constructor)) static void swapppresent_init(void) {
    g_probe = (__bridge UIWindow *)pp(0x28940);
    g_tv = (__bridge UIView *)pp(0x288d0);
    g_marker = (__bridge UIView *)pp(0x288c8);
    g_homeRoot = (__bridge UIView *)pp(0x28910);
    g_homeWin = (__bridge UIWindow *)pp(0x28900);
    lg("SWAPPPRESENT init pid=%d probe=%p tv=%p marker=%p homeRoot=%p homeWin=%p\n",
       (int)getpid(), g_probe, g_tv, g_marker, g_homeRoot, g_homeWin);
    ensure_probe_visible();
    static dispatch_source_t timer;
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 200ull * NSEC_PER_MSEC), 300ull * NSEC_PER_MSEC, 50ull * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{
        @autoreleasepool { poll_app_frame(); }
    });
    dispatch_resume(timer);
}
