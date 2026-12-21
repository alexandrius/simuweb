// scenehost.dylib -- injected into SpringBoard (via the pump trampoline) to
// host the foreground app's FBScene with UIKit's own scene presenter view,
// the way attrapp's minimal home-screen process does. SpringBoard's own
// SBSwitcher app-open transition never puts the app's scene on the display in
// this stack; this bypasses it and shows the real app scene (rendered by the
// app and composited by backboardd) in SpringBoard's window.
#define _DARWIN_C_SOURCE 1
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>

static int g_fd = -1;
static void lg(const char *fmt, ...) {
    if (g_fd < 0) return;
    char b[1400];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (n > 0) write(g_fd, b, n < (int)sizeof b ? (size_t)n : sizeof b - 1);
}
static const char *cn(id o) {
    if (!o) return "(nil)";
    uintptr_t u = (uintptr_t)o;
    if (u < 0x100000000UL || u > 0x00007fffffffffffUL) return "(badptr)";
    Class c = object_getClass(o);
    const char *n = c ? class_getName(c) : "(?)";
    return n ? n : "(?)";
}
static BOOL responds(id o, const char *sel) {
    return o && [o respondsToSelector:sel_registerName(sel)];
}
static id send0(id o, const char *sel) {
    return ((id (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel));
}
static id send1(id o, const char *sel, id a) {
    return ((id (*)(id, SEL, id))objc_msgSend)(o, sel_registerName(sel), a);
}
static void vsend0(id o, const char *sel) {
    ((void (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel));
}
static int isend0(id o, const char *sel) {
    return ((int (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel));
}
static NSString *desc(id o) {
    if (!o) return @"(nil)";
    @try {
        if (responds(o, "description")) return [o description];
    } @catch (__unused NSException *e) {}
    return @"(?)";
}
static void *pp(unsigned long off) { return *(void **)(0xc36000000UL + off); }

static id g_presenter = nil;
static CALayer *g_hostLayer = nil;
static UIView *g_holder = nil;
static UIView *g_hosted = nil;
static id g_scene = nil;
static id g_sceneKey = nil;
static int g_ticks = 0;
static int g_toggle = 0;

static NSArray *scenesFrom(id obj, const char *tag) {
    if (!obj) return nil;
    if (!responds(obj, "allScenes")) return nil;
    id r = send0(obj, "allScenes");
    if ([r isKindOfClass:[NSArray class]]) return r;
    if ([r isKindOfClass:[NSSet class]]) return [r allObjects];
    return nil;
}

static NSArray *allScenes(void) {
    Class mgr = objc_getClass("FBSceneManager");
    if (!mgr) { lg("no FBSceneManager class\n"); return nil; }
    id shared = ((id (*)(id, SEL))objc_msgSend)((id)mgr, sel_registerName("sharedInstance"));
    if (!shared) { lg("FBSceneManager sharedInstance nil\n"); return nil; }
    NSArray *r = scenesFrom(shared, "manager");
    if (r) return r;
    // FBSceneManager owns its FBSceneWorkspace in _workspace.
    Ivar iv = class_getInstanceVariable(object_getClass(shared), "_workspace");
    if (!iv) return nil;
    id ws = object_getIvar(shared, iv);
    r = scenesFrom(ws, "workspace");
    return r;
}

static void logScenes(const char *tag, NSArray *scenes) {
    lg("[%s] scenes=%lu\n", tag, (unsigned long)scenes.count);
    NSUInteger i = 0;
    for (id s in scenes) {
        id ident = responds(s, "identifier") ? send0(s, "identifier") : nil;
        id cid = responds(s, "clientIdentity") ? send0(s, "clientIdentity") : nil;
        int active = responds(s, "isActive") ? isend0(s, "isActive") : -1;
        id lm = responds(s, "layerManager") ? send0(s, "layerManager") : nil;
        id layers = lm && responds(lm, "layers") ? send0(lm, "layers") : nil;
        unsigned long nlayers = [layers isKindOfClass:[NSSet class]] ? [(NSSet *)layers count] : ([layers isKindOfClass:[NSArray class]] ? [(NSArray *)layers count] : 0);
        lg("  scene[%lu] %p cls=%s ident=%s active=%d client=%s/%s layers=%lu\n", (unsigned long)i, (__bridge void *)s, cn(s),
           ident ? [[desc(ident) substringToIndex:MIN((NSUInteger)80, desc(ident).length)] UTF8String] : "(nil)", active,
           cn(cid), cid ? [[desc(cid) substringToIndex:MIN((NSUInteger)80, desc(cid).length)] UTF8String] : "(nil)", nlayers);
        i++;
    }
}

static BOOL sceneIsPreferences(id scene, int prefPid) {
    @try {
        id ident = responds(scene, "identifier") ? send0(scene, "identifier") : nil;
        NSString *ids = ident ? desc(ident) : @"";
        if ([ids rangeOfString:@"Preferences" options:NSCaseInsensitiveSearch].location != NSNotFound) return YES;
        if ([ids rangeOfString:@"com.apple.Preferences"].location != NSNotFound) return YES;
        id cid = responds(scene, "clientIdentity") ? send0(scene, "clientIdentity") : nil;
        NSString *cs = cid ? desc(cid) : @"";
        if (prefPid > 0 && [cs rangeOfString:[NSString stringWithFormat:@"%d", prefPid]].location != NSNotFound) return YES;
        if (responds(cid, "processIdentity")) {
            id pi = send0(cid, "processIdentity");
            if (pi && responds(pi, "pid") && isend0(pi, "pid") == prefPid) return YES;
        }
        if (responds(scene, "clientSettings")) {
            id cset = send0(scene, "clientSettings");
            NSString *css = cset ? desc(cset) : @"";
            if (prefPid > 0 && [css rangeOfString:[NSString stringWithFormat:@"%d", prefPid]].location != NSNotFound) return YES;
        }
        id settings = responds(scene, "settings") ? send0(scene, "settings") : nil;
        NSString *ss = settings ? desc(settings) : @"";
        if (prefPid > 0 && [ss rangeOfString:[NSString stringWithFormat:@"%d", prefPid]].location != NSNotFound) return YES;
    } @catch (__unused NSException *e) {}
    return NO;
}

static int findPreferencesPid(void) {
    @try {
        Class pmc = objc_getClass("FBProcessManager");
        if (!pmc) return 0;
        id pm = ((id (*)(id, SEL))objc_msgSend)((id)pmc, sel_registerName("sharedInstance"));
        if (!pm || !responds(pm, "allProcesses")) return 0;
        NSArray *procs = send0(pm, "allProcesses");
        for (id p in procs) {
            if (!responds(p, "bundleIdentifier")) continue;
            id b = send0(p, "bundleIdentifier");
            if ([b isKindOfClass:[NSString class]] && [(NSString *)b isEqualToString:@"com.apple.Preferences"]) {
                return responds(p, "pid") ? isend0(p, "pid") : 0;
            }
        }
    } @catch (__unused NSException *e) {}
    return 0;
}

static void read_app_ids(unsigned int *outCid, unsigned long long *outRid) {
    *outCid = 0; *outRid = 0;
    FILE *f = fopen("/Volumes/SystemRoot/work/apperr.log", "r");
    if (!f) f = fopen("/work/apperr.log", "r");
    if (!f) return;
    char line[1024];
    while (fgets(line, sizeof line, f)) {
        char *p = strstr(line, "winCid=0x");
        if (p) {
            unsigned int v = 0; unsigned long long r = 0;
            if (sscanf(p, "winCid=0x%x", &v) == 1 && v) *outCid = v;
            char *q = strstr(p, "renderId=0x");
            if (q && sscanf(q, "renderId=0x%llx", &r) == 1 && r) *outRid = r;
        }
    }
    fclose(f);
}

static unsigned int read_app_cid(void) {
    unsigned int cid = 0; unsigned long long rid = 0;
    read_app_ids(&cid, &rid);
    return cid;
}

static void log_layers(const char *tag, CALayer *l, int depth) {
    if (!l || depth > 3) return;
    id ctx = nil;
    if (responds(l, "context")) ctx = send0(l, "context");
    unsigned int cid = 0;
    if (ctx && responds(ctx, "contextId")) cid = (unsigned int)isend0(ctx, "contextId");
    unsigned int hostcid = 0;
    if (responds(l, "contextId")) hostcid = (unsigned int)isend0(l, "contextId");
    lg("  %s layer d=%d %p cls=%s cid=0x%x hostcid=0x%x f=(%.0f,%.0f %.0fx%.0f) hid=%d op=%.2f subs=%lu\n", tag, depth, (__bridge void *)l, cn(l), cid, hostcid,
       (double)l.frame.origin.x, (double)l.frame.origin.y, (double)l.frame.size.width, (double)l.frame.size.height, (int)l.hidden, (double)l.opacity, (unsigned long)l.sublayers.count);
    if (strstr(cn(l), "Host")) { NSString *s = desc(l); lg("    host desc=%s\n", [[s substringToIndex:MIN((NSUInteger)400, s.length)] UTF8String]); }
    for (CALayer *s in l.sublayers) log_layers(tag, s, depth + 1);
}

static void diag_snapshot(id scene, const char *tag) {
    @autoreleasepool {
        @try {
            lg("SNAP[%s] start scene=%p (%s) respondsCreate=%d\n", tag, (__bridge void *)scene, cn(scene), (int)responds(scene, "createSnapshot"));
            id snap = responds(scene, "createSnapshot") ? send0(scene, "createSnapshot") : nil;
            lg("SNAP[%s] scene=%p snapshot=%p (%s)\n", tag, (__bridge void *)scene, (__bridge void *)snap, cn(snap));
            if (!snap) return;
            if (responds(snap, "capture")) vsend0(snap, "capture");
            CGImageRef img = responds(snap, "CGImage") ? ((CGImageRef (*)(id, SEL))objc_msgSend)(snap, sel_registerName("CGImage")) : NULL;
            lg("SNAP[%s] img=%p\n", tag, img);
            if (!img) return;
            size_t w = CGImageGetWidth(img), h = CGImageGetHeight(img);
            lg("SNAP[%s] size=%zux%zu\n", tag, w, h);
            size_t stride = w * 4;
            uint8_t *buf = (uint8_t *)calloc(1, stride * h);
            CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGContextRef ctx = CGBitmapContextCreate(buf, w, h, 8, stride, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
            if (ctx) {
                CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), img);
                CGContextRelease(ctx);
            }
            CGColorSpaceRelease(cs);
            unsigned long long sum[4] = {0, 0, 0, 0};
            size_t nonzero = 0, step = 37;
            for (size_t i = 0; i < w * h; i += step) {
                uint8_t *p = buf + i * 4;
                sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; sum[3] += p[3];
                if (p[0] | p[1] | p[2]) nonzero++;
            }
            size_t samples = (w * h + step - 1) / step;
            lg("SNAP[%s] avg=(%llu,%llu,%llu,%llu) nonzero=%zu/%zu\n", tag, sum[0] / (samples ? samples : 1), sum[1] / (samples ? samples : 1), sum[2] / (samples ? samples : 1), sum[3] / (samples ? samples : 1), nonzero, samples);
            char path[128];
            snprintf(path, sizeof path, "/Volumes/SystemRoot/work/scene-snap-%s.png", tag);
            CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, (CFIndex)strlen(path), false);
            CGImageDestinationRef dst = url ? CGImageDestinationCreateWithURL(url, CFSTR("public.png"), 1, NULL) : NULL;
            if (dst) { CGImageDestinationAddImage(dst, img, NULL); CGImageDestinationFinalize(dst); CFRelease(dst); }
            if (url) CFRelease(url);
            free(buf);
        } @catch (NSException *ex) {
            lg("SNAP[%s] EXC %s: %s\n", tag, [[ex name] UTF8String], [[ex reason] UTF8String]);
        }
    }
}

static void tryHost(id scene) {
    if (g_presenter || !scene) return;
    @try {
        id pm = responds(scene, "uiPresentationManager") ? send0(scene, "uiPresentationManager") : nil;
        lg("tryHost scene=%p (%s) uiPresentationManager=%p (%s)\n", (__bridge void *)scene, cn(scene), (__bridge void *)pm, cn(pm));
        if (!pm) return;
        if (responds(scene, "settings")) { NSString *s = desc(send0(scene, "settings")); lg("scene settings=%s\n", [[s substringToIndex:MIN((NSUInteger)1500, s.length)] UTF8String]); }
        if (responds(scene, "clientSettings")) { NSString *s = desc(send0(scene, "clientSettings")); lg("scene clientSettings=%s\n", [[s substringToIndex:MIN((NSUInteger)1500, s.length)] UTF8String]); }
        id presenter = send1(pm, "createPresenterWithIdentifier:", @"simuweb");
        lg("presenter=%p (%s)\n", (__bridge void *)presenter, cn(presenter));
        if (!presenter) return;
        if (responds(presenter, "activate")) vsend0(presenter, "activate");
        UIView *hosted = responds(presenter, "presentationView") ? send0(presenter, "presentationView") : nil;
        lg("hosted=%p (%s)\n", (__bridge void *)hosted, cn(hosted));
        if (!hosted) return;

        UIApplication *app = [UIApplication sharedApplication];
        NSArray<UIWindow *> *wins = app.windows;
        lg("app windows=%lu\n", (unsigned long)wins.count);
        UIWindow *homeWin = (__bridge UIWindow *)pp(0x28900);
        UIWindow *topVisible = nil;
        for (UIWindow *w in wins) {
            UIView *rv = w.rootViewController ? w.rootViewController.view : nil;
            lg("  win %p cls=%s hid=%d alpha=%.2f level=%.1f frame=(%.0f,%.0f %.0fx%.0f) root=%s rvsubs=%lu winsubs=%lu\n",
               (__bridge void *)w, cn(w), (int)w.hidden, (double)w.alpha, (double)w.windowLevel,
               (double)w.frame.origin.x, (double)w.frame.origin.y, (double)w.frame.size.width, (double)w.frame.size.height,
               cn(w.rootViewController), (unsigned long)rv.subviews.count, (unsigned long)w.subviews.count);
            if (!w.hidden && w.frame.size.width >= 300 && w.frame.size.height >= 600 && !topVisible) topVisible = w;
            if (!w.hidden && w.frame.size.width >= 300 && w.frame.size.height >= 600 && w.windowLevel > topVisible.windowLevel) topVisible = w;
        }
        lg("homeWin=%p topVisible=%p level=%.1f\n", (__bridge void *)homeWin, (__bridge void *)topVisible, topVisible ? (double)topVisible.windowLevel : -1.0);
        UIWindowScene *ws = homeWin ? homeWin.windowScene : (topVisible ? topVisible.windowScene : nil);
        lg("windowScene=%p (%s)\n", (__bridge void *)ws, cn(ws));
        UIWindow *overlay = nil;
        if (ws) {
            overlay = [[UIWindow alloc] initWithWindowScene:ws];
            overlay.windowLevel = 4000.0;
            overlay.frame = homeWin ? homeWin.screen.bounds : ws.coordinateSpace.bounds;
            overlay.backgroundColor = [UIColor blackColor];
            UIViewController *vc = [UIViewController new];
            overlay.rootViewController = vc;
            overlay.hidden = YES;
            lg("overlay window=%p frame=(%.0f,%.0f %.0fx%.0f)\n", (__bridge void *)overlay, (double)overlay.frame.origin.x, (double)overlay.frame.origin.y, (double)overlay.frame.size.width, (double)overlay.frame.size.height);
        } else {
            overlay = topVisible;
        }
        if (!overlay) { lg("no overlay window\n"); return; }
        UIView *rootView = overlay.rootViewController.view;
        lg("STEP rootView=%p bounds=(%.0f,%.0f %.0fx%.0f)\n", (__bridge void *)rootView, (double)rootView.bounds.origin.x, (double)rootView.bounds.origin.y, (double)rootView.bounds.size.width, (double)rootView.bounds.size.height);
        UIView *holder = [[UIView alloc] initWithFrame:rootView.bounds];
        holder.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        holder.backgroundColor = [UIColor blackColor];
        hosted.frame = holder.bounds;
        hosted.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        lg("STEP holder=%p hosted=%p hostBounds=(%.0f,%.0f %.0fx%.0f)\n", (__bridge void *)holder, (__bridge void *)hosted, (double)hosted.bounds.origin.x, (double)hosted.bounds.origin.y, (double)hosted.bounds.size.width, (double)hosted.bounds.size.height);
        [holder addSubview:hosted];
        lg("STEP added hosted to holder\n");
        [rootView addSubview:holder];
        lg("STEP added holder to rootView\n");
        if (ws && overlay) {
            overlay.hidden = NO;
            [overlay makeKeyAndVisible];
            lg("STEP overlay shown\n");
        }
        log_layers("hosted", hosted.layer, 0);
        lg("STEP logged layers\n");
#ifdef SCENEHOST_DIRECTHOST
        {
            unsigned int ac = 0; unsigned long long ar = 0;
            read_app_ids(&ac, &ar);
            Class lh = NSClassFromString(@"CALayerHost");
            lg("DIRECTHOST appCid=0x%x appRid=0x%llx layerHostClass=%p\n", ac, ar, (void *)(uintptr_t)(lh != nil));
            if (lh && ac) {
                CALayer *hl = (CALayer *)((id (*)(id, SEL))objc_msgSend)((id)lh, sel_registerName("layer"));
                @try { [hl setValue:@(ac) forKey:@"contextId"]; } @catch (NSException *ex) { lg("DIRECTHOST contextId EXC %s\n", [[ex reason] UTF8String]); }
                if (ar) { @try { [hl setValue:@(ar) forKey:@"layerId"]; } @catch (NSException *ex) { lg("DIRECTHOST layerId EXC %s\n", [[ex reason] UTF8String]); } }
                hl.frame = holder.layer.bounds;
                [holder.layer addSublayer:hl];
                hosted.hidden = YES;
                g_hostLayer = hl;
                lg("DIRECTHOST added hl=%p frame=(%.0f,%.0f %.0fx%.0f)\n", (__bridge void *)hl, (double)hl.frame.origin.x, (double)hl.frame.origin.y, (double)hl.frame.size.width, (double)hl.frame.size.height);
            }
        }
#endif
        g_presenter = presenter;
        g_holder = holder;
        g_hosted = hosted;
        g_scene = scene;
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        holder.alpha = 1.0;
        [CATransaction commit];
        [CATransaction flush];
        lg("HOSTED scene=%p presenter=%p hosted=%p holder=%p overlay=%p rootView=%p\n", (__bridge void *)scene, (__bridge void *)presenter, (__bridge void *)hosted, (__bridge void *)holder, (__bridge void *)overlay, (__bridge void *)rootView);
    } @catch (NSException *ex) {
        lg("tryHost EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
    }
}

#ifdef SCENEHOST_NEWSCENE
static id findPreferencesProcess(void) {
    @try {
        Class pmc = objc_getClass("FBProcessManager");
        if (!pmc) return nil;
        id pm = ((id (*)(id, SEL))objc_msgSend)((id)pmc, sel_registerName("sharedInstance"));
        if (!pm || !responds(pm, "allProcesses")) return nil;
        for (id p in send0(pm, "allProcesses")) {
            if (responds(p, "bundleIdentifier")) {
                id b = send0(p, "bundleIdentifier");
                if ([b isKindOfClass:[NSString class]] && [(NSString *)b isEqualToString:@"com.apple.Preferences"]) return p;
            }
        }
    } @catch (__unused NSException *e) {}
    return nil;
}
static id createNewScene(id process) {
    @try {
        int pid = responds(process, "pid") ? isend0(process, "pid") : 0;
        id ident = responds(process, "identity") ? send0(process, "identity") : nil;
        lg("NEWSCENE process=%p pid=%d identity=%p (%s)\n", (__bridge void *)process, pid, (__bridge void *)ident, cn(ident));
        if (!ident) return nil;
        Class dc = NSClassFromString(@"FBSMutableSceneDefinition");
        Class ic = NSClassFromString(@"FBSSceneIdentity");
        Class cc = NSClassFromString(@"FBSSceneClientIdentity");
        Class sc = NSClassFromString(@"UIApplicationSceneSpecification");
        Class pc = NSClassFromString(@"FBSMutableSceneParameters");
        if (!dc || !ic || !cc || !sc || !pc) { lg("NEWSCENE missing classes %d %d %d %d %d\n", dc != nil, ic != nil, cc != nil, sc != nil, pc != nil); return nil; }
        id def = ((id (*)(id, SEL))objc_msgSend)((id)dc, sel_registerName("definition"));
        id identity = ((id (*)(id, SEL, id))objc_msgSend)((id)ic, sel_registerName("identityForIdentifier:"), [NSString stringWithFormat:@"simuweb-pref-%d", pid]);
        id clientIdentity = ((id (*)(id, SEL, id))objc_msgSend)((id)cc, sel_registerName("identityForProcessIdentity:"), ident);
        id spec = ((id (*)(id, SEL))objc_msgSend)((id)sc, sel_registerName("specification"));
        ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setIdentity:"), identity);
        ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setClientIdentity:"), clientIdentity);
        ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setSpecification:"), spec);
        id params = ((id (*)(id, SEL, id))objc_msgSend)((id)pc, sel_registerName("parametersForSpecification:"), spec);
        UIScreen *screen = [UIScreen mainScreen];
        ((void (*)(id, SEL, id))objc_msgSend)(params, sel_registerName("updateSettingsWithBlock:"), ^(id settings) {
            ((void (*)(id, SEL, id))objc_msgSend)(settings, sel_registerName("setDisplayConfiguration:"), [screen valueForKey:@"displayConfiguration"]);
            CGRect b = screen.bounds;
            ((void (*)(id, SEL, CGRect))objc_msgSend)(settings, sel_registerName("setFrame:"), b);
            ((void (*)(id, SEL, double))objc_msgSend)(settings, sel_registerName("setLevel:"), 1.0);
            ((void (*)(id, SEL, BOOL))objc_msgSend)(settings, sel_registerName("setForeground:"), YES);
            ((void (*)(id, SEL, long))objc_msgSend)(settings, sel_registerName("setInterfaceOrientation:"), (long)UIInterfaceOrientationPortrait);
            ((void (*)(id, SEL, BOOL))objc_msgSend)(settings, sel_registerName("setCanShowAlerts:"), YES);
            ((void (*)(id, SEL, long))objc_msgSend)(settings, sel_registerName("setStatusBarParts:"), 0xFFFFL);
            ((void (*)(id, SEL, long))objc_msgSend)(settings, sel_registerName("setUserInterfaceStyle:"), (long)UIUserInterfaceStyleLight);
        });
        Class mgrc = objc_getClass("FBSceneManager");
        id shared = ((id (*)(id, SEL))objc_msgSend)((id)mgrc, sel_registerName("sharedInstance"));
        id scene = ((id (*)(id, SEL, id, id))objc_msgSend)(shared, sel_registerName("createSceneWithDefinition:initialParameters:"), def, params);
        lg("NEWSCENE created scene=%p (%s) active=%d\n", (__bridge void *)scene, cn(scene), scene && responds(scene, "isActive") ? isend0(scene, "isActive") : -1);
        if (scene && responds(scene, "activateWithTransitionContext:") && !(responds(scene, "isActive") && isend0(scene, "isActive"))) {
            ((void (*)(id, SEL, id))objc_msgSend)(scene, sel_registerName("activateWithTransitionContext:"), nil);
            lg("NEWSCENE activated active=%d\n", isend0(scene, "isActive"));
        }
        return scene;
    } @catch (NSException *ex) {
        lg("NEWSCENE EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
    }
    return nil;
}
#endif

static void tick(void) {
    @autoreleasepool {
        g_ticks++;
        int prefPid = findPreferencesPid();
        NSArray *scenes = allScenes();
        if (g_ticks <= 3 || g_ticks % 5 == 0) {
            lg("tick=%d prefPid=%d\n", g_ticks, prefPid);
            logScenes("scenes", scenes);
        }
        if (!g_presenter && scenes) {
#ifdef SCENEHOST_NEWSCENE
            static int triedNew;
            id proc = findPreferencesProcess();
            if (proc && !triedNew) {
                triedNew = 1;
                id ns = createNewScene(proc);
                if (ns) {
                    tryHost(ns);
                    if (g_presenter) return;
                }
            }
#endif
            id match = nil;
            for (id s in scenes) {
                if (sceneIsPreferences(s, prefPid)) { match = s; break; }
            }
#ifdef SCENEHOST_ANY
            if (!match && scenes.count > 0) match = scenes.firstObject;
#endif
            if (match) tryHost(match);
        }
        if (g_hosted) {
#ifdef SCENEHOST_VERYSLOW
            const int every = 16;
#else
            const int every = 6;
#endif
            if (g_ticks % every == 0) {
                g_toggle = !g_toggle;
                [CATransaction begin];
                [CATransaction setDisableActions:YES];
                g_hosted.alpha = g_toggle ? 0.99 : 1.0;
                [CATransaction commit];
                [CATransaction flush];
            }
            if (g_ticks % 12 == 0 && g_scene) {
                id lm = responds(g_scene, "layerManager") ? send0(g_scene, "layerManager") : nil;
                id layers = lm && responds(lm, "layers") ? send0(lm, "layers") : nil;
                lg("hosted tick=%d sceneActive=%d layers=%s\n", g_ticks, responds(g_scene, "isActive") ? isend0(g_scene, "isActive") : -1,
                   layers ? [[desc(layers) substringToIndex:MIN((NSUInteger)120, desc(layers).length)] UTF8String] : "(nil)");
            }
        }
    }
}

static dispatch_source_t g_timer = nil;
__attribute__((constructor)) static void scenehost_init(void) {
    g_fd = open("/Volumes/SystemRoot/work/scenehost.log", O_WRONLY | O_CREAT | O_APPEND, 0644);
    lg("\nSCENEHOST start pid=%d\n", (int)getpid());
    dispatch_queue_t q = dispatch_get_main_queue();
    g_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    dispatch_source_set_timer(g_timer, dispatch_time(DISPATCH_TIME_NOW, 300ll * NSEC_PER_MSEC), 700ll * NSEC_PER_MSEC, 50ll * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(g_timer, ^{ tick(); });
    dispatch_resume(g_timer);
    lg("SCENEHOST timer started\n");
}
