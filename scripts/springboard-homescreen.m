// Minimal home-screen host to replace SpringBoard.app/SpringBoard inside the
// unkernel iOS simulator snapshot (attrapp-style, see
// https://github.com/everlof/attrapp device/homescreen.m).
//
// It does only what the browser-native live simulator needs:
//   * FBSystemShellInitialize + UIApplicationMain(UISystemShellApplication)
//     so FrontBoard/backboardd treat this process as the system app;
//   * a UIRootSceneWindow display window hosting our UIWindow (CALayerHost);
//   * an FBProcessManager observer that creates an FBScene for each connecting
//     application process and shows its UIKit scene presentationView;
//   * launches com.apple.Preferences (Settings) with the simulator shims.
//
// No SBSwitcher, no icons, no widgets, no pump window, no full SpringBoard.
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
#include <unistd.h>
#include <fcntl.h>
#include <dlfcn.h>
#include <sys/time.h>

static int g_log = -1;
static void lg(const char *fmt, ...) {
    if (g_log < 0) return;
    char b[1600];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (n > 0) write(g_log, b, n < (int)sizeof b ? (size_t)n : sizeof b - 1);
}
static const char *cn(id o) {
    if (!o) return "(nil)";
    Class c = object_getClass(o);
    const char *n = c ? class_getName(c) : "(?)";
    return n ? n : "(?)";
}
static BOOL responds(id o, const char *sel) { return o && [o respondsToSelector:sel_registerName(sel)]; }
static id send0(id o, const char *sel) { return ((id (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel)); }
static void vsend0(id o, const char *sel) { ((void (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel)); }
static int isend0(id o, const char *sel) { return ((int (*)(id, SEL))objc_msgSend)(o, sel_registerName(sel)); }
static long long now_ms(void) { struct timeval tv; gettimeofday(&tv, NULL); return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000; }
static NSString *desc(id o) {
    if (!o) return @"(nil)";
    @try { if (responds(o, "description")) return [o description]; } @catch (__unused NSException *e) {}
    return @"(?)";
}

// ---- private FrontBoard / RunningBoard declarations (by name) ----
@interface NSObject (SimuWebFB)
+ (instancetype)sharedInstance;
+ (instancetype)definition;
+ (instancetype)specification;
+ (id)identityForIdentifier:(NSString *)identifier;
+ (id)identityForProcessIdentity:(id)identity;
+ (id)identityForEmbeddedApplicationIdentifier:(NSString *)identifier;
+ (instancetype)parametersForSpecification:(id)specification;
- (instancetype)initWithIdentity:(id)identity;
- (NSArray *)allProcesses;
- (NSArray *)applicationProcessesForBundleIdentifier:(NSString *)bundle;
- (BOOL)isCurrentProcess;
- (BOOL)isKindOfClass:(Class)cls;
- (id)identity;
- (id)bundleIdentifier;
- (int)pid;
- (void)addObserver:(id)observer;
- (void)setIdentity:(id)identity;
- (void)setClientIdentity:(id)identity;
- (void)setSpecification:(id)specification;
- (void)updateSettingsWithBlock:(void (^)(NSObject *settings))block;
- (id)createSceneWithDefinition:(id)definition initialParameters:(id)parameters;
- (BOOL)isActive;
- (void)activateWithTransitionContext:(id)context;
- (id)uiPresentationManager;
- (id)createPresenterWithIdentifier:(NSString *)identifier;
- (void)activate;
- (UIView *)presentationView;
- (void)setEnvironment:(NSDictionary *)environment;
- (void)setArguments:(NSArray *)arguments;
- (void)setStandardOutputURL:(NSURL *)url;
- (void)setStandardErrorURL:(NSURL *)url;
- (void)launchProcessWithContext:(id)context;
- (void)setDisplayConfiguration:(id)configuration;
- (void)setFrame:(CGRect)frame;
- (void)setLevel:(double)level;
- (void)setForeground:(BOOL)foreground;
- (void)setInterfaceOrientation:(NSInteger)orientation;
- (void)setCanShowAlerts:(BOOL)can;
- (void)setStatusBarParts:(NSInteger)parts;
- (void)setUserInterfaceStyle:(NSUInteger)style;
- (void)setCornerRadiusConfiguration:(id)configuration;
@end

@interface SimuWebHome : UIViewController
@end
@implementation SimuWebHome
- (void)viewDidLoad { [super viewDidLoad]; self.view.backgroundColor = [UIColor blackColor]; }
@end

@interface SimuWebHomeScreen : NSObject <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *display;
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, id> *scenes;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, id> *presenters;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, UIView *> *holders;
@property (nonatomic, strong) NSMutableArray<NSNumber *> *order;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, UIView *> *bars;
@property (nonatomic, strong) id statusBar;
@property (nonatomic, strong) id corner;
@property (nonatomic) BOOL launchedApp;
@end

@implementation SimuWebHomeScreen {
    dispatch_source_t _tick;
    int _ticks;
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    @autoreleasepool {
        UIScreen *screen = [UIScreen mainScreen];
        lg("HOME launched pid=%d screen=(%.0f,%.0f %.0fx%.0f) scale=%.2f envKeys=%lu\n", (int)getpid(),
           (double)screen.bounds.origin.x, (double)screen.bounds.origin.y, (double)screen.bounds.size.width, (double)screen.bounds.size.height,
           (double)screen.scale, (unsigned long)NSProcessInfo.processInfo.environment.count);
        _scenes = [NSMutableDictionary dictionary];
        _presenters = [NSMutableDictionary dictionary];
        _holders = [NSMutableDictionary dictionary];
        _bars = [NSMutableDictionary dictionary];
        _order = [NSMutableArray array];
        Class rootCls = NSClassFromString(@"UIRootSceneWindow");
        if (rootCls) {
            id dc = [screen valueForKey:@"displayConfiguration"];
            _display = ((id (*)(id, SEL, id))objc_msgSend)([rootCls alloc], sel_registerName("initWithDisplayConfiguration:"), dc);
        }
        lg("HOME display=%p cls=%s dc=%s\n", (__bridge void *)_display, cn(_display), _display ? [[desc([screen valueForKey:@"displayConfiguration"]) substringToIndex:MIN((NSUInteger)100, desc([screen valueForKey:@"displayConfiguration"]).length)] UTF8String] : "(nil)");
        _display.rootViewController = [SimuWebHome new];
        _display.hidden = NO;
        UIWindowScene *ds = _display.windowScene;
        _window = ds ? [[UIWindow alloc] initWithWindowScene:ds] : [[UIWindow alloc] initWithFrame:screen.bounds];
        _window.rootViewController = [SimuWebHome new];
        _window.hidden = NO;
        // Show _window inside the display window with a CALayerHost (attrapp's
        // ShowWindowOnDisplay): the window's context is composited by backboardd.
        SEL csel = sel_registerName("_contextId");
        uint32_t ctx = [_window respondsToSelector:csel] ? (uint32_t)((uintptr_t (*)(id, SEL))objc_msgSend)(_window, csel) : 0;
        Class hostCls = NSClassFromString(@"CALayerHost");
        if (hostCls && ctx) {
            CALayer *host = (CALayer *)((id (*)(id, SEL))objc_msgSend)((id)hostCls, sel_registerName("layer"));
            @try { [host setValue:@(ctx) forKey:@"contextId"]; } @catch (__unused NSException *e) {}
            UIView *dv = _display.rootViewController.view;
            host.frame = dv.bounds;
            [dv.layer addSublayer:host];
            lg("HOME display host ctx=0x%x frame=(%.0f,%.0f %.0fx%.0f)\n", ctx, (double)host.frame.origin.x, (double)host.frame.origin.y, (double)host.frame.size.width, (double)host.frame.size.height);
        }
        // Observe application processes; host each one's FBScene.
        id pm = [NSClassFromString(@"FBProcessManager") sharedInstance];
        if (pm && responds(pm, "addObserver:")) {
            ((void (*)(id, SEL, id))objc_msgSend)(pm, sel_registerName("addObserver:"), self);
            lg("HOME observing FBProcessManager %p\n", (__bridge void *)pm);
            if (responds(pm, "allProcesses")) {
                for (id p in send0(pm, "allProcesses")) {
                    if ([p isKindOfClass:NSClassFromString(@"FBApplicationProcess")] && !(responds(p, "isCurrentProcess") && isend0(p, "isCurrentProcess"))) {
                        lg("HOME existing process pid=%d bundle=%s\n", responds(p, "pid") ? isend0(p, "pid") : -1, responds(p, "bundleIdentifier") ? [[desc(send0(p, "bundleIdentifier")) substringToIndex:MIN((NSUInteger)60, desc(send0(p, "bundleIdentifier")).length)] UTF8String] : "?");
                        [self hostProcess:p];
                    }
                }
            }
        } else lg("HOME no FBProcessManager (%p)\n", (__bridge void *)pm);

        // Keep SpringBoard's 4 s commit pump (gentle: the software GPU and
        // guest memory cannot take rapid full-screen commits).
        _tick = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(_tick, dispatch_time(DISPATCH_TIME_NOW, 2000ll * NSEC_PER_MSEC), 2500ll * NSEC_PER_MSEC, 100ll * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(_tick, ^{ [self tick]; });
        dispatch_resume(_tick);

        // Launch the real Settings app after the host has checked in.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2500ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [self launchPreferences]; });
    }
    return YES;
}

- (void)processManager:(id)manager didAddProcess:(NSObject *)process {
    if (!process) return;
    if (responds(process, "isCurrentProcess") && isend0(process, "isCurrentProcess")) return;
    int pid = responds(process, "pid") ? isend0(process, "pid") : -1;
    NSString *bundle = responds(process, "bundleIdentifier") ? send0(process, "bundleIdentifier") : nil;
    lg("HOME process added pid=%d cls=%s bundle=%s\n", pid, cn(process), bundle ? bundle.UTF8String : "(nil)");
    if (![process isKindOfClass:NSClassFromString(@"FBApplicationProcess")]) return;
    if ([bundle isEqualToString:@"com.apple.InputUI"]) return;
    dispatch_async(dispatch_get_main_queue(), ^{ [self hostProcess:process]; });
}

- (void)processManager:(id)manager didRemoveProcess:(NSObject *)process {
    int pid = responds(process, "pid") ? isend0(process, "pid") : -1;
    lg("HOME process removed pid=%d\n", pid);
    dispatch_async(dispatch_get_main_queue(), ^{
        NSNumber *key = @(pid);
        if (self.holders[key]) { [self.holders[key] removeFromSuperview]; [self.holders removeObjectForKey:key]; }
        if (responds(self.presenters[key], "invalidate")) vsend0(self.presenters[key], "invalidate");
        [self.presenters removeObjectForKey:key];
        [self.scenes removeObjectForKey:key];
        [self.order removeObject:key];
    });
}

- (void)hostProcess:(id)process {
    @autoreleasepool {
        @try {
            int pid = responds(process, "pid") ? isend0(process, "pid") : -1;
            NSNumber *key = @(pid);
            if (!process || pid <= 0 || self.scenes[key]) return;
            id ident = responds(process, "identity") ? send0(process, "identity") : nil;
            Class dc = NSClassFromString(@"FBSMutableSceneDefinition");
            Class ic = NSClassFromString(@"FBSSceneIdentity");
            Class cc = NSClassFromString(@"FBSSceneClientIdentity");
            Class sc = NSClassFromString(@"UIApplicationSceneSpecification");
            Class pc = NSClassFromString(@"FBSMutableSceneParameters");
            Class mgrc = NSClassFromString(@"FBSceneManager");
            if (!dc || !ic || !cc || !sc || !pc || !mgrc || !ident) { lg("HOME host pid=%d missing classes/ident\n", pid); return; }
            id def = ((id (*)(id, SEL))objc_msgSend)((id)dc, sel_registerName("definition"));
            id identity = ((id (*)(id, SEL, id))objc_msgSend)((id)ic, sel_registerName("identityForIdentifier:"), [NSString stringWithFormat:@"simuweb-%d", pid]);
            id clientIdentity = ((id (*)(id, SEL, id))objc_msgSend)((id)cc, sel_registerName("identityForProcessIdentity:"), ident);
            id spec = ((id (*)(id, SEL))objc_msgSend)((id)sc, sel_registerName("specification"));
            ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setIdentity:"), identity);
            ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setClientIdentity:"), clientIdentity);
            ((void (*)(id, SEL, id))objc_msgSend)(def, sel_registerName("setSpecification:"), spec);
            id params = ((id (*)(id, SEL, id))objc_msgSend)((id)pc, sel_registerName("parametersForSpecification:"), spec);
            UIScreen *screen = [UIScreen mainScreen];
            ((void (*)(id, SEL, void (^)(id)))objc_msgSend)(params, sel_registerName("updateSettingsWithBlock:"), ^(id settings) {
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
            id shared = ((id (*)(id, SEL))objc_msgSend)((id)mgrc, sel_registerName("sharedInstance"));
            id scene = ((id (*)(id, SEL, id, id))objc_msgSend)(shared, sel_registerName("createSceneWithDefinition:initialParameters:"), def, params);
            lg("HOME scene pid=%d scene=%p (%s) active=%d\n", pid, (__bridge void *)scene, cn(scene), scene && responds(scene, "isActive") ? isend0(scene, "isActive") : -1);
            if (!scene) return;
            if (responds(scene, "activateWithTransitionContext:") && !(responds(scene, "isActive") && isend0(scene, "isActive"))) {
                ((void (*)(id, SEL, id))objc_msgSend)(scene, sel_registerName("activateWithTransitionContext:"), nil);
            }
            self.scenes[key] = scene;
            id pmgr = responds(scene, "uiPresentationManager") ? send0(scene, "uiPresentationManager") : nil;
            id presenter = pmgr && responds(pmgr, "createPresenterWithIdentifier:") ? ((id (*)(id, SEL, id))objc_msgSend)(pmgr, sel_registerName("createPresenterWithIdentifier:"), @"simuweb") : nil;
            if (presenter && responds(presenter, "activate")) vsend0(presenter, "activate");
            UIView *hosted = presenter && responds(presenter, "presentationView") ? send0(presenter, "presentationView") : nil;
            lg("HOME presenter=%p (%s) hosted=%p (%s)\n", (__bridge void *)presenter, cn(presenter), (__bridge void *)hosted, cn(hosted));
            if (!hosted) return;
            UIView *root = self.window.rootViewController.view;
            UIView *holder = [[UIView alloc] initWithFrame:root.bounds];
            holder.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
            holder.backgroundColor = [UIColor blackColor];
            hosted.frame = holder.bounds;
            hosted.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
            [holder addSubview:hosted];
            [root addSubview:holder];
            self.presenters[key] = presenter;
            self.holders[key] = holder;
            [self.order addObject:key];
            [CATransaction begin]; [CATransaction setDisableActions:YES]; holder.alpha = 1.0; [CATransaction commit]; [CATransaction flush];
            lg("HOME hosted pid=%d holder=%p\n", pid, (__bridge void *)holder);
        } @catch (NSException *ex) {
            lg("HOME host EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
        }
    }
}

- (void)tick {
    @autoreleasepool {
        _ticks++;
        if (self.order.count && _ticks % 2 == 0) {
            for (NSNumber *key in self.order) {
                UIView *h = self.holders[key];
                if (!h) continue;
                [CATransaction begin]; [CATransaction setDisableActions:YES];
                h.alpha = (_ticks % 4 == 0) ? 0.995 : 1.0;
                [CATransaction commit]; [CATransaction flush];
            }
        }
        if (_ticks % 12 == 0) {
            lg("HOME tick=%d scenes=%lu order=%s ts=%lld\n", _ticks, (unsigned long)self.scenes.count, desc(self.order).UTF8String, now_ms());
        }
    }
}

- (void)launchPreferences {
    @autoreleasepool {
        if (self.launchedApp) return;
        self.launchedApp = YES;
        @try {
            NSString *bundle = @"com.apple.Preferences";
            Class rbc = NSClassFromString(@"RBSProcessIdentity");
            Class ctxc = NSClassFromString(@"FBMutableProcessExecutionContext");
            Class pmc = NSClassFromString(@"FBProcessManager");
            if (!rbc || !ctxc || !pmc) { lg("HOME launch missing classes\n"); return; }
            id identity = ((id (*)(id, SEL, id))objc_msgSend)((id)rbc, sel_registerName("identityForEmbeddedApplicationIdentifier:"), bundle);
            id context = ((id (*)(id, SEL, id))objc_msgSend)((id)[ctxc alloc], sel_registerName("initWithIdentity:"), identity);
            NSMutableDictionary *env = [NSMutableDictionary dictionaryWithDictionary:NSProcessInfo.processInfo.environment];
            NSMutableArray *ins = [NSMutableArray array];
            for (NSString *lib in @[@"/Volumes/SystemRoot/work/asl-noop.dylib", @"/Volumes/SystemRoot/work/mallocshim.dylib", @"/Volumes/SystemRoot/work/libsimshim.dylib", @"/Volumes/SystemRoot/work/displaylink-loader.dylib", @"/Volumes/SystemRoot/work/stderr-log.dylib", @"/Volumes/SystemRoot/work/sandbox-ok.dylib", @"/Volumes/SystemRoot/work/cxa-log.dylib", @"/Volumes/SystemRoot/work/x86sim-payload/host/simaudio/arm64/libsimaudio.dylib"]) [ins addObject:lib];
            NSString *existing = env[@"DYLD_INSERT_LIBRARIES"];
            if (existing.length) [ins addObject:existing];
            env[@"DYLD_INSERT_LIBRARIES"] = [ins componentsJoinedByString:@":"];
            env[@"SIMUWEB_LS_TMPFS"] = @"1";
            env[@"SIMUWEB_SKIP_COVERSHEET"] = @"1";
            env[@"SIMUWEB_XPC_FAILFAST_SELF_ONLY"] = @"SpringBoard";
            env[@"SIMUWEB_XPC_TRACE_MAIN"] = @"1";
            env[@"SIMUWEB_IGNORE_EXIT2"] = @"1";
            env[@"SIMUWEB_SKIP_BB_SECTION_INFO"] = @"1";
            env[@"SIMUWEB_XPC_TRACE_SYNC"] = @"1";
            env[@"SIMUWEB_SKIP_APERTURE"] = @"1";
            if (responds(context, "setEnvironment:")) ((void (*)(id, SEL, id))objc_msgSend)(context, sel_registerName("setEnvironment:"), env);
            if (responds(context, "setStandardOutputURL:")) ((void (*)(id, SEL, id))objc_msgSend)(context, sel_registerName("setStandardOutputURL:"), [NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/appout.log"]);
            if (responds(context, "setStandardErrorURL:")) ((void (*)(id, SEL, id))objc_msgSend)(context, sel_registerName("setStandardErrorURL:"), [NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/apperr.log"]);
            id pm = ((id (*)(id, SEL))objc_msgSend)((id)pmc, sel_registerName("sharedInstance"));
            lg("HOME launching %s identity=%p context=%p pm=%p\n", bundle.UTF8String, (__bridge void *)identity, (__bridge void *)context, (__bridge void *)pm);
            if (responds(pm, "launchProcessWithContext:")) ((void (*)(id, SEL, id))objc_msgSend)(pm, sel_registerName("launchProcessWithContext:"), context);
            else lg("HOME launchProcessWithContext unavailable\n");
        } @catch (NSException *ex) {
            lg("HOME launch EXC %s: %s\n", [[ex name] UTF8String], [[ex reason] UTF8String]);
        }
    }
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        g_log = open("/Volumes/SystemRoot/work/homescreen.log", O_WRONLY | O_CREAT | O_APPEND, 0644);
        lg("\nHOME start pid=%d ts=%lld\n", (int)getpid(), now_ms());
        const char *env = getenv("DYLD_INSERT_LIBRARIES");
        lg("HOME env DYLD_INSERT_LIBRARIES=%s\n", env ? env : "(nil)");
        id (*initialize)(void (^)(NSObject *)) = dlsym(RTLD_DEFAULT, "FBSystemShellInitialize");
        if (!initialize) {
            dlopen("/System/Library/PrivateFrameworks/FrontBoard.framework/FrontBoard", RTLD_NOW);
            initialize = dlsym(RTLD_DEFAULT, "FBSystemShellInitialize");
        }
        if (!initialize) { lg("HOME no FBSystemShellInitialize\n"); return 1; }
        static id kept;
        kept = initialize(^(NSObject *shellOptions) { lg("HOME shell options=%s\n", [[desc(shellOptions) substringToIndex:MIN((NSUInteger)200, desc(shellOptions).length)] UTF8String]); });
        lg("HOME shell initialized=%p\n", (__bridge void *)kept);
        return UIApplicationMain(argc, argv, @"UISystemShellApplication", @"SimuWebHomeScreen");
    }
}
