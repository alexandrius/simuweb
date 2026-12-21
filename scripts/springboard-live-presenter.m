#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <Foundation/Foundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>

static FILE *g_log = NULL;
static void lg(const char *fmt, ...) {
    if (!g_log) return;
    va_list ap; va_start(ap, fmt);
    vfprintf(g_log, fmt, ap);
    va_end(ap);
    fflush(g_log);
}
static const char *cn(id o) {
    if (!o) return "(nil)";
    Class c = object_getClass(o);
    return c ? class_getName(c) : "(?)";
}
static void *pump_ptr(unsigned long off) {
    void **p = (void **)(0xc36000000UL + off);
    return *p;
}

static void raw_free_cb(void *info, const void *data, size_t size) { (void)info; (void)size; free((void*)data); }
static CGImageRef load_raw_bgra_image(const char *path, size_t w, size_t h, const char *tag) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) { lg("OPEN FAIL %s %s errno=%d\n", tag, path, errno); return NULL; }
    size_t len = w * h * 4;
    void *buf = malloc(len);
    if (!buf) { close(fd); return NULL; }
    size_t got = 0;
    while (got < len) {
        ssize_t n = read(fd, (char*)buf + got, len - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(fd);
    if (got != len) { lg("RAW SHORT %s got=%zu want=%zu\n", tag, got, len); free(buf); return NULL; }
    CGDataProviderRef prov = CGDataProviderCreateWithData(NULL, buf, len, raw_free_cb);
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef img = CGImageCreate(w, h, 8, 32, w * 4, cs,
        (CGBitmapInfo)(kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little),
        prov, NULL, false, kCGRenderingIntentDefault);
    CGDataProviderRelease(prov); CGColorSpaceRelease(cs);
    return img;
}
static UIView *window_root_view(UIWindow *w) {
    if (!w) return nil;
    UIViewController *rvc = w.rootViewController;
    if (rvc && rvc.isViewLoaded) return rvc.view;
    if (w.subviews.count) return w.subviews.firstObject;
    return nil;
}
static UIImage *render_view_layer_image(UIView *v, CGFloat scale) {
    if (!v) return nil;
    CGRect b = v.bounds;
    if (b.size.width < 1 || b.size.height < 1) return nil;
    UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat defaultFormat];
    fmt.scale = scale; fmt.opaque = NO;
    UIGraphicsImageRenderer *r = [[UIGraphicsImageRenderer alloc] initWithSize:b.size format:fmt];
    UIImage *img = [r imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
        CGContextRef cg = ctx.CGContext;
        CGContextClearRect(cg, b);
        @try { [v.layer renderInContext:cg]; }
        @catch (NSException *ex) { lg("RENDER EXC view=%p cls=%s %s\n", (__bridge void*)v, cn(v), [[ex description] UTF8String]); }
    }];
    return img;
}


static UIView *g_homeRoot;
static NSMutableDictionary *g_iconCache = nil;
static UIView *find_view_class_rec(UIView *root, const char *substr, int depth) {
    if (!root || depth > 8) return nil;
    const char *c = cn(root);
    if (c && strstr(c, substr)) return root;
    for (UIView *sv in root.subviews) { UIView *r = find_view_class_rec(sv, substr, depth + 1); if (r) return r; }
    return nil;
}
static void collect_views_class_rec(UIView *root, const char *substr, NSMutableArray *arr, int depth) {
    if (!root || depth > 22) return;
    const char *c = cn(root);
    if (c && strstr(c, substr)) [arr addObject:root];
    for (UIView *sv in root.subviews) collect_views_class_rec(sv, substr, arr, depth + 1);
}
static NSString *icon_bundle_id(id icon) {
    if (!icon) return nil;
    const char *sels[] = {"applicationBundleID", "applicationBundleIdentifierForImage", "iconIdentifier", "bundleIdentifier", NULL};
    for (int i = 0; sels[i]; i++) {
        SEL s = sel_registerName(sels[i]);
        if ([icon respondsToSelector:s]) {
            id r = ((id(*)(id, SEL))objc_msgSend)(icon, s);
            if ([r isKindOfClass:[NSString class]] && [(NSString*)r length] > 0) return (NSString*)r;
        }
    }
    return nil;
}
static int inject_real_icons(void) {
    if (!g_homeRoot) return 0;
    if (!g_iconCache) g_iconCache = [NSMutableDictionary dictionary];
    NSMutableArray *arr = [NSMutableArray array];
    collect_views_class_rec(g_homeRoot, "SBIconImageView", arr, 0);
    int done = 0;
    for (NSUInteger idx = 0; idx < arr.count; idx++) {
        UIView *v = arr[idx];
        id icon = nil;
        SEL si = sel_registerName("icon");
        if ([v respondsToSelector:si]) icon = ((id(*)(id, SEL))objc_msgSend)(v, si);
        NSString *bid = icon_bundle_id(icon);
        if (!bid) continue;
        UIImage *ui = g_iconCache[bid];
        if (!ui) {
            char path[512];
            snprintf(path, sizeof path, "/Volumes/SystemRoot/work/icons/%s.bgra", [bid UTF8String]);
            CGImageRef cg0 = load_raw_bgra_image(path, 192, 192, "icon");
            if (cg0) {
                ui = [UIImage imageWithCGImage:cg0 scale:3.0 orientation:UIImageOrientationUp];
                if (ui) g_iconCache[bid] = ui;
                CGImageRelease(cg0);
            }
        }
        if (!ui) continue;
        UIView *lv = nil;
        SEL slv = sel_registerName("iconLayerView");
        if ([v respondsToSelector:slv]) lv = ((id(*)(id, SEL))objc_msgSend)(v, slv);
        if (!lv) lv = find_view_class_rec(v, "SBHIconLayerView", 0);
        CALayer *l = lv ? lv.layer : nil;
        CALayer *sl = nil;
        if (l) {
            for (CALayer *sub in l.sublayers) { if (sub.contents) { sl = sub; break; } }
            if (!sl && l.sublayers.count) sl = l.sublayers.firstObject;
        }
        if (!sl) continue;
        @try {
            sl.contents = (__bridge id)ui.CGImage;
            sl.contentsGravity = kCAGravityResize;
            sl.contentsScale = 3.0;
            sl.minificationFilter = kCAFilterLinear;
            sl.magnificationFilter = kCAFilterLinear;
            sl.cornerRadius = 0.0; sl.masksToBounds = NO;
            SEL sset = sel_registerName("setDisplayedImage:");
            if ([v respondsToSelector:sset]) ((void(*)(id, SEL, id))objc_msgSend)(v, sset, ui);
        } @catch (__unused NSException *e) {}
        done++;
    }
    return done;
}

static UIWindow *g_probeWin, *g_homeWin;
static UIView *g_homeRoot, *g_finalTv, *g_marker;
static UIImage *g_wallpaper, *g_status;
static int g_ready = 0;
static int g_present_scheduled = 0;
static int g_tv_alpha_odd = 0;
static int g_touch_log = 0;
static int g_render_count = 0;
static IMP g_origSendEvent = NULL;
static int g_forward_gesture = 0, g_forward_moved = 0;
static CGPoint g_forward_start;
static UIView *g_press_view = nil;
static int g_press_down = 0, g_press_captured = 0, g_press_release_pending = 0;
static int g_scroll_followup = 0;

static void present_now(void);
static void request_present(double delay) {
    if (!g_ready || g_present_scheduled) return;
    g_present_scheduled = 1;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        g_present_scheduled = 0;
        present_now();
    });
}
static void apply_press(UIView *v, BOOL pressed) {
    if (!v) return;
    @try {
        v.transform = pressed ? CGAffineTransformMakeScale(0.90, 0.90) : CGAffineTransformIdentity;
        v.alpha = pressed ? 0.65 : 1.0;
    } @catch (__unused NSException *e) {}
}
static UIView *enclosing_icon(UIView *hit) {
    Class iconCls = NSClassFromString(@"SBIconView");
    if (!iconCls) return nil;
    for (UIView *v = hit; v; v = v.superview) {
        if ([v isKindOfClass:iconCls]) return v;
    }
    return nil;
}
static BOOL is_scroll_safe_hit(UIView *hit) {
    if (!hit) return NO;
    if (enclosing_icon(hit)) return NO;
    // Only forward touches that land directly on the home list/scroll background
    // (empty wallpaper / gaps between icons), which safely scroll pages without
    // invoking the broken icon-tap launch path.
    for (UIView *v = hit; v; v = v.superview) {
        const char *c = cn(v);
        if (c && (strstr(c, "SBIconListView") || strstr(c, "SBIconScrollView"))) return YES;
        if (c && strstr(c, "SBIconScrollView")) break;
    }
    return NO;
}

static const CGFloat kPresentScale = 2.0;
static UIScrollView *g_scroll = nil;
static int g_touch_down = 0, g_dragging = 0;
static CGPoint g_touch_start;
static CGFloat g_drag_start_offset = 0;
static void present_now(void) {
    if (!g_ready || !g_homeRoot || !g_finalTv) return;
    @autoreleasepool {
        g_render_count++;
        CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
        int nIcons = inject_real_icons();
        CFAbsoluteTime ti = CFAbsoluteTimeGetCurrent();
        UIImage *himg = render_view_layer_image(g_homeRoot, kPresentScale);
        CFAbsoluteTime t1 = CFAbsoluteTimeGetCurrent();
        if (!himg) { lg("PRESENT[%d] himg nil\n", g_render_count); return; }
        UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat defaultFormat];
        fmt.scale = kPresentScale; fmt.opaque = NO;
        UIGraphicsImageRenderer *r = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(402.0, 874.0) format:fmt];
        UIImage *comp = [r imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
            if (g_wallpaper) [g_wallpaper drawInRect:CGRectMake(0, 0, 402.0, 874.0)];
            [himg drawInRect:CGRectMake(0, 0, 402.0, 874.0)];
            if (g_status) [g_status drawInRect:CGRectMake(0, 0, 402.0, 54.0)];
        }];
        CFAbsoluteTime t2 = CFAbsoluteTimeGetCurrent();
        if (!comp) { lg("PRESENT[%d] comp nil\n", g_render_count); return; }
        @try {
            [g_finalTv setValue:comp forKey:@"img"];
            [g_finalTv setNeedsDisplay];
            [g_finalTv.layer displayIfNeeded];
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            g_tv_alpha_odd = !g_tv_alpha_odd;
            g_finalTv.alpha = g_tv_alpha_odd ? 0.99 : 1.0;
            [CATransaction commit];
            [CATransaction flush];
        } @catch (NSException *ex) {
            lg("PRESENT[%d] EXC %s\n", g_render_count, [[ex description] UTF8String]);
        }
        UIScrollView *sv = nil;
        UIView *svv = find_view_class_rec(g_homeRoot, "SBIconScrollView", 0);
        if (svv && [svv isKindOfClass:[UIScrollView class]]) sv = (UIScrollView*)svv;
        lg("PRESENT[%d] icons=%d inj=%.0fms home=%.0fms total=%.0fms tv.alpha=%.2f scrollX=%.0f pressed=%p/%d\n",
            g_render_count, nIcons, (ti - t0) * 1000.0, (t1 - ti) * 1000.0, (t2 - t1) * 1000.0 + (ti - t0) * 1000.0,
            (double)g_finalTv.alpha, sv ? (double)sv.contentOffset.x : -1.0,
            (__bridge void*)g_press_view, g_press_captured);
    }
}

static void sw_sendEvent(id self, SEL _cmd, UIEvent *event) {
    const char *wn = cn(self);
    if (strstr(wn, "_UISystemGestureWindow")) return;
    if (event && event.type == UIEventTypeTouches) {
        if (!g_ready || self != g_homeWin) return; // presenter handles home-screen touches itself
        UITouch *t = event.allTouches.anyObject;
        if (!t) return;
        UITouchPhase ph = t.phase;
        CGPoint p = [t locationInView:(UIWindow*)self];
        CGFloat minX = 0, maxX = 0, pageW = 402.0;
        if (g_scroll) {
            pageW = g_scroll.bounds.size.width > 1 ? g_scroll.bounds.size.width : 402.0;
            maxX = g_scroll.contentSize.width - g_scroll.bounds.size.width;
            if (maxX < 0) maxX = 0;
            minX = 0;
        }
        if (ph == UITouchPhaseBegan) {
            g_touch_down = 1; g_dragging = 0; g_touch_start = p;
            g_drag_start_offset = g_scroll ? g_scroll.contentOffset.x : 0;
            UIView *hit = nil;
            @try { hit = [(UIWindow*)self hitTest:p withEvent:event]; } @catch (__unused NSException *e) {}
            UIView *icon = enclosing_icon(hit);
            if (g_touch_log < 160) {
                g_touch_log++;
                lg("BEGIN[%d] pt=(%.1f,%.1f) hit=%s icon=%p scroll=%p off=%.0f max=%.0f\n",
                    g_touch_log, p.x, p.y, cn(hit), (__bridge void*)icon, (__bridge void*)g_scroll, (double)g_drag_start_offset, (double)maxX);
            }
            if (icon) {
                if (g_press_view && g_press_view != icon) apply_press(g_press_view, NO);
                g_press_view = icon;
                g_press_down = 1; g_press_captured = 0; g_press_release_pending = 0;
                apply_press(icon, YES);
                g_press_captured = 1;
                present_now();
            }
            return;
        }
        if (ph == UITouchPhaseMoved) {
            if (!g_touch_down) return;
            if (!g_dragging && fabs(p.x - g_touch_start.x) > 14.0) {
                g_dragging = 1;
                if (g_press_view) {
                    apply_press(g_press_view, NO);
                    g_press_view = nil; g_press_down = 0; g_press_captured = 0; g_press_release_pending = 0;
                    present_now();
                }
                lg("DRAG_START startX=%.0f off=%.0f\n", (double)g_touch_start.x, (double)g_drag_start_offset);
            }
            return;
        }
        if (ph == UITouchPhaseEnded || ph == UITouchPhaseCancelled) {
            if (!g_touch_down) return;
            g_touch_down = 0;
            if (g_dragging) {
                g_dragging = 0;
                int nPages = (int)((g_scroll ? g_scroll.contentSize.width : pageW) / pageW + 0.5);
                if (nPages < 1) nPages = 1;
                int startPage = (int)((g_drag_start_offset / pageW) + 0.5);
                CGFloat dx = p.x - g_touch_start.x;
                int target = startPage + (dx < -55.0 ? 1 : (dx > 55.0 ? -1 : 0));
                if (target < 0) target = 0;
                if (target >= nPages) target = nPages - 1;
                CGFloat targetOff = target * pageW;
                lg("DRAG_END dx=%.1f startPage=%d target=%d off=%.0f nPages=%d\n", (double)dx, startPage, target, (double)targetOff, nPages);
                if (target != startPage && g_scroll) {
                    lg("PAGE_APPLY enter targetOff=%.0f\n", (double)targetOff);
                    @try { g_scroll.contentOffset = CGPointMake(targetOff, g_scroll.contentOffset.y); } @catch (__unused NSException *e) {}
                    lg("PAGE_APPLY done off=%.0f\n", (double)g_scroll.contentOffset.x);
                    present_now();
                }
                return;
            }
            if (g_press_view) {
                lg("ICON_END captured=%d cancelled=%d\n", g_press_captured, ph == UITouchPhaseCancelled);
                g_press_down = 0;
                apply_press(g_press_view, NO);
                g_press_view = nil; g_press_captured = 0; g_press_release_pending = 0;
                present_now();
                return;
            }
            return;
        }
        return;
    }
    ((void (*)(id, SEL, UIEvent *))g_origSendEvent)(self, _cmd, event);
}

__attribute__((constructor)) static void swlive7_init(void) {
    g_log = fopen("/Volumes/SystemRoot/work/swlive7.log", "a");
    if (!g_log) g_log = fopen("/work/swlive7.log", "a");
    if (!g_log) return;
    const char *curNil = getenv("SIMUWEB_NSXPC_NIL");
    char nilBuf[512];
    if (curNil && *curNil) snprintf(nilBuf, sizeof nilBuf, "%s,com.apple.iconservices,com.apple.appprotectiond.read", curNil);
    else snprintf(nilBuf, sizeof nilBuf, "com.apple.iconservices,com.apple.appprotectiond.read");
    setenv("SIMUWEB_NSXPC_NIL", nilBuf, 1);
    lg("INIT7 start pid=%d nsxpc_nil=%s\n", (int)getpid(), nilBuf);
    UIApplication *app = [UIApplication sharedApplication];
    g_probeWin = (__bridge UIWindow *)pump_ptr(0x28940);
    g_homeWin = (__bridge UIWindow *)pump_ptr(0x28900);
    g_homeRoot = (__bridge UIView *)pump_ptr(0x28910);
    g_finalTv = (__bridge UIView *)pump_ptr(0x288d0);
    g_marker = (__bridge UIView *)pump_ptr(0x288c8);
    lg("PTR app=%p probe=%p/%s homeWin=%p/%s homeRoot=%p/%s tv=%p/%s marker=%p\n",
        (__bridge void*)app, (__bridge void*)g_probeWin, cn(g_probeWin),
        (__bridge void*)g_homeWin, cn(g_homeWin), (__bridge void*)g_homeRoot, cn(g_homeRoot),
        (__bridge void*)g_finalTv, cn(g_finalTv), (__bridge void*)g_marker);
    if (!app || !g_probeWin || !g_homeWin || !g_homeRoot || !g_finalTv) { lg("MISSING PTRS\n"); return; }

    // Load static backdrop layers once.
    CGImageRef wallCg = load_raw_bgra_image("/Volumes/SystemRoot/work/icons/wallpaper.bgra", 1206, 2622, "wall");
    if (wallCg) {
        g_wallpaper = [UIImage imageWithCGImage:wallCg scale:3.0 orientation:UIImageOrientationUp];
        CGImageRelease(wallCg);
    }
    for (UIWindow *w in app.windows) {
        const char *wn = cn(w);
        if (strstr(wn, "SBStatusBarWindow") && !strstr(wn, "ReusePool")) {
            UIView *sv = window_root_view(w);
            if (sv) g_status = render_view_layer_image(sv, 3.0);
            lg("STATUS win=%p/%s view=%p/%s img=%p size=%.0fx%.0f\n", (__bridge void*)w, wn, (__bridge void*)sv, cn(sv), (__bridge void*)g_status, g_status ? (double)g_status.size.width : 0.0, g_status ? (double)g_status.size.height : 0.0);
            break;
        }
    }
    lg("CACHE wall=%p status=%p\n", (__bridge void*)g_wallpaper, (__bridge void*)g_status);

    // Reattach the real SpringBoard Home Screen view to its home window so it
    // receives touches. The probe window stays as the opaque software
    // presenter, but its views ignore interaction so hit-testing falls through
    // to the real home window underneath.
    @try {
        if (g_homeRoot.superview != g_homeWin) {
            [g_homeRoot removeFromSuperview];
            g_homeRoot.frame = g_homeWin.bounds;
            [g_homeWin addSubview:g_homeRoot];
        }
        g_homeRoot.hidden = NO; g_homeRoot.alpha = 1.0; g_homeRoot.userInteractionEnabled = YES;
        g_homeWin.hidden = NO; g_homeWin.alpha = 1.0;
        g_homeWin.userInteractionEnabled = YES;
        lg("ATTACH root super=%p/%s rootwin=%p homeWin.window=%p homeWin.subs=%lu root.subs=%lu\n",
            (__bridge void*)g_homeRoot.superview, cn(g_homeRoot.superview), (__bridge void*)g_homeRoot.window,
            (__bridge void*)g_homeWin.window, (unsigned long)g_homeWin.subviews.count, (unsigned long)g_homeRoot.subviews.count);
    } @catch (NSException *ex) {
        lg("ATTACH EXC %s\n", [[ex description] UTF8String]);
    }
    @try {
        g_probeWin.userInteractionEnabled = NO;
        if (g_probeWin.rootViewController && g_probeWin.rootViewController.view)
            g_probeWin.rootViewController.view.userInteractionEnabled = NO;
        g_finalTv.userInteractionEnabled = NO;
        if (g_marker) { g_marker.hidden = YES; g_marker.userInteractionEnabled = NO; }
        g_finalTv.alpha = 1.0;
        lg("PASS probe.uie=%d tv.uie=%d probe.hidden=%d homeWin.hidden=%d homeWin.uie=%d keyProbe=%d keyHome=%d\n",
            (int)g_probeWin.userInteractionEnabled, (int)g_finalTv.userInteractionEnabled,
            (int)g_probeWin.hidden, (int)g_homeWin.hidden, (int)g_homeWin.userInteractionEnabled,
            (int)g_probeWin.isKeyWindow, (int)g_homeWin.isKeyWindow);
    } @catch (NSException *ex) {
        lg("PASS EXC %s\n", [[ex description] UTF8String]);
    }

    UIView *svView = find_view_class_rec(g_homeRoot, "SBIconScrollView", 0);
    if (svView && [svView isKindOfClass:[UIScrollView class]]) g_scroll = (UIScrollView *)svView;
    lg("SCROLL view=%p off=%.0f contentW=%.0f boundsW=%.0f\n", (__bridge void*)g_scroll,
        g_scroll ? (double)g_scroll.contentOffset.x : -1.0, g_scroll ? (double)g_scroll.contentSize.width : -1.0,
        g_scroll ? (double)g_scroll.bounds.size.width : -1.0);

    // Swizzle UIWindow -sendEvent: to observe real touch routing and trigger a
    // debounced software re-render after each tap/gesture.
    Class wc = [UIWindow class];
    Method m = class_getInstanceMethod(wc, @selector(sendEvent:));
    if (m) {
        g_origSendEvent = method_setImplementation(m, (IMP)sw_sendEvent);
        lg("SWIZZLE sendEvent old=%p new=%p\n", (void*)g_origSendEvent, (void*)sw_sendEvent);
    } else {
        lg("SWIZZLE missing sendEvent\n");
    }
    g_ready = 1;
    present_now();
}
