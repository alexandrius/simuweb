// The lab's home-screen process: what SpringBoard is to a Simulator device, with nothing in it but the one
// job this lab needs from it, which is to put an app's scene on the display.
//
//   homescreen [seconds]        stays that long (default: until it is ended)
//
// It starts the way SpringBoard's main function does: FrontBoard's FBSystemShellInitialize, then
// UIApplicationMain with UIKit's application class for a home-screen process. FrontBoard checks in with the
// compositor, connects the display, and listens for apps on com.apple.frontboard.systemappservices; an app
// that starts in the device finds it there. The app first asks what it is starting on, and UIKitServices'
// own server answers here, with this model's safe areas, corner radius and cut-out from SpringBoard's tables. For
// every process that then connects, this makes a scene the size of the screen with FrontBoard's scene
// manager, and puts UIKit's own view for a hosted scene into the home screen's window, which the window on the
// display shows (ShowWindowOnDisplay). The app's layers are drawn by the compositor inside this window, and
// touches on them go to the app.
//
// It also draws the status bar. An app has none: its scene only says whether it wants one and how dark, and
// the home-screen process puts UIKit's own bar over the app (see "The status bar" below).
//
// Several apps can run at once, two copies of one app among them. Each has a scene as large as the screen,
// all of them in the foreground, and a status bar of its own over it. The screen shows the app whose view is
// on top: the one that connected last, or the one the Mac asked for (see "Requests from the Mac" below). An
// app that is not on top can still be seen from the Mac: the compositor draws its view, bar and all, into a
// surface that a process on the Mac can open (see "An app's whole picture without the screen" below).
//
// With HOMESCREEN_HEAVY set to a number of megabytes it ends an app that has grown past that (see "An app
// that has grown too heavy" below), which is for a device that stays up with nobody watching it.
//
// It opens an application when CoreSimulator asks, which is what `simctl launch` and `xcodebuild test` do, on
// the screen or off it, and it says which processes run, as SpringBoard does and Xcode's test daemon waits to
// hear (see "Opening an application" and "Telling whoever listens that a process runs" below; TODO T35).
//
// It has to run as a launch job of the device that owns that Mach service, with RunningBoard's daemon on,
// and with a bundle identifier, service domains, five entitlements and the models' display shapes built
// into the binary (device/empty_device.py app does all of that). FrontBoard's classes are not in the SDK; they are
// used by name. What it does not do yet is in TODO.md, T31 and T35: an app's life after its start, landscape. The
// keyboard it has where its job says so (HOMESCREEN_KEYBOARD, which simctl.lightKeyboard sets; see "The keyboard" below).
//
// One line of JSON per step goes to stdout.
#import <UIKit/UIKit.h>
#import <CoreImage/CoreImage.h>
#import <IOSurface/IOSurfaceRef.h>
#import <dlfcn.h>
#import <objc/runtime.h>
#import <mach/mach.h>
#import <netinet/in.h>
#import <notify.h>
#import <stdatomic.h>
#import <sys/resource.h>
#import <sys/socket.h>
#import <sys/sysctl.h>
#import <sys/un.h>
#import <xpc/xpc.h>
#import <mach-o/dyld.h>

// Skip the BackBoardServices system-shell check-in's wait for DataMigration:
// on this simulator stack DataMigration can spin forever (e.g. after an
// interrupted cold boot), and FBSystemShellInitialize would block before the
// host ever creates its display window. Same hook as port/simshel/simshel.c
// (verified on the 27.2 runtime: -[BKSSystemShellService waitForDataMigration]).
static BOOL (*g_originalWaitForDataMigration)(id, SEL);
static void (*g_originalSetWaitForDataMigration)(id, SEL, BOOL);
static BOOL ShellNoWaitGetter(id self, SEL cmd) {
    (void)self; (void)cmd;
    return NO;
}
static void ShellNoWaitSetter(id self, SEL cmd, BOOL value) {
    (void)value;
    if (g_originalSetWaitForDataMigration) g_originalSetWaitForDataMigration(self, cmd, NO);
}
static Method ShellFindMethod(Class cls, const char *name) {
    for (Class c = cls; c; c = class_getSuperclass(c)) {
        unsigned count = 0;
        Method *methods = class_copyMethodList(c, &count);
        if (!methods) continue;
        for (unsigned i = 0; i < count; i++) {
            if (strcmp(sel_getName(method_getName(methods[i])), name) == 0) {
                Method found = methods[i];
                free(methods);
                return found;
            }
        }
        free(methods);
    }
    return NULL;
}
static void ShellInstallNoWait(void) {
    static int installed;
    if (installed) return;
    Class cls = objc_getClass("BKSSystemShellService");
    if (!cls) return;
    Method getter = ShellFindMethod(cls, "waitForDataMigration");
    if (!getter) return;
    if (method_getImplementation(getter) != (IMP)ShellNoWaitGetter) {
        g_originalWaitForDataMigration = (void *)method_getImplementation(getter);
        method_setImplementation(getter, (IMP)ShellNoWaitGetter);
    }
    Method setter = ShellFindMethod(cls, "setWaitForDataMigration:");
    if (setter && method_getImplementation(setter) != (IMP)ShellNoWaitSetter) {
        g_originalSetWaitForDataMigration = (void *)method_getImplementation(setter);
        method_setImplementation(setter, (IMP)ShellNoWaitSetter);
    }
    installed = 1;
}
static void ShellImageAdded(const struct mach_header *header, intptr_t slide) {
    (void)header; (void)slide;
    ShellInstallNoWait();
}
__attribute__((constructor)) static void ShellNoWaitInit(void) {
    _dyld_register_func_for_add_image(ShellImageAdded);
    ShellInstallNoWait();
}


// Methods of FrontBoard, FrontBoardServices and UIKit that the SDK does not declare. Nothing here is
// implemented; the declarations only tell the compiler the argument types.
@interface NSObject (NotInTheSDK)
+ (instancetype)sharedInstance;
- (void)addObserver:(id)observer;
- (NSArray *)allProcesses;
- (BOOL)isCurrentProcess;
- (id)identity;
- (int)pid;
- (id)displayConfiguration;
- (instancetype)initWithDisplayConfiguration:(id)configuration;
+ (instancetype)definition;
+ (instancetype)specification;
+ (id)identityForIdentifier:(NSString *)identifier;
+ (id)identityForProcessIdentity:(id)identity;
+ (instancetype)parametersForSpecification:(id)specification;
- (id)specification;
- (void)setIdentity:(id)identity;
- (void)setClientIdentity:(id)identity;
- (void)setSpecification:(id)specification;
- (void)updateSettingsWithBlock:(void (^)(NSObject *settings))block;
- (void)updateClientSettingsWithBlock:(void (^)(NSObject *settings))block;
- (void)setDisplayConfiguration:(id)configuration;
- (void)setFrame:(CGRect)frame;
- (void)setLevel:(double)level;
- (void)setForeground:(BOOL)foreground;
- (void)setInterfaceOrientation:(NSInteger)orientation;
- (void)sb_applyDisplayEdgeInfoToSceneSettings:(id)settings;
- (void)setCanShowAlerts:(BOOL)can;
- (void)setStatusBarParts:(NSInteger)parts;
- (void)setCornerRadiusConfiguration:(id)configuration;
- (void)setTargetOfEventDeferringEnvironments:(NSArray *)environments;
+ (id)keyboardFocusEnvironment;
// Where a keyboard's keys go: backboardd's rules for key events, for key commands and for the keyboard-focus chain.
+ (id)keyboardFocusTarget;
+ (id)defaultFocusPredicate;
// And where the physical buttons go: the system environment and its chain.
+ (id)systemTarget;
+ (id)defaultSystemPredicate;
+ (id)systemEnvironment;
+ (id)tokenForIdentifierOfCAContext:(unsigned int)context;
+ (id)wildcard;
+ (id)tokenForString:(NSString *)string;
+ (id)ruleForDispatchingDiscreteEventsMatchingPredicate:(id)predicate toTarget:(id)target;
+ (id)ruleForDispatchingKeyCommandsMatchingPredicate:(id)predicate toTargets:(NSArray *)targets;
- (void)setSenderDescriptors:(NSSet *)descriptors;
- (void)setToken:(id)token;
- (instancetype)initWithPID:(int)pid token:(id)token;
- (id)dispatchDiscreteEventsForReason:(NSString *)reason withRules:(NSArray *)rules;
- (id)dispatchKeyCommandsForReason:(NSString *)reason withRule:(id)rule;
- (id)deferEventsMatchingPredicate:(id)predicate toTarget:(id)target withReason:(NSString *)reason;
- (id)identityToken;
- (NSString *)stringRepresentation;
- (void)invalidate;
- (instancetype)initWithCornerRadius:(double)radius;
- (id)createSceneWithDefinition:(id)definition initialParameters:(id)parameters;
- (BOOL)isActive;
- (void)activateWithTransitionContext:(id)context;
- (id)uiPresentationManager;
- (id)createPresenterWithIdentifier:(NSString *)identifier;
- (void)activate;
- (UIView *)presentationView;
- (id)layerManager;
- (NSSet *)layers;
- (id)clientSettings;
- (id)createSnapshot;
- (void)sendActions:(NSSet *)actions;
- (instancetype)initWithURL:(NSURL *)url;
- (void)capture;
- (CGImageRef)CGImage;
- (id)context;
- (uint32_t)contextId;
- (NSString *)_name;
+ (instancetype)defaultContext;
- (id)mainConfiguration;
- (void)setDisplayEdgeInfo:(id)info;
- (void)setExclusionArea:(id)shape;
- (void)setArtworkSubtype:(NSUInteger)subtype;
- (void)setUserInterfaceStyle:(NSUInteger)style;
- (NSInteger)currentStyle;
- (instancetype)initWithRect:(CGRect)rect;
- (CGRect)rect;
- (void)setAvoidanceFrame:(CGRect)frame;
+ (double)heightForStyle:(NSInteger)style orientation:(NSInteger)orientation;
- (void)setDeviceInfoValue:(id)value forKey:(NSString *)key;
- (instancetype)initWithMainDisplayContext:(id)main launchDisplayContext:(id)launch deviceContext:(id)device persistedSceneIdentifiers:(id)identifiers supportAppSceneRequests:(BOOL)requests;
- (void)setDefaultContext:(id)context;
- (void)start;
+ (id)sbh_displayEdgeInfoForScreenType:(NSUInteger)type;
- (NSObject *)safeAreaInsetsPortrait;
- (double)topInset;
- (double)leftInset;
- (double)bottomInset;
- (double)rightInset;
// The status bar: UIKit's UIStatusBar and its server, SystemStatus's data, and what a scene says of the bar.
- (double)heightForOrientation:(NSInteger)orientation isAzulBLinked:(BOOL)linked;
- (void)requestResolvedStyle:(NSInteger)style;
- (NSInteger)currentResolvedStyle;
- (id)statusBar;
- (id)currentData;
- (void)setDefaultStatusBarHeight:(double)height forOrientation:(NSInteger)orientation;
- (BOOL)statusBarHidden;
- (NSInteger)statusBarModernStyle;
- (NSInteger)statusBarStyle;
- (NSInteger)defaultStatusBarStyle;
- (double)statusBarAlpha;
- (NSDictionary *)statusBarPartStyles;
- (void)setServerUpdatesDisabled:(BOOL)disabled;
- (void)_updateWithData:(id)data force:(BOOL)force;
- (void)setTimeEntry:(id)entry;
- (void)setShortTimeEntry:(id)entry;
- (void)setDateEntry:(id)entry;
- (void)setCellularEntry:(id)entry;
- (void)setSecondaryCellularEntry:(id)entry;
- (void)setWifiEntry:(id)entry;
- (void)setMainBatteryEntry:(id)entry;
+ (id)entryWithStringValue:(NSString *)string;
- (NSString *)stringValue;
+ (id)entryForTimeWithDateValue:(NSDate *)date;
+ (id)entryForShortTimeWithDateValue:(NSDate *)date;
+ (id)entryForDateWithDateValue:(NSDate *)date;
+ (id)entryWithType:(NSInteger)type status:(NSInteger)status lowDataMode:(BOOL)lowData rawValue:(NSInteger)raw displayValue:(NSInteger)display displayRawValue:(BOOL)showsRaw;
+ (id)entryWithType:(NSInteger)type stringValue:(NSString *)string crossfadeStringValue:(NSString *)crossfade badgeStringValue:(NSString *)badge wifiCalling:(BOOL)wifiCalling
     callForwarding:(BOOL)forwarding showsSOSWhenDisabled:(BOOL)showsSOS sosAvailable:(BOOL)sos isBootstrapCellular:(BOOL)bootstrap status:(NSInteger)status lowDataMode:(BOOL)lowData
           rawValue:(NSInteger)raw displayValue:(NSInteger)display displayRawValue:(BOOL)showsRaw;
+ (id)entryWithCapacity:(NSInteger)capacity state:(NSInteger)state saverMode:(BOOL)saver prominentlyShowsDetailString:(BOOL)prominent detailString:(NSString *)detail;
- (id)mainBatteryEntry;
- (NSInteger)capacity;
- (NSInteger)state;
- (BOOL)saverModeActive;
- (BOOL)prominentlyShowsDetailString;
- (NSString *)detailString;
// Opening an application: FrontBoard's system service, its request and its process manager, and RunningBoard's name for an app.
- (void)setDelegate:(id)delegate;
- (NSString *)bundleIdentifier;
- (id)options;
- (NSDictionary *)dictionary;
- (id)clientProcess;
- (BOOL)isTrusted;
// Launch Services' record of an installed app.
- (instancetype)initWithBundleIdentifier:(NSString *)identifier allowPlaceholder:(BOOL)placeholder error:(NSError **)error;
+ (id)identityForEmbeddedApplicationIdentifier:(NSString *)identifier;
- (instancetype)initWithIdentity:(id)identity;
- (void)setEnvironment:(NSDictionary *)environment;
- (void)setArguments:(NSArray *)arguments;
- (void)setStandardOutputURL:(NSURL *)url;
- (void)setStandardErrorURL:(NSURL *)url;
- (void)setWaitForDebugger:(BOOL)wait;
- (void)setLaunchIntent:(NSInteger)intent;
- (void)launchProcessWithContext:(id)context;
- (NSArray *)applicationProcessesForBundleIdentifier:(NSString *)identifier;
+ (id)listenerWithConfigurator:(void (^)(id configuration))configurator;
- (void)setDomain:(NSString *)domain;
- (void)setService:(NSString *)service;
- (void)configureConnection:(void (^)(id configuration))configurator;
- (void)setServiceQuality:(id)quality;
- (void)setInterface:(id)interface;
- (void)setInterfaceTarget:(id)target;
- (void)setTargetQueue:(dispatch_queue_t)queue;
- (void)setInvalidationHandler:(void (^)(id connection))handler;
+ (id)interface;
+ (id)serviceQuality;
+ (id)currentContext;
- (id)remoteTarget;
- (instancetype)initWithHandleID:(NSString *)handleID;
- (id)componentForExtension:(Class)extension ofClass:(Class)componentClass;
- (id)createSceneWithDefinition:(id)definition;
- (void)configureParameters:(void (^)(id parameters))block;
- (void)setConfigurationIdentifier:(NSString *)identifier;
- (void)setConfigurationContext:(id)context;
- (void)setActivationContext:(id)context;
- (id)sceneProvidingProcess;
- (NSString *)serviceName;
- (NSString *)configurationIdentifier;
- (NSString *)embeddedApplicationIdentifier;
- (instancetype)initWithURL:(NSURL *)url;
- (void)remoteAlertHandleWithIDDidActivate:(NSString *)handleID;
- (void)remoteAlertHandleWithIDDidDeactivate:(NSString *)handleID;
- (void)remoteAlertHandleWithID:(NSString *)handleID didInvalidateWithError:(NSError *)error;
// Banners: UserNotificationsKit's dispatcher and the destinations' delegate, UserNotificationsUIKit's bulletin source and
// short look, and a notification request.
- (instancetype)initWithAlertingController:(id)controller;
- (void)registerDestination:(id)destination;
- (void)setDestination:(id)destination enabled:(BOOL)enabled;
- (instancetype)initWithDispatcher:(id)dispatcher;
- (void)destinationDidBecomeReadyToReceiveNotifications:(id)destination;
- (void)destination:(id)destination willPresentNotificationRequest:(id)request;
- (void)destination:(id)destination didPresentNotificationRequest:(id)request;
- (void)destination:(id)destination willDismissNotificationRequest:(id)request;
- (void)destination:(id)destination didDismissNotificationRequest:(id)request;
- (void)destination:(id)destination executeAction:(id)action forNotificationRequest:(id)request requestAuthentication:(BOOL)authenticate
     withParameters:(id)parameters completion:(id)completion;
- (instancetype)initWithNotificationRequest:(id)request;
- (void)setNotificationRequest:(id)request;
- (id)notificationIdentifier;
- (id)sectionIdentifier;
- (NSSet *)requestDestinations;
- (instancetype)initWithAuthority:(id)authority;
- (instancetype)initWithAuthority:(id)authority pender:(id)pender presenter:(id)presenter;
- (BOOL)postPresentable:(id)presentable withOptions:(NSUInteger)options userInfo:(NSDictionary *)userInfo error:(NSError **)error;
- (BOOL)revokePresentableWithRequestIdentifier:(NSString *)request requesterIdentifier:(NSString *)requester reason:(NSString *)reason
                                       options:(NSUInteger)options userInfo:(NSDictionary *)userInfo error:(NSError **)error;
- (instancetype)initWithNotificationViewController:(id)controller;
- (id)notificationViewController;
- (NSString *)requestIdentifier;
- (NSString *)requesterIdentifier;
- (NSInteger)shouldPresentPresentable:(id)presentable withPresentedPresentables:(NSArray *)presented responsiblePresentable:(id __autoreleasing *)responsible;
- (NSInteger)shouldOverlapPresentable:(id)presentable withPresentable:(id)other;
- (NSArray *)allInstalledApplications;
- (NSString *)displayName;
- (BOOL)openApplicationWithBundleID:(NSString *)identifier;
- (instancetype)initWithScreenType:(NSUInteger)type;
- (instancetype)initWithApplicationWithBundleIdentifier:(NSString *)bundle;
- (instancetype)initWithConfigurationOptions:(NSUInteger)options listLayoutProvider:(id)provider;
- (void)setIcon:(id)icon;
- (id)icon;
- (NSString *)applicationBundleID;
- (NSString *)displayNameForLocation:(NSString *)location;
- (void)setLocation:(NSString *)location;
- (void)setLegibilitySettings:(id)settings;
- (id)legibilitySettings;
+ (id)defaultLegibilitySettings;
+ (id)legibilitySettingsForLegibilitySettings:(id)settings;
+ (id)colorBoxesForImage:(UIImage *)image;
- (UIColor *)averageColor;
- (double)contrast;
+ (id)legibilityEnvironmentForAverageColor:(UIColor *)color contrast:(double)contrast;
- (CGSize)iconImageSize;
- (CGRect)iconImageFrame;
// An app's state as FrontBoard has it from RunningBoard, and RunningBoard's assertions (Life, below).
- (NSInteger)taskState;
- (instancetype)initWithExplanation:(NSString *)explanation target:(id)target attributes:(NSArray *)attributes;
+ (id)targetWithPid:(int)pid;
+ (id)attributeWithReason:(NSUInteger)reason flags:(NSUInteger)flags;
- (BOOL)acquireWithError:(NSError **)error;
@end

static void Say(NSString *step, id detail) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"step": step, @"detail": detail ?: @"", @"at": @(round(CFAbsoluteTimeGetCurrent() * 100) / 100)} options:0 error:nil];
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static NSString *Short(id object) {
    NSString *text = [[object description] stringByReplacingOccurrencesOfString:@"\n" withString:@" "] ?: @"nil";
    return text.length > 600 ? [[text substringToIndex:600] stringByAppendingString:@"…"] : text;
}

static double Megabytes(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
    return round(info.phys_footprint / 1e5) / 10;
}

static UIEdgeInsets Insets(NSObject *wrapper) {
    return wrapper ? UIEdgeInsetsMake([wrapper topInset], [wrapper leftInset], [wrapper bottomInset], [wrapper rightInset]) : UIEdgeInsetsZero;
}

// What this model of iPhone's screen is like: the safe areas at its edges, the radius of its corners, where
// it is cut out (the Dynamic Island), and which size of artwork fits it. SpringBoard gives them to every
// app, and UIKit in the home-screen process itself lays the status bar out by them. The first two are in a
// table by screen type in SpringBoardHome, and this asks the same table. The cut-out is in a table of
// SpringBoard's own framework, which no other process may load: the device tool asks it once, outside any
// device, and builds the answers into this program's Info.plist (empty_device.py, display_shapes).
static NSObject *edgeInfo, *displayShape;
static double cornerRadius;
static NSUInteger artworkSubtype;
static NSInteger deviceScreenType = -1;             // SpringBoardHome's screen type, which its grid of icons is laid out by

// `configuration` is FrontBoard's description of the main display. The screen type is asked with it rather than
// with SBHScreenTypeForCurrentDevice, which outside SpringBoard asks UIKit's main screen: this runs while UIKit
// is making that screen, and it raises there.
static void AskScreenFacts(NSObject *configuration) {
    double before = Megabytes();
    dlopen("/System/Library/PrivateFrameworks/SpringBoardHome.framework/SpringBoardHome", RTLD_NOW);
    NSUInteger (*screenType)(id, id) = dlsym(RTLD_DEFAULT, "SBHScreenTypeForDeviceAndDisplayContexts");
    double (*radius)(NSUInteger) = dlsym(RTLD_DEFAULT, "SBHDisplayCornerRadiusForScreenType");
    NSUInteger (*subtype)(void) = dlsym(RTLD_DEFAULT, "SBFEffectiveArtworkSubtype");     // SpringBoardFoundation, which SpringBoardHome brings
    double (*deviceRadius)(void) = dlsym(RTLD_DEFAULT, "SBFEffectiveDisplayCornerRadius");
    void **radiusKey = dlsym(RTLD_DEFAULT, "UISDeviceContextDeviceCornerRadiusKey");       // an NSString constant of UIKitServices
    Class info = NSClassFromString(@"UISApplicationSupportDisplayEdgeInfo");
    if (!screenType || !subtype || !deviceRadius || !radiusKey || ![info respondsToSelector:@selector(sbh_displayEdgeInfoForScreenType:)]) {
        Say(@"screen facts", @"SpringBoardHome did not give them");
        return;
    }
    artworkSubtype = subtype();
    NSObject *display = [NSClassFromString(@"UISMutableDisplayContext") defaultContext];
    [display setDisplayConfiguration:configuration];
    [display setArtworkSubtype:artworkSubtype];
    NSObject *device = [NSClassFromString(@"UISMutableDeviceContext") defaultContext];
    [device setDeviceInfoValue:@(deviceRadius()) forKey:(__bridge NSString *)*radiusKey];
    NSUInteger type = screenType(device, display);
    deviceScreenType = type;
    edgeInfo = [info sbh_displayEdgeInfoForScreenType:type];
    cornerRadius = radius ? radius(type) : 0;
    NSString *shape = NSBundle.mainBundle.infoDictionary[@"SimulacrumDisplayShapes"][@(type).stringValue];
    if (shape) displayShape = [[NSClassFromString(@"UISDisplaySingleRectShape") alloc] initWithRect:CGRectFromString(shape)];
    Say(@"screen facts", @{@"screenType": @(type), @"cornerRadius": @(cornerRadius), @"edges": Short(edgeInfo),
                           @"safeAreaPortrait": NSStringFromUIEdgeInsets(Insets([edgeInfo safeAreaInsetsPortrait])),
                           @"cutOut": shape ?: @"none known", @"artworkSubtype": @(artworkSubtype), @"device": Short(device),
                           @"megabytesForAsking": @(round((Megabytes() - before) * 10) / 10)});
}

// The device's appearance, light or dark (TODO T58). In a whole Simulator SpringBoard takes it from UIKit's own
// arbiter (-[SBDefaultUserInterfaceStyleProvider init] asks +[UIUserInterfaceStyleArbiter sharedInstance]). The arbiter
// reads the setting that `simctl ui DEVICE appearance` changes through CoreSimulatorBridge, and the Settings app too:
// UIKitServices' UISUserInterfaceStyleMode, the key UserInterfaceStyleMode of com.apple.uikitservices.userInterfaceStyleMode,
// 1 light, 2 dark, 100 and 102 automatic. It decides the automatic modes by the time of day, and it tells every process
// of the device what it decided: the state of the notification com.apple.UIKit.SystemUIServiceUserInterfaceStyleNotification,
// which UISCurrentUserInterfaceStyleValue reads. It can be made only once UIKit's application object exists
// (followDeviceStyle); before that the setting itself is read, and an automatic mode is taken for light until the
// arbiter has decided. A mode made without a delegate observes nothing and only reads.
static NSObject *styleArbiter;

@protocol StyleMode <NSObject>                       // UISUserInterfaceStyleMode, whose init the SDK's other classes of that name would take
- (instancetype)initWithDelegate:(id)delegate;
- (NSInteger)modeValue;
@end

static NSUInteger DeviceStyle(void) {
    NSInteger decided = [styleArbiter respondsToSelector:@selector(currentStyle)] ? [styleArbiter currentStyle] : 0;
    if (decided == UIUserInterfaceStyleLight || decided == UIUserInterfaceStyleDark) return decided;
    id<StyleMode> mode = [(id<StyleMode>)[NSClassFromString(@"UISUserInterfaceStyleMode") alloc] initWithDelegate:nil];
    return [mode respondsToSelector:@selector(modeValue)] && [mode modeValue] == 2 ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
}

// What a process starts on: the display with those facts, and the device. SpringBoard makes one such
// context (sb_embeddedDisplayDefaultContext) and uses it twice, and so does this. It is made when it is
// first asked for, which is while FrontBoard starts and UIKit makes its main screen: later UIKit has already
// taken the screen for a plain rectangle. The context copies the two parts, and UIKitServices' service copies
// the context, so the apps started after a change of the appearance are told it by a context made anew from
// the parts (applyDeviceStyle:).
static NSObject *launchDisplay, *launchDevice;

static NSObject *MakeLaunchContext(void) {
    return [[NSClassFromString(@"UISApplicationInitializationContext") alloc] initWithMainDisplayContext:launchDisplay launchDisplayContext:launchDisplay
                                                                                          deviceContext:launchDevice persistedSceneIdentifiers:nil supportAppSceneRequests:NO];
}

static NSObject *LaunchContext(void) {
    static NSObject *context;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSObject *configuration = [[NSClassFromString(@"FBDisplayManager") sharedInstance] mainConfiguration];
        AskScreenFacts(configuration);
        NSObject *display = [NSClassFromString(@"UISMutableDisplayContext") defaultContext];
        [display setDisplayConfiguration:configuration];
        if (edgeInfo) [display setDisplayEdgeInfo:edgeInfo];
        if (displayShape) [display setExclusionArea:displayShape];
        if (artworkSubtype) [display setArtworkSubtype:artworkSubtype];
        [display setUserInterfaceStyle:DeviceStyle()];
        NSObject *device = [NSClassFromString(@"UISMutableDeviceContext") defaultContext];
        void **radiusKey = dlsym(RTLD_DEFAULT, "UISDeviceContextDeviceCornerRadiusKey");       // an NSString constant of UIKitServices
        if (radiusKey && cornerRadius > 0) [device setDeviceInfoValue:@(cornerRadius) forKey:(__bridge NSString *)*radiusKey];
        launchDisplay = display;
        launchDevice = device;
        context = MakeLaunchContext();
        Say(@"launch context", @{@"display": Short(configuration), @"context": Short(context)});
    });
    return context;
}

// First use: UIKit in this process asks what its own screen is like, through the class the Info.plist names
// under UIApplicationInitializationContextFactoryClass. Without it the home-screen process takes its screen
// for a plain rectangle and draws the status bar of an iPhone with a home button.
@interface HomeScreenContext : NSObject
@end

@implementation HomeScreenContext
+ (id)_newApplicationInitializationContext {
    return (id)LaunchContext();                      // by its name the compiler takes this for a method that makes a HomeScreenContext
}
@end

// Second use: an app asks the home-screen process what it is starting on, before UIKit makes its screen
// (UISApplicationSupportClient, service com.apple.uis.applicationSupportService). UIKitServices has the
// server; it answers with the context it was given. With the Mach service there and nobody listening for
// this one, an app asks again and again without pause, and grows by a gigabyte a minute.
static void StartApplicationSupport(void) {
    NSObject *service = [NSClassFromString(@"UISApplicationSupportService") sharedInstance];
    [service setDefaultContext:LaunchContext()];
    [service start];
    Say(@"application support", @{@"service": Short(service)});
}

// The status bar. An app does not draw one: in an app UIKit's status bar class is a placeholder, and the
// app's scene only says what it wants of the bar (hidden or not, light or dark). The home-screen process
// draws it over the app. This makes UIKit's UIStatusBar the way SpringBoard makes the bar over an app's
// scene (-[SBMainDisplaySceneLayoutStatusBarView createStatusBarWithFrame:interfaceOrientation:reason:] and
// its pool of bars); in a home-screen process the class behind UIStatusBar is SystemStatusUI's
// STUIStatusBar_Wrapper, as SpringBoard's bars are. Each app has a bar of its own, in the view that holds
// its scene, as SpringBoard's layout view for an app has both; the home screen has one for the time no app
// is there.
// UIKit also makes a bar of its own for a home-screen process, in a window above all others
// (UIApplication's statusBar, a UIStatusBarWindow). That window is not on this process's screen, which
// shows the home screen's window only: with that bar alone a screenshot had none. SpringBoard has both bars too,
// and the window's is transparent while an app is in front.
static UIView *statusBar;              // the home screen's own
static UIView *homeBar;                // the same at the back of the page, under every app, for a picture of the home screen

// The home screen's bar is shown over the page while no app is in front, and the one at the back of the page while one
// is: one of them at a time, since two at one place draw the bar's text and symbols twice over, their edges darker.
static void HomeScreenInFront(BOOL inFront) {
    statusBar.hidden = !inFront;
    homeBar.hidden = inFront;
}
static NSHashTable *statusBars;        // every bar there is: that one, and the one over each app

static UIView *MakeStatusBar(CGRect bounds) {
    Class cls = NSClassFromString(@"UIStatusBar");
    if (![cls respondsToSelector:@selector(heightForStyle:orientation:)]) {
        Say(@"status bar", @"UIKit has no UIStatusBar that says its height");
        return nil;
    }
    double height = [cls heightForStyle:UIStatusBarStyleDefault orientation:UIInterfaceOrientationPortrait];
    UIView *bar = [[cls alloc] initWithFrame:CGRectMake(0, 0, bounds.size.width, height)];
    bar.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleBottomMargin;
    // Its data comes from GiveStatusBarData below and not from UIKit's status bar server, which this switches off
    // for this bar before it has a window: a bar that has one asks the server at once, and nothing was posted there.
    if ([bar respondsToSelector:@selector(setServerUpdatesDisabled:)]) [bar setServerUpdatesDisabled:YES];
    // What the bar's contents keep clear of: the cut-out's width, over the bar's height. SpringBoard's bar over an
    // app has the same from its Dynamic Island, which at rest is as wide as the cut-out.
    if (displayShape && [bar respondsToSelector:@selector(setAvoidanceFrame:)])
        [bar setAvoidanceFrame:CGRectMake([displayShape rect].origin.x, 0, [displayShape rect].size.width, height)];
    if (!statusBars) statusBars = [NSHashTable weakObjectsHashTable];
    [statusBars addObject:bar];                      // for the clock; what it shows is given once it is in the window
    Say(@"status bar", @{@"class": NSStringFromClass(bar.class), @"frame": NSStringFromCGRect(bar.frame), @"megabytes": @(Megabytes())});
    return bar;
}

// The device's clock as `attrapp clock DEVICE` set it for every app (experiments/clock_device.py, TODO T51): the Mac's
// clock moved by an offset and run at a rate from an anchor, and a time zone, in Library/attrapp/clock.json beside the
// device's folder of libraries, read again when the tool posts dev.attrapp.clock. A phone's status bar shows the
// phone's clock, which is what an app with the clock's library reads; a clock set for one app (--app) is that app's
// alone, and the bar keeps the device's. With no clock set it is the Mac's.
static double ClockOffset, ClockAnchor, ClockRate = 1;
static NSTimeZone *ClockZone;
static NSString *InsertFolder(void);

static void ReadClock(void) {
    NSData *data = [NSData dataWithContentsOfFile:[[InsertFolder() stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"clock.json"]];
    NSDictionary *state = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    NSDictionary *device = [state isKindOfClass:NSDictionary.class] && [state[@"device"] isKindOfClass:NSDictionary.class] ? state[@"device"] : nil;
    ClockOffset = [device[@"offset"] isKindOfClass:NSNumber.class] ? [device[@"offset"] doubleValue] : 0;
    ClockAnchor = [device[@"anchor"] isKindOfClass:NSNumber.class] ? [device[@"anchor"] doubleValue] : 0;
    ClockRate = [device[@"rate"] isKindOfClass:NSNumber.class] ? [device[@"rate"] doubleValue] : 1;
    ClockZone = [device[@"zone"] isKindOfClass:NSString.class] ? [NSTimeZone timeZoneWithName:device[@"zone"]] : nil;
}

static NSDate *DeviceNow(void) {
    NSTimeInterval real = NSDate.date.timeIntervalSince1970;
    return [NSDate dateWithTimeIntervalSince1970:real + ClockOffset + (ClockRate - 1) * (real - ClockAnchor)];
}

// The moment that SystemStatus writes as the device's clock reads in the device's time zone. SystemStatus writes the
// time and the date in the time zone it began with, whatever this process's is set to since: a default time zone, TZ
// with the system's time zone read again and NSSystemTimeZoneDidChangeNotification all left what it wrote as it was,
// asked in a process of the runtime's, and in the device the bar said 07:59, Stockholm's time, for New York's 01:59
// (clock-4). So where the device has a zone of its own, the bar is given the moment whose time in this process's own
// zone is the device's time in the device's.
static NSDate *AsWritten(NSDate *now) {
    if (!ClockZone) return now;
    NSTimeZone *own = NSTimeZone.systemTimeZone;
    NSTimeInterval there = [ClockZone secondsFromGMTForDate:now];
    NSDate *guess = [now dateByAddingTimeInterval:there - [own secondsFromGMTForDate:now]];
    return [now dateByAddingTimeInterval:there - [own secondsFromGMTForDate:guess]];
}

// What the bar shows. In a whole Simulator SpringBoard gathers it, and its bar over an app held exactly
// these entries when it was asked with the debugger (techniques.md, "The status bar"): the time and the
// date, a phone line that is switched off and a second one that is not there, Wi-Fi with three bars, and a
// full battery that is not charging. SpringBoard makes them up as well: a Simulator has no radio and no
// battery. They are SystemStatus's own data objects, handed to the bar by the method its own two ways in
// end in. The time is the device's clock in its time zone (AsWritten). The battery's saver mode is Low Power
// Mode as Foundation reads it in this process, from the notify state that `attrapp state DEVICE lowpower on` sets,
// and the bar draws it yellow, as a phone's.
//
// Not through UIKit's status bar server, which is how SpringBoard does it. The server takes an older form of
// the data, a C struct. SystemStatus turns its objects into that form (-[STMutableStatusBarData legacyData]),
// but what the bar made of the result was a different phone line as soon as Wi-Fi was in the same data
// ("disconnected, GPRS, Wi-Fi calling" for "disabled, no data network"), and after two rounds of
// `simctl status_bar override` and `clear` its right half was laid out wrongly and stayed so.
//
// What `simctl status_bar override` sets is laid over these by SystemStatusUI itself, when systemstatusd,
// nanoregistryd and CoreSimulator's bridge run in the device.
static void GiveStatusBarData(UIView *bar, BOOL say) {
    NSObject *data = [NSClassFromString(@"STMutableStatusBarData") new];
    Class dated = NSClassFromString(@"STStatusBarDataDateTimeEntry"), string = NSClassFromString(@"STStatusBarDataStringEntry");
    Class cellular = NSClassFromString(@"STStatusBarDataCellularEntry");
    if (!data || ![dated respondsToSelector:@selector(entryForTimeWithDateValue:)] || ![bar respondsToSelector:@selector(_updateWithData:force:)]) {
        if (say) Say(@"status bar data", @"SystemStatus and the bar do not take data the way this knows");
        return;
    }
    // SystemStatus writes the time and the date itself; the bar is given the text, as SpringBoard's is.
    NSDate *now = AsWritten(DeviceNow());
    [data setTimeEntry:[string entryWithStringValue:[[dated entryForTimeWithDateValue:now] stringValue]]];
    [data setShortTimeEntry:[string entryWithStringValue:[[dated entryForShortTimeWithDateValue:now] stringValue]]];
    [data setDateEntry:[string entryWithStringValue:[[dated entryForDateWithDateValue:now] stringValue]]];
    // Type 0 is no data network. Status 1 is "disabled", which the bar draws as four dim dots; status 0 "unavailable".
    [data setCellularEntry:[cellular entryWithType:0 stringValue:@"Network Provider" crossfadeStringValue:nil badgeStringValue:nil wifiCalling:NO callForwarding:NO showsSOSWhenDisabled:NO
                                      sosAvailable:NO isBootstrapCellular:NO status:1 lowDataMode:NO rawValue:0 displayValue:0 displayRawValue:NO]];
    [data setSecondaryCellularEntry:[cellular entryWithType:0 stringValue:nil crossfadeStringValue:nil badgeStringValue:nil wifiCalling:NO callForwarding:NO showsSOSWhenDisabled:NO
                                               sosAvailable:NO isBootstrapCellular:NO status:0 lowDataMode:NO rawValue:0 displayValue:0 displayRawValue:NO]];
    // Type 0 is ordinary Wi-Fi, status 5 connected. For the battery, state 0 is running on it.
    [data setWifiEntry:[NSClassFromString(@"STStatusBarDataWifiEntry") entryWithType:0 status:5 lowDataMode:NO rawValue:0 displayValue:3 displayRawValue:NO]];
    BOOL saver = NSProcessInfo.processInfo.lowPowerModeEnabled;
    [data setMainBatteryEntry:[NSClassFromString(@"STStatusBarDataBatteryEntry") entryWithCapacity:100 state:0 saverMode:saver prominentlyShowsDetailString:NO detailString:@"100%"]];
    [bar _updateWithData:data force:NO];
    if (say) Say(@"status bar data", @{@"given": Short(data)});
}

// Low Power Mode over a battery that `simctl status_bar` set. The bridge's battery has no saver mode, and SystemStatus
// applies it to a bar's data as an update after the bar's own (-[STMutableStatusBarData _applyUpdate:keys:], which
// every update of the data ends in; state-run-7), so in Low Power Mode the bar stayed red at 12 % (state-run-2),
// where a phone's is yellow at any level. In this process a battery's saver mode is Low Power Mode's: whatever data is
// updated with, its battery is given it, and every bar is given its data again when Low Power Mode changes (KeepTime).
static void (*originalApplied)(id, SEL, id, id);

static void Applied(id data, SEL selector, id update, id keys) {
    originalApplied(data, selector, update, keys);
    id battery = [data mainBatteryEntry];
    BOOL saver = NSProcessInfo.processInfo.lowPowerModeEnabled;
    if (battery && [battery saverModeActive] != saver)
        [data setMainBatteryEntry:[[battery class] entryWithCapacity:[battery capacity] state:[battery state] saverMode:saver
                                         prominentlyShowsDetailString:[battery prominentlyShowsDetailString] detailString:[battery detailString]]];
}

static void KeepSaverMode(void) {
    Class data = NSClassFromString(@"STMutableStatusBarData");
    Method method = class_getInstanceMethod(data, NSSelectorFromString(@"_applyUpdate:keys:"));
    if (!method || strcmp(method_getTypeEncoding(method), "v32@0:8@16@24") || ![data instancesRespondToSelector:@selector(mainBatteryEntry)]
        || ![NSClassFromString(@"STStatusBarDataBatteryEntry") instancesRespondToSelector:@selector(saverModeActive)]) {
        Say(@"status bar data", @"SystemStatus updates a bar's data in a way this does not know: Low Power Mode over a set battery is not shown");
        return;
    }
    originalApplied = (void (*)(id, SEL, id, id))method_setImplementation(method, (IMP)Applied);
}

// The clock: given again to every bar when the device's clock turns a minute, 50 ms after it, which a clock run
// faster turns sooner and a stopped one never. A strict timer, because an ordinary one may be several seconds late,
// and a status bar that turns the minute after the Mac's menu bar is seen.
static dispatch_source_t MinuteTimer;

static void TurnMinutes(void) {
    if (ClockRate <= 0) {
        dispatch_source_set_timer(MinuteTimer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
        return;
    }
    NSTimeInterval shown = DeviceNow().timeIntervalSince1970;
    NSTimeInterval wait = (floor(shown / 60) * 60 + 60 - shown) / ClockRate + 0.05;
    dispatch_source_set_timer(MinuteTimer, dispatch_walltime(NULL, (int64_t)(wait * NSEC_PER_SEC)), DISPATCH_TIME_FOREVER, 0);
}

static void KeepTime(void) {
    KeepSaverMode();
    ReadClock();
    GiveStatusBarData(statusBar, YES);
    MinuteTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, DISPATCH_TIMER_STRICT, dispatch_get_main_queue());
    dispatch_source_set_event_handler(MinuteTimer, ^{
        for (UIView *bar in statusBars.allObjects) GiveStatusBarData(bar, NO);
        TurnMinutes();
    });
    TurnMinutes();
    dispatch_resume(MinuteTimer);
    // And when `attrapp clock` changes the device's clock, which it posts after it has written it.
    int token;
    notify_register_dispatch("dev.attrapp.clock", &token, dispatch_get_main_queue(), ^(int posted) {
        ReadClock();
        for (UIView *bar in statusBars.allObjects) GiveStatusBarData(bar, NO);
        TurnMinutes();
        Class dated = NSClassFromString(@"STStatusBarDataDateTimeEntry");
        NSDate *now = AsWritten(DeviceNow());
        Say(@"status bar clock", @{@"time": [[dated entryForTimeWithDateValue:now] stringValue] ?: @"",
                                   @"date": [[dated entryForDateWithDateValue:now] stringValue] ?: @"",
                                   @"zone": (ClockZone ?: NSTimeZone.systemTimeZone).name, @"rate": @(ClockRate)});
    });
    // And when Low Power Mode goes on or off, which Foundation posts on a queue of its own.
    [NSNotificationCenter.defaultCenter addObserverForName:NSProcessInfoPowerStateDidChangeNotification object:nil queue:NSOperationQueue.mainQueue
                                                usingBlock:^(NSNotification *note) { for (UIView *bar in statusBars.allObjects) GiveStatusBarData(bar, NO); }];
}

// An app's whole picture without the screen. The compositor draws one layer of this process, with
// everything under it, into a surface this process hands it: the view that holds an app's scene and its
// status bar. It is the call UIKit's own drawViewHierarchyInRect: ends in on this iOS (CARenderServerSnapshot
// in its layer mode, with a destination), and the view does not have to be on top. The surface is made so
// that a process on the Mac can open it by its number (IOSurfaceLookup): a device's processes are the Mac's,
// and their surfaces are too. An app has one surface from its first picture until it goes: the helpers on the
// Mac hold on to a surface they have drawn into long after this process has let it go (two pictures into two
// new surfaces left 23 MB there, and 13 of them were still there two minutes later).
static IOSurfaceRef MakeSurface(size_t width, size_t height) {
    return IOSurfaceCreate((__bridge CFDictionaryRef)@{(id)kIOSurfaceWidth: @(width), (id)kIOSurfaceHeight: @(height), (id)kIOSurfaceBytesPerElement: @4,
                                                       (id)kIOSurfacePixelFormat: @0x42475241,      // 'BGRA'
                                                       @"IOSurfaceIsGlobal": @YES});
}

static BOOL DrawLayerInto(IOSurfaceRef surface, uint32_t context, uint64_t layer, double scale, NSString *display) {
    static bool (*snapshot)(mach_port_t, CFDictionaryRef);
    static NSString *mode, *layerMode, *displayName, *contextId, *layerId, *destination, *transform;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *(^named)(const char *) = ^NSString *(const char *name) {       // QuartzCore's names for the options, which no header has
            void **found = dlsym(RTLD_DEFAULT, name);
            return found ? (__bridge NSString *)*found : nil;
        };
        snapshot = dlsym(RTLD_DEFAULT, "CARenderServerSnapshot");
        mode = named("kCASnapshotMode"), layerMode = named("kCASnapshotModeLayer"), displayName = named("kCASnapshotDisplayName");
        contextId = named("kCASnapshotContextId"), layerId = named("kCASnapshotLayerId");
        destination = named("kCASnapshotDestination"), transform = named("kCASnapshotTransform");
    });
    if (!snapshot || !mode || !layerMode || !displayName || !contextId || !layerId || !destination || !transform || !surface) return NO;
    NSMutableDictionary *options = [@{mode: layerMode, contextId: @(context), layerId: @(layer), destination: (__bridge id)surface,
                                      transform: [NSValue valueWithCATransform3D:CATransform3DMakeScale(scale, scale, 1)]} mutableCopy];
    if (display) options[displayName] = display;
    return snapshot(0, (__bridge CFDictionaryRef)options);
}

// A surface's picture as a PNG at a path. A Simulator's screenshot is a PNG with an alpha channel in which every pixel
// is opaque (host-facts.md, "Captures"), and so is this: the surface's colours as they are, in the order a PNG has
// them, red first where the surface has blue first, and an alpha of 255. Nothing of it outlives the call: 12.6 MB of
// pixels and the PNG made of them.
// The home screen with no app on it, as a PNG at a path: the page in its one colour, or its background filled to the
// picture as the page's layer fills the screen with it, and over it the bar the compositor drew into its own surface,
// blue first and with its alpha multiplied in, at the bar's place. Every pixel opaque, as a Simulator's screenshot has
// them (WritePicture, below).
static BOOL WriteHomePicture(IOSurfaceRef bar, size_t barTop, size_t width, size_t height, UIColor *colour, CGImageRef wallpaper, NSString *path) {
    CGFloat red = 1, green = 1, blue = 1, alpha = 1;
    [colour getRed:&red green:&green blue:&blue alpha:&alpha];
    uint8_t page[3] = {(uint8_t)lround(red * 255), (uint8_t)lround(green * 255), (uint8_t)lround(blue * 255)};
    BOOL written = NO;
    @autoreleasepool {
        NSMutableData *pixels = [NSMutableData dataWithLength:width * height * 4];
        uint8_t *to = pixels.mutableBytes;
        for (size_t index = 0; index < width * height; index++, to += 4) to[0] = page[0], to[1] = page[1], to[2] = page[2], to[3] = 255;
        // A context CoreGraphics could not make (a page with no size, or a picture with none) leaves the page's colour.
        if (wallpaper && CGImageGetWidth(wallpaper) && CGImageGetHeight(wallpaper)) {
            CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGContextRef context = space ? CGBitmapContextCreate(pixels.mutableBytes, width, height, 8, width * 4, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast) : NULL;
            if (context) {
                CGContextSetInterpolationQuality(context, kCGInterpolationHigh);
                double fill = MAX((double)width / CGImageGetWidth(wallpaper), (double)height / CGImageGetHeight(wallpaper));
                double across = CGImageGetWidth(wallpaper) * fill, down = CGImageGetHeight(wallpaper) * fill;
                CGContextDrawImage(context, CGRectMake((width - across) / 2, (height - down) / 2, across, down), wallpaper);
                CGContextRelease(context);
            }
            CGColorSpaceRelease(space);
        }
        if (bar && IOSurfaceLock(bar, kIOSurfaceLockReadOnly, NULL) == KERN_SUCCESS) {
            size_t across = MIN(IOSurfaceGetWidth(bar), width), down = IOSurfaceGetHeight(bar), stride = IOSurfaceGetBytesPerRow(bar);
            const uint8_t *from = IOSurfaceGetBaseAddress(bar);
            for (size_t y = 0; y < down && barTop + y < height; y++) {
                const uint8_t *line = from + y * stride;
                uint8_t *row = (uint8_t *)pixels.mutableBytes + (barTop + y) * width * 4;
                for (size_t x = 0; x < across; x++, line += 4, row += 4) {
                    unsigned keep = 255 - line[3];
                    row[0] = (uint8_t)MIN(255u, line[2] + (row[0] * keep + 127) / 255);
                    row[1] = (uint8_t)MIN(255u, line[1] + (row[1] * keep + 127) / 255);
                    row[2] = (uint8_t)MIN(255u, line[0] + (row[2] * keep + 127) / 255);
                }
            }
            IOSurfaceUnlock(bar, kIOSurfaceLockReadOnly, NULL);
        }
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels);
        CGImageRef image = provider ? CGImageCreate(width, height, 8, 32, width * 4, space, kCGBitmapByteOrderDefault | kCGImageAlphaLast, provider, NULL, false,
                                                    kCGRenderingIntentDefault) : NULL;
        written = image && [UIImagePNGRepresentation([UIImage imageWithCGImage:image]) writeToFile:path atomically:YES];
        CGImageRelease(image);
        CGDataProviderRelease(provider);
        CGColorSpaceRelease(space);
    }
    return written;
}

static BOOL WritePicture(IOSurfaceRef surface, NSString *path) {
    size_t width = IOSurfaceGetWidth(surface), height = IOSurfaceGetHeight(surface);
    BOOL written = NO;
    @autoreleasepool {
        NSMutableData *pixels = [NSMutableData dataWithLength:width * height * 4];
        IOSurfaceLock(surface, kIOSurfaceLockReadOnly, NULL);
        const uint8_t *from = IOSurfaceGetBaseAddress(surface);
        size_t stride = IOSurfaceGetBytesPerRow(surface);
        uint8_t *to = pixels.mutableBytes;
        for (size_t y = 0; y < height; y++) {
            const uint8_t *line = from + y * stride;
            for (size_t x = 0; x < width; x++, line += 4, to += 4) {
                to[0] = line[2];
                to[1] = line[1];
                to[2] = line[0];
                to[3] = 255;
            }
        }
        IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, NULL);
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels);
        CGImageRef image = provider ? CGImageCreate(width, height, 8, 32, width * 4, space, kCGBitmapByteOrderDefault | kCGImageAlphaLast, provider, NULL, false,
                                                    kCGRenderingIntentDefault) : NULL;
        written = image && [UIImagePNGRepresentation([UIImage imageWithCGImage:image]) writeToFile:path atomically:YES];
        CGImageRelease(image);
        CGDataProviderRelease(provider);
        CGColorSpaceRelease(space);
    }
    return written;
}

// An app's pictures one after another, so that somebody on the Mac can watch it while another app has the
// screen: its view is drawn into the same surface again and again, on a queue of its own. The counts are the
// queue's: they are read on it, once the timer is cancelled (stopStream:).
@interface Stream : NSObject {
  @public
    IOSurfaceRef surface;
    dispatch_queue_t queue;
    dispatch_source_t timer;
    double rate, milliseconds, worst;
    NSUInteger frames, failed;
    CFAbsoluteTime began;
}
@end

@implementation Stream
- (void)dealloc {
    if (surface) CFRelease(surface);
}
@end

// Requests from the Mac. A process in a device shares the Mac's file system, so the home-screen process
// listens on a socket there, at the path in HOMESCREEN_CONTROL: whoever is on the Mac asks without starting
// anything in the device. One line of JSON comes in and one goes back; `handle` is called on the main queue
// and answers through the block it is given. A device has one screen, and this is how the Mac says which of
// several apps it is to show (HomeScreen, answer:).
static void Serve(int connection, void (^handle)(NSDictionary *request, void (^reply)(NSDictionary *answer))) {
    struct timeval limit = {.tv_sec = 5};
    int on = 1;
    setsockopt(connection, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
    setsockopt(connection, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on));       // an asker that left must not end this process
    NSMutableData *line = [NSMutableData data];
    char buffer[4096];
    ssize_t count;
    while ((!line.length || !memchr(line.bytes, '\n', line.length)) && line.length < 65536 && (count = read(connection, buffer, sizeof(buffer))) > 0)
        [line appendBytes:buffer length:(NSUInteger)count];
    NSDictionary *request = line.length ? [NSJSONSerialization JSONObjectWithData:line options:0 error:nil] : nil;
    void (^reply)(NSDictionary *) = ^(NSDictionary *answer) {
        NSMutableData *data = [[NSJSONSerialization dataWithJSONObject:answer options:0 error:nil] mutableCopy];
        [data appendBytes:"\n" length:1];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            (void)write(connection, data.bytes, data.length);
            close(connection);
        });
    };
    if (![request isKindOfClass:NSDictionary.class]) return reply(@{@"error": @"one line of JSON with \"ask\" in it, please"});
    dispatch_async(dispatch_get_main_queue(), ^{ handle(request, reply); });
}

static void Listen(const char *path, void (^handle)(NSDictionary *request, void (^reply)(NSDictionary *answer))) {
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    if (strlen(path) >= sizeof(address.sun_path)) {
        Say(@"requests", @{@"refused": @"the path is too long for a socket", @"path": @(path)});
        return;
    }
    strlcpy(address.sun_path, path, sizeof(address.sun_path));
    unlink(path);                                    // the socket of an earlier boot
    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listener < 0 || bind(listener, (struct sockaddr *)&address, sizeof(address)) != 0 || listen(listener, 8) != 0) {
        Say(@"requests", @{@"refused": @(strerror(errno)), @"path": @(path)});
        return;
    }
    static dispatch_source_t source;
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)listener, 0, queue);
    dispatch_source_set_event_handler(source, ^{
        int connection = accept(listener, NULL, NULL);
        if (connection >= 0) dispatch_async(queue, ^{ Serve(connection, handle); });
    });
    dispatch_resume(source);
    Say(@"requests", @{@"takenAt": @(path)});
}

// What the screen shows while no app is on it: the system's background colour under the status bar, and
// nothing else. It said "attrapp / No app is on the screen" until 5 December 2026, when an agent read that
// and went looking for attrapp; since then a light device is to pass for a whole one. A home screen that
// looks like SpringBoard's is not drawn (AGENTS.md, "Real over lookalike").
// The bundle identifier the process goes by inside itself. Its Info.plist names SpringBoard's (HOME_BUNDLE in
// empty_device.py), so that RunningBoard and XCTest, which read it from outside, find the system's alerts where a UI
// test's XCUIApplication(bundleIdentifier: "com.apple.springboard") looks for them. Inside, the frameworks that see
// SpringBoard's identifier load SpringBoard's own pieces, which this process has none of: SpringBoardUI stopped it
// (sysprobe-alerts-2), and with that allowed, SpringBoard's accessibility could not list the active applications for
// XCTest (sysprobe-alerts-3). So inside, the main bundle answers with the lab's identifier, as before (TODO T41).
static NSString *(*originalBundleIdentifier)(id, SEL);

static NSString *BundleIdentifier(NSBundle *bundle, SEL selector) {
    NSString *identifier = originalBundleIdentifier(bundle, selector);
    return [identifier isEqualToString:@"com.apple.springboard"] && bundle == NSBundle.mainBundle ? @"dev.scratch.simulacrum.homescreen" : identifier;
}

__attribute__((constructor)) static void GoByTheLabsNameInside(void) {
    Method method = class_getInstanceMethod(NSBundle.class, @selector(bundleIdentifier));
    originalBundleIdentifier = (NSString *(*)(id, SEL))method_setImplementation(method, (IMP)BundleIdentifier);
}

// A screenshot of an iPhone with a Dynamic Island (TODO T61). Before SimRenderServer on the Mac takes one, it has the
// device's CoreSimulatorBridge set SpringBoard's default SBSuppressDynamicIslandCompletely, which SpringBoard follows
// by taking the island away, and waits up to a second for the next frame ("Timed out waiting for new frame after
// Dynamic Island suppression, proceeding with capture"); it begins to wait some 0.1 s after the default is set,
// captures, and has the default put back. This process draws no island, and a screen on which nothing moves gives no
// next frame, so every `simctl io screenshot` waited out the second: 1.43 s, where a slim device's took 0.45
// (timing-1, shots-light-1). So the default is watched as SpringBoard watches it, and while it is set a frame is made
// every 50 ms, for two seconds at most, in which no picture changes: a point in the display's corner, black at a
// thousandth of full and at half that in turn. A thousandth was the least that made frames, a ten-thousandth made none,
// and the pictures were the same to the pixel as before (shots-island-4, -5); one frame as the default changed came
// before SimRenderServer waited for one (shots-island-2, -3).
static UIView *IslandFrame;                          // the point in the display's corner
static dispatch_source_t IslandFrames;               // on the main queue, while the island is to be away
static int IslandFramesMade;

@interface IslandWatch : NSObject
@end

@implementation IslandWatch
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    id value = change[NSKeyValueChangeNewKey];       // NSNull where the default was removed
    BOOL away = [value respondsToSelector:@selector(boolValue)] && [value boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (IslandFrames) dispatch_source_cancel(IslandFrames);
        IslandFrames = nil;
        if (!away && IslandFramesMade) Say(@"frames for a screenshot", @(IslandFramesMade));
        IslandFramesMade = 0;
        if (!away) return;
        dispatch_source_t frames = IslandFrames = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(frames, DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(frames, ^{
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            IslandFrame.alpha = IslandFrame.alpha < 1 ? 1 : 0.5;
            [CATransaction commit];
            if (++IslandFramesMade >= 40) {          // two seconds at most
                dispatch_source_cancel(frames);
                if (IslandFrames == frames) IslandFrames = nil;
            }
        });
        dispatch_resume(frames);
    });
}
@end

static void WatchIslandSuppression(UIWindow *display) {
    static IslandWatch *watch;
    IslandFrame = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 1, 1)];
    IslandFrame.userInteractionEnabled = NO;
    IslandFrame.accessibilityElementsHidden = YES;
    IslandFrame.backgroundColor = [UIColor colorWithWhite:0 alpha:0.001];
    [display.rootViewController.view addSubview:IslandFrame];
    watch = [IslandWatch new];
    // The process's own defaults are SpringBoard's: inside, NSBundle answers with the lab's identifier, but
    // CFPreferences goes by its Info.plist's, which is SpringBoard's, and refuses that one as a suite's name.
    [NSUserDefaults.standardUserDefaults addObserver:watch forKeyPath:@"SBSuppressDynamicIslandCompletely" options:NSKeyValueObservingOptionNew
                                             context:NULL];
}

@interface Home : UIViewController
@end

// An app's life in the background as a phone's daemons keep it (see "An app in the background" below; TODO T76).
@interface Life : NSObject
+ (instancetype)shared;
- (void)watch:(NSObject *)process;
- (void)forget:(int)pid;
@end

@interface HomeScreen : NSObject <UIApplicationDelegate>
- (void)goHome;
- (void)sendToBackground:(NSNumber *)key;
- (void)showAlert:(NSDictionary *)alert token:(NSNumber *)token;
- (void)withdrawAlert:(NSNumber *)token;
- (void)presentRemoteAlert:(NSString *)handleID handle:(NSMutableDictionary *)handle;
- (void)dismissRemoteAlert:(NSString *)handleID;
- (void)answerRemoteAlertLater:(NSString *)handleID activation:(id)activation;
@end

// Contacts' second question, and any other remote alert (TODO T38, T41). SpringBoard serves
// com.apple.springboard.remote-alert-service, a BoardServices service of its system app services, through which a
// daemon has a process of the system's show a scene of the remote-alert role over the app in front: tccd has ContactsUI's
// LimitedAccessPromptView ask whether an app may have all the contacts or some ("Remote Alert: failed to allocate
// SBSRemoteAlertHandle" with nobody serving it, asks-empty-13). The client is SpringBoardServices' own
// (SBSRemoteAlertHandle), and this is its server, with SpringBoardServices' description of the service: it makes a
// handle for each definition, and the home screen shows the definition's scene when the handle is activated
// (presentRemoteAlert:handle:). The process answers the asker itself and ends its scene; the asker is told.
@interface RemoteAlerts : NSObject
- (void)serve;
- (void)tell:(NSString *)handleID that:(NSString *)what;
@end

static RemoteAlerts *remoteAlerts;

@implementation RemoteAlerts {
    id _listener;
    NSMutableDictionary<NSString *, NSMutableDictionary *> *_handles;   // by handle: definition, configuration, client, activation
}

- (void)serve {
    _handles = [NSMutableDictionary dictionary];
    Class specification = NSClassFromString(@"SBSRemoteAlertHandleServiceSpecification");
    Class listener = NSClassFromString(@"BSServiceConnectionListener");
    if (!specification || !listener) return Say(@"remote alerts not served", @{@"specification": @(specification != Nil), @"listener": @(listener != Nil)});
    _listener = [listener listenerWithConfigurator:^(id configuration) {
        [configuration setDomain:@"com.apple.frontboard"];
        [configuration setService:@"com.apple.springboard.remote-alert-service"];
        [configuration setDelegate:(id)self];
    }];
    [_listener activate];
    Say(@"remote alerts served", @{@"listener": Short(_listener)});
}

- (void)listener:(id)listener didReceiveConnection:(id)connection withContext:(id)context {
    Class specification = NSClassFromString(@"SBSRemoteAlertHandleServiceSpecification");
    [connection configureConnection:^(id configuration) {
        [configuration setServiceQuality:[specification serviceQuality]];
        [configuration setInterface:[specification interface]];
        [configuration setInterfaceTarget:self];
        [configuration setTargetQueue:dispatch_get_main_queue()];
        // BoardServices will not activate a connection without one ("you must configure an invalidation handler").
        [configuration setInvalidationHandler:^(id gone) { Say(@"remote alert client gone", Short(gone)); }];
    }];
    [connection activate];
    Say(@"remote alert client", Short(connection));
}

- (id)createRemoteAlertHandleContextWithDefinition:(id)definition configurationContext:(id)configuration {
    NSString *handleID = NSUUID.UUID.UUIDString;
    _handles[handleID] = [@{@"definition": definition ?: NSNull.null, @"configuration": configuration ?: NSNull.null,
                           @"client": [NSClassFromString(@"BSServiceConnection") currentContext] ?: NSNull.null} mutableCopy];
    Say(@"remote alert made", @{@"handle": handleID, @"definition": Short(definition), @"configuration": Short(configuration)});
    return [[NSClassFromString(@"SBSRemoteAlertHandleContext") alloc] initWithHandleID:handleID];
}

- (id)remoteAlertHandleContextsForDefinition:(id)definition allowsCreationValue:(NSNumber *)allows configurationContext:(id)configuration {
    NSMutableArray *found = [NSMutableArray array];
    for (NSString *handleID in _handles)
        if ([[_handles[handleID][@"definition"] description] isEqual:[definition description]])
            [found addObject:[[NSClassFromString(@"SBSRemoteAlertHandleContext") alloc] initWithHandleID:handleID]];
    if (!found.count && allows.boolValue) [found addObject:[self createRemoteAlertHandleContextWithDefinition:definition configurationContext:configuration]];
    return found;
}

- (void)activateRemoteAlertHandleWithID:(NSString *)handleID activationContext:(id)activation {
    NSMutableDictionary *handle = _handles[handleID];
    Say(@"remote alert activation", @{@"handle": handleID ?: @"", @"known": @(handle != nil), @"activation": Short(activation)});
    if (!handle) return;
    handle[@"activation"] = activation ?: NSNull.null;
    [(HomeScreen *)UIApplication.sharedApplication.delegate presentRemoteAlert:handleID handle:handle];
}

- (void)invalidateRemoteAlertHandleWithID:(NSString *)handleID {
    Say(@"remote alert invalidated by its client", @{@"handle": handleID ?: @""});
    [(HomeScreen *)UIApplication.sharedApplication.delegate dismissRemoteAlert:handleID];
    [_handles removeObjectForKey:handleID];
}

// What the client is told, as SpringBoard tells it: activated, deactivated, invalidated.
- (void)tell:(NSString *)handleID that:(NSString *)what {
    id client = _handles[handleID][@"client"];
    id target = [client respondsToSelector:@selector(remoteTarget)] ? [client remoteTarget] : nil;
    if ([what isEqual:@"activated"]) [target remoteAlertHandleWithIDDidActivate:handleID];
    if ([what isEqual:@"deactivated"]) [target remoteAlertHandleWithIDDidDeactivate:handleID];
    if ([what isEqual:@"invalidated"]) {
        [target remoteAlertHandleWithID:handleID didInvalidateWithError:nil];
        [_handles removeObjectForKey:handleID];
    }
    Say(@"remote alert client told", @{@"handle": handleID ?: @"", @"that": what, @"target": Short(target)});
}
@end

// The host side of a remote-alert scene hears from the scene's process through SpringBoardUIServices' host component,
// which calls its delegate for each change the process asks for; this one acts on the end of the alert and lets the
// rest be (SpringBoard's delegate does more with them: status bar, idle timer, orientation).
@interface RemoteAlertScene : NSObject
@property (nonatomic, copy) NSString *handleID;
@property (nonatomic) BOOL inUse;                    // the scene has asked for more than its first screen does
@end

@implementation RemoteAlertScene
- (void)remoteAlertSceneHostComponentDidDeactivate:(id)component {
    Say(@"remote alert scene deactivated", @{@"handle": self.handleID ?: @""});
    [(HomeScreen *)UIApplication.sharedApplication.delegate dismissRemoteAlert:self.handleID];
}

- (void)remoteAlertSceneHostComponentDidInvalidate:(id)component {
    Say(@"remote alert scene invalidated", @{@"handle": self.handleID ?: @""});
    [(HomeScreen *)UIApplication.sharedApplication.delegate dismissRemoteAlert:self.handleID];
}

- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [NSStringFromSelector(selector) hasPrefix:@"remoteAlertSceneHostComponent"];
}

- (NSMethodSignature *)methodSignatureForSelector:(SEL)selector {
    NSMethodSignature *signature = [super methodSignatureForSelector:selector];
    if (signature) return signature;
    NSUInteger arguments = [[NSStringFromSelector(selector) componentsSeparatedByString:@":"] count] - 1;
    NSMutableString *types = [NSMutableString stringWithString:@"v@:"];
    for (NSUInteger index = 0; index < arguments; index++) [types appendString:@"@"];
    return [NSMethodSignature signatureWithObjCTypes:types.UTF8String];
}

// What the scene asks for beyond what ContactsUI's prompt asks as its first screen comes up (the status bar, and how
// it is swiped away) means that somebody is using it: choosing contacts one by one changed the orientations it supports
// a quarter of a second after "Select Contacts" was tapped (review-empty-2). Asked for anything else, the prompt is
// left to whoever is using it; a prompt that asks for more on its own is then only answered by a tap, as in a whole
// Simulator.
- (void)forwardInvocation:(NSInvocation *)invocation {
    NSString *selector = NSStringFromSelector(invocation.selector);
    BOOL firstScreen = [@[@"remoteAlertSceneHostComponent:didChangePreferredStatusBarVisibilityWithAnimationSettings:",
                          @"remoteAlertSceneHostComponentDidChangeSwipeDismissalStyle:"] containsObject:selector];
    if (!firstScreen) self.inUse = YES;
    Say(@"remote alert scene says", @{@"handle": self.handleID ?: @"", @"selector": selector, @"inUse": @(self.inUse)});
}
@end

// The page (TODO T56). Without HOMESCREEN_PAGE it is one colour, the system's background. With HOMESCREEN_PAGE=attrapp
// it has attrapp's own background, and in a device of an agent's own (HOMESCREEN_ONE_APP) the installed apps on it in
// a grid, each in SpringBoard's own icon view, opened with a tap. The background and the grid are the lab's drawing
// (real-or-drawn.md); each icon with its name is SpringBoardHome's, as on SpringBoard's pages; a tap opens the app the
// way `simctl launch` does, through FrontBoard's open-application service, which brings the request back to this process.
// The shared device shows the background alone, so that a served device's picture of its home screen is still its
// screen: the apps on that screen are every served device's.
static BOOL HiddenApp(NSString *bundle);

static BOOL AttrappPage(void) {
    const char *page = getenv("HOMESCREEN_PAGE");
    return page && !strcmp(page, "attrapp");
}

static UIColor *RGB(uint32_t rgb) {
    return [UIColor colorWithRed:((rgb >> 16) & 0xff) / 255.0 green:((rgb >> 8) & 0xff) / 255.0 blue:(rgb & 0xff) / 255.0 alpha:1];
}

// Soft fields of colour, blurred: attrapp's yellow going through amber, orange and a deep brown to black (yellow
// straight into black turns olive), or into cream for a light screen. Each field is an ellipse, in fractions of the
// screen's width and height for its centre and of its width for its radii, turned by an angle. Chosen on 8 December
// from sketches (TODO T56).
typedef struct { CGFloat x, y, rx, ry, angle; uint32_t rgb; } Field;
static const Field DarkFields[] = {
    {0.95, 0.95, 0.75, 0.42, -0.5, 0xffd60a}, {0.55, 0.78, 0.55, 0.30, -0.6, 0xff9f0a}, {0.15, 0.62, 0.45, 0.22, -0.4, 0xb3360b},
    {0.05, 0.30, 0.40, 0.25, 0.3, 0x3a1606}, {1.00, 0.58, 0.30, 0.20, -0.5, 0xe0620a}, {0.95, 0.40, 0.35, 0.18, -0.5, 0x4a1a05},
    {0.88, 0.74, 0.22, 0.14, -0.5, 0xfff3b0}};
static const Field LightFields[] = {
    {0.95, 0.95, 0.75, 0.42, -0.5, 0xffd60a}, {0.50, 0.80, 0.55, 0.30, -0.6, 0xffb86b}, {0.10, 0.62, 0.45, 0.22, -0.4, 0xffd9b0},
    {0.10, 0.20, 0.50, 0.30, 0.3, 0xfff1c2}, {0.88, 0.70, 0.22, 0.14, -0.5, 0xffffff}};

// Drawn once for each size and appearance, at one pixel to a point, which the blur makes no worse: 1.4 MB for an
// iPhone 18 Pro, where the screen's own pixels would be 12.6 MB. The page's layer fills the screen with it.
static CGImageRef Wallpaper(CGSize size, BOOL dark) {
    static NSMutableDictionary *made;
    NSString *key = [NSString stringWithFormat:@"%.0fx%.0f-%@", size.width, size.height, dark ? @"dark" : @"light"];
    if (made[key]) return (__bridge CGImageRef)made[key];
    size_t width = (size_t)ceil(size.width), height = (size_t)ceil(size.height);
    if (!width || !height) return NULL;
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(NULL, width, height, 8, 0, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGContextTranslateCTM(context, 0, height);
    CGContextScaleCTM(context, 1, -1);                    // the origin at the top left, as UIKit has it
    CGContextSetFillColorWithColor(context, RGB(dark ? 0x0b0a09 : 0xfffaf0).CGColor);
    CGContextFillRect(context, CGRectMake(0, 0, width, height));
    const Field *fields = dark ? DarkFields : LightFields;
    size_t count = dark ? sizeof DarkFields / sizeof *DarkFields : sizeof LightFields / sizeof *LightFields;
    for (size_t index = 0; index < count; index++) {
        Field field = fields[index];
        CGContextSaveGState(context);
        CGContextTranslateCTM(context, field.x * width, field.y * height);
        CGContextRotateCTM(context, field.angle);
        CGContextSetFillColorWithColor(context, RGB(field.rgb).CGColor);
        CGContextFillEllipseInRect(context, CGRectMake(-field.rx * width, -field.ry * width, 2 * field.rx * width, 2 * field.ry * width));
        CGContextRestoreGState(context);
    }
    CGImageRef sharp = CGBitmapContextCreateImage(context);
    CIImage *image = [CIImage imageWithCGImage:sharp];
    CIImage *blurred = [[image.imageByClampingToExtent imageByApplyingGaussianBlurWithSigma:0.20 * width] imageByCroppingToRect:image.extent];
    CIContext *renderer = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer: @YES, kCIContextWorkingColorSpace: (__bridge id)space,
                                                          kCIContextOutputColorSpace: (__bridge id)space}];
    CGImageRef drawn = [renderer createCGImage:blurred fromRect:image.extent];
    CGImageRelease(sharp);
    CGContextRelease(context);
    CGColorSpaceRelease(space);
    if (!drawn) return NULL;
    if (!made) made = [NSMutableDictionary dictionary];
    made[key] = (__bridge_transfer id)drawn;
    return drawn;
}

// The names on the page, made legible on its background as a wallpaper's are: PosterLegibilityKit's colour boxes give
// the background's average colour and contrast, from which its legibility environment has UIKit's legibility provider
// choose the style, dark names on a light page and light ones on a dark page; SpringBoardHome takes that as its own
// legibility settings. (The environment made straight from a picture raises in iOS 27.2: it sends
// initWithVariant:colorBoxes:, which its variant context does not have.) SpringBoardHome's default is the fallback.
static id LegibilityOn(CGImageRef wallpaper) {
    dlopen("/System/Library/PrivateFrameworks/PosterLegibilityKit.framework/PosterLegibilityKit", RTLD_NOW);
    Class settings = NSClassFromString(@"SBHLegibilitySettings");
    @try {
        NSObject *boxes = [NSClassFromString(@"PLKColorBoxes") colorBoxesForImage:[UIImage imageWithCGImage:wallpaper]];
        NSObject *environment = [NSClassFromString(@"PLKLegibilityEnvironmentBuilder") legibilityEnvironmentForAverageColor:[boxes averageColor] contrast:[boxes contrast]];
        id chosen = [environment legibilitySettings];
        if (chosen) return [settings legibilitySettingsForLegibilitySettings:chosen];
    } @catch (NSException *exception) {
        Say(@"home screen legibility", @{@"raised": exception.reason ?: exception.name});
    }
    return [settings defaultLegibilitySettings];
}

// Where an icon is, in SpringBoardHome's words: on the home screen's pages, its root folder. An NSString constant.
static NSString *RootLocation(void) {
    void **root = dlsym(RTLD_DEFAULT, "SBIconLocationRoot");
    return root ? (__bridge NSString *)*root : nil;
}

// An installed app on the page: SpringBoard's own icon view (SpringBoardHome's SBIconView) for SpringBoardHome's icon of
// an installed app, made by its bundle identifier as the runtime's CarPlay settings make theirs (an initializer that
// raises in SpringBoard itself). The view draws what SpringBoard's does, by SpringBoardHome's grid for this screen type:
// the app's icon from IconServices, its name under it, and a pressed icon. A tap comes back to the page, its action
// delegate (iconTapped:).
static UIView *IconView(NSString *bundle, id layout, id legibility, id delegate) {
    id icon = nil;
    @try {
        icon = [[NSClassFromString(@"SBHApplicationIcon") alloc] initWithApplicationWithBundleIdentifier:bundle];
    } @catch (NSException *exception) {
        Say(@"home screen icon", @{@"bundle": bundle, @"raised": exception.reason ?: exception.name});
    }
    UIView *view = [[NSClassFromString(@"SBIconView") alloc] initWithConfigurationOptions:0 listLayoutProvider:layout];
    if (!icon || !view) return nil;
    if (RootLocation()) [view setLocation:RootLocation()];
    [view setIcon:icon];
    [view setDelegate:delegate];
    if (legibility) [view setLegibilitySettings:legibility];
    return view;
}

// Opens an app as a tap on its icon on SpringBoard's pages does.
static void OpenApp(NSString *bundle) {
    Say(@"home screen tap", bundle ?: @"");
    if (!bundle) return;
    // Asked off the main thread: FrontBoard brings the request to this process's main thread to be answered.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        Class class = NSClassFromString(@"LSApplicationWorkspace");
        SEL shared = NSSelectorFromString(@"defaultWorkspace");
        NSObject *workspace = [class respondsToSelector:shared] ? ((id (*)(id, SEL))[class methodForSelector:shared])(class, shared) : nil;
        BOOL opened = [workspace respondsToSelector:@selector(openApplicationWithBundleID:)] && [(id)workspace openApplicationWithBundleID:bundle];
        dispatch_async(dispatch_get_main_queue(), ^{ Say(@"home screen opened", @{@"bundle": bundle, @"opened": @(opened)}); });
    });
}

@implementation Home {
    UIView *_apps;                                   // the grid, in a device of an agent's own
    id _library;                                     // FrontBoard's library of installed apps, as SpringBoard's is
    NSArray *_watchers;
    NSString *_shown;                                // the size and appearance of the background on the page
    id _layout;                                      // SpringBoardHome's layout of a page of icons for this screen
    id _legibility;                                  // how the names are drawn on the background
}

- (void)loadView {
    UIView *view = [[UIView alloc] initWithFrame:UIScreen.mainScreen.bounds];
    view.backgroundColor = UIColor.systemBackgroundColor;
    self.view = view;
    if (!AttrappPage()) return;
    view.layer.contentsGravity = kCAGravityResizeAspectFill;
    if (getenv("HOMESCREEN_ONE_APP")) {
        dlopen("/System/Library/PrivateFrameworks/SpringBoardHome.framework/SpringBoardHome", RTLD_NOW);
        Class provider = NSClassFromString(@"SBHDefaultIconListLayoutProvider");
        _layout = deviceScreenType >= 0 ? [[provider alloc] initWithScreenType:deviceScreenType] : [provider new];
        _apps = [[UIView alloc] initWithFrame:view.bounds];
        [view addSubview:_apps];
        [self watchApps];
        [self reloadApps];
    }
    [self registerForTraitChanges:@[UITraitUserInterfaceStyle.class] withAction:@selector(appearanceChanged)];
}

- (BOOL)dark {
    return self.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
}

- (void)appearanceChanged {
    [self.view setNeedsLayout];
    [self reloadApps];                               // the icons and their names follow the appearance
}

- (void)watchApps {
    _library = [NSClassFromString(@"FBSApplicationLibrary") new];
    __weak Home *weakSelf = self;
    void (^changed)(id) = ^(id applications) { dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf reloadApps]; }); };
    NSMutableArray *watchers = [NSMutableArray array];
    for (NSString *name in @[@"observeDidAddApplicationsWithBlock:", @"observeDidRemoveApplicationsWithBlock:",
                             @"observeDidReplaceApplicationsWithBlock:", @"observeDidUpdateApplicationsWithBlock:"]) {
        SEL selector = NSSelectorFromString(name);
        if (![_library respondsToSelector:selector]) continue;
        id watcher = ((id (*)(id, SEL, id))[_library methodForSelector:selector])(_library, selector, changed);
        if (watcher) [watchers addObject:watcher];
    }
    _watchers = watchers;
}

// The apps that were installed, by their names: the system's own are in the runtime and stay off the page, as on a
// home screen whose system apps were put away into the App Library. An app tagged hidden stays off it, as on
// SpringBoard's.
- (NSArray<NSDictionary *> *)installedApps {
    NSMutableArray *apps = [NSMutableArray array];
    NSArray *all = [_library respondsToSelector:@selector(allInstalledApplications)] ? [_library allInstalledApplications] : @[];
    for (NSObject *info in all) {
        NSString *bundle = [info respondsToSelector:@selector(bundleIdentifier)] ? [(id)info bundleIdentifier] : nil;
        NSString *path = [info respondsToSelector:@selector(bundleURL)] ? [(id)info bundleURL].path : nil;
        id tags = [info respondsToSelector:@selector(tags)] ? [(id)info tags] : nil;
        if (!bundle || ![path containsString:@"/Containers/Bundle/Application/"]) continue;
        if (([tags isKindOfClass:NSArray.class] || [tags isKindOfClass:NSSet.class]) && [tags containsObject:@"hidden"]) continue;
        if (HiddenApp(bundle)) continue;
        NSString *name = [info respondsToSelector:@selector(displayName)] ? [(id)info displayName] : nil;
        [apps addObject:@{@"bundle": bundle, @"name": name.length ? name : bundle}];
    }
    [apps sortUsingComparator:^NSComparisonResult(NSDictionary *one, NSDictionary *other) { return [one[@"name"] localizedStandardCompare:other[@"name"]]; }];
    return apps;
}

- (void)reloadApps {
    if (!_apps) return;
    for (UIView *icon in _apps.subviews.copy) [icon removeFromSuperview];
    NSArray *apps = [self installedApps];
    for (NSDictionary *app in apps) {
        UIView *icon = IconView(app[@"bundle"], _layout, _legibility, self);
        if (icon) [_apps addSubview:icon];
    }
    Say(@"home screen apps", [apps valueForKey:@"bundle"]);
    UIView *first = _apps.subviews.firstObject;
    if (first) Say(@"home screen icon view", @{@"class": NSStringFromClass(first.class), @"icon": NSStringFromClass([[first icon] class]),
                                              @"name": [[first icon] displayNameForLocation:RootLocation()] ?: @"none",
                                              @"size": NSStringFromCGSize(first.bounds.size), @"picture": NSStringFromCGRect([first iconImageFrame]),
                                              @"screenType": @(deviceScreenType)});
    else if (apps.count) Say(@"home screen icon view", @"SpringBoardHome made none");
    [self.view setNeedsLayout];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    if (!AttrappPage()) return;
    UIView *view = self.view;
    NSString *shown = [NSString stringWithFormat:@"%@-%d", NSStringFromCGSize(view.bounds.size), self.dark];
    if (![shown isEqual:_shown]) {
        CGImageRef wallpaper = Wallpaper(view.bounds.size, self.dark);
        if (wallpaper) {
            view.layer.contents = (__bridge id)wallpaper;
            _shown = shown;
            if (_apps) {
                _legibility = LegibilityOn(wallpaper);
                for (UIView *icon in _apps.subviews) [icon setLegibilitySettings:_legibility];
                Say(@"home screen legibility", Short(_legibility));
            }
        }
    }
    // Four to a row as on an iPhone's home screen, the space between them as wide as the margins. Each icon's picture
    // goes on the grid; its view is as large around it as SpringBoardHome makes it.
    _apps.frame = view.bounds;
    NSArray *icons = _apps.subviews;
    if (!icons.count) return;
    CGFloat icon = [(UIView *)icons.firstObject iconImageSize].width, width = view.bounds.size.width;
    NSUInteger columns = 4;
    CGFloat gap = (width - columns * icon) / (columns + 1);
    CGFloat top = (view.safeAreaInsets.top > 0 ? view.safeAreaInsets.top : 59) + 16;
    [icons enumerateObjectsUsingBlock:^(UIView *each, NSUInteger index, BOOL *stop) {
        CGFloat x = gap + (index % columns) * (icon + gap), y = top + (index / columns) * (icon + 32);
        CGRect picture = [each iconImageFrame];
        each.frame = CGRectMake(x - picture.origin.x, y - picture.origin.y, each.bounds.size.width, each.bounds.size.height);
    }];
}

// An icon view asks its delegate who acts on a tap and who allows one, as SpringBoard's ask its icon manager; the
// page does both.
- (id)actionDelegateForIconView:(UIView *)iconView {
    return self;
}

- (id)behaviorDelegateForIconView:(UIView *)iconView {
    return self;
}

- (BOOL)iconShouldAllowTap:(UIView *)iconView {
    return YES;
}

- (void)iconTapped:(UIView *)iconView {
    OpenApp([[iconView icon] applicationBundleID]);
}

@end

static NSString *TypesOf(id block);

// How long a banner stays when nobody touches it: HOMESCREEN_BANNER_SECONDS, or 6.
static double BannerSeconds(void) {
    const char *given = getenv("HOMESCREEN_BANNER_SECONDS");
    return given && atof(given) > 0 ? atof(given) : 6;
}

// Whether a banner goes by itself. It is the request's own option, which UserNotificationsUIKit's source sets from the
// app's banner style, Settings' "Banner Style": a temporary banner goes, a persistent one stays until somebody does
// something; SpringBoard posts the latter as a "sticky banner" (studio-slim-3). Read by key, as its class is not in the SDK.
static BOOL GoesByItself(id request) {
    @try {
        id answer = [[request valueForKey:@"options"] valueForKey:@"dismissAutomatically"];
        return answer ? [answer boolValue] : YES;
    } @catch (NSException *exception) {
        return YES;
    }
}

// Banners, when HOMESCREEN_NOTIFICATIONS is set: a notification shown as SpringBoard shows one. SpringBoard has the
// server's bulletins from UserNotificationsUIKit's bulletin source, which makes each a notification request for
// UserNotificationsKit's dispatcher; the dispatcher hands a request that is to be a banner to the destination that goes
// by the banner's name (NCBulletinDestinationBanner), one at a time, while that destination says it is ready. This
// process makes the same source and dispatcher and is that destination. The banner is UserNotificationsUIKit's own: its
// short look for the request, in its presentable for BannerKit, posted to BannerKit's controller (with this process's
// authority, BannerAuthority, above), and BannerKit's content view controller puts it on the screen over the
// apps, moves it in and out and lets it be swiped away, as on an iPhone. A tap on it is the request's default action,
// which goes back through the dispatcher as SpringBoard's banner sends it, and the server opens the app with the
// response. How long a banner stays when nobody touches it is this process's (BannerSeconds;
// docs/knowledge/real-or-drawn.md), and so is when it tells the dispatcher it is ready for the next one, which is when
// SpringBoard tells it (becomeReadyAfter:). The next banner, or the same notification changed, then takes the place of
// the one on the screen.
// BannerKit's authority, as SpringBoard is one: a banner is shown unless UserNotificationsUIKit's own authority, which
// decides for the full-screen kind and for custom content, has a decision of its own; it gave none for a short look, and
// BannerKit stopped the process for want of one ("The authority needs to provide a concrete decision",
// notif-empty-bk-testTappingANotificationBanner). SpringBoard's says no when the device is locked, in Do Not Disturb or
// in a call; none of that is here.
@interface BannerAuthority : NSObject
@property (nonatomic, weak) id delegate;                 // BannerKit's controller
@end

@implementation BannerAuthority {
    id _notifications;
}

- (instancetype)init {
    if ((self = [super init])) _notifications = [NSClassFromString(@"NCNotificationBannerAuthority") new];
    return self;
}

// The responsible presentable is the authority's answer too, through the pointer: one of its own types took it for a
// presentable and the process ended (notif-empty-bk2).
- (NSInteger)shouldPresentPresentable:(id)presentable withPresentedPresentables:(NSArray *)presented responsiblePresentable:(id __autoreleasing *)responsible {
    NSInteger decision = [_notifications respondsToSelector:_cmd] ? [_notifications shouldPresentPresentable:presentable withPresentedPresentables:presented
                                                                                         responsiblePresentable:responsible] : 0;
    return decision == 1 || decision == -1 ? decision : 1;
}

- (NSInteger)shouldOverlapPresentable:(id)presentable withPresentable:(id)other {
    return [_notifications respondsToSelector:_cmd] ? [_notifications shouldOverlapPresentable:presentable withPresentable:other] : 0;
}
@end

@interface Banners : NSObject
@property (nonatomic, weak) id delegate;                 // the dispatcher's registry, an NCNotificationAlertDestinationDelegate
- (instancetype)initWithHome:(UIViewController *)home;
- (void)keepOnTop;
@end

@implementation Banners {
    NSString *_identifier;
    id _dispatcher, _source;
    id _authority, _poster;                              // the banner authority, BannerKit's controller
    UIViewController *_presenter;                        // BannerKit's content view controller, over the apps
    __weak UIViewController *_home;
    id _shown;                                           // the presentable on the screen, and its request
    id _request;
    BOOL _goes;                                          // whether it goes by itself, as it was when it was posted
    id _leaving;                                         // the presentable a new one takes the place of
    NSUInteger _turn;                                    // which banner a timer was set for
    NSUInteger _posted;                                  // how many banners have been posted
    BOOL _ready;                                         // what the dispatcher was last told
}

- (instancetype)initWithHome:(UIViewController *)home {
    if (!(self = [super init])) return nil;
    _home = home;
    dlopen("/System/Library/PrivateFrameworks/UserNotificationsKit.framework/UserNotificationsKit", RTLD_NOW);
    dlopen("/System/Library/PrivateFrameworks/BannerKit.framework/BannerKit", RTLD_NOW);
    void *kit = dlopen("/System/Library/PrivateFrameworks/UserNotificationsUIKit.framework/UserNotificationsUIKit", RTLD_NOW);
    NSString * __unsafe_unretained const *name = kit ? (NSString * __unsafe_unretained const *)dlsym(kit, "NCBulletinDestinationBanner") : NULL;
    _identifier = name ? *name : nil;
    _dispatcher = [[NSClassFromString(@"NCNotificationDispatcher") alloc] initWithAlertingController:nil];   // no sounds; a plain init is refused
    Class source = NSClassFromString(@"NCBulletinNotificationSource"), presenter = NSClassFromString(@"BNContentViewController");
    Class pender = NSClassFromString(@"BNPresentableQueue"), poster = NSClassFromString(@"BNBannerController");
    _authority = [BannerAuthority new];
    if (!_identifier || !_dispatcher || !source || !presenter || !pender || !poster || !_authority) {
        Say(@"banners", @{@"missing": @{@"destinationName": @(_identifier == nil), @"dispatcher": @(_dispatcher == nil), @"source": @(source == nil),
                                        @"bannerKit": @(!presenter || !pender || !poster), @"authority": @(_authority == nil)}});
        return nil;
    }
    _presenter = [[presenter alloc] initWithAuthority:_authority];
    [(id)_presenter setDelegate:(id)self];                // before its view loads, when it asks for its pan
    _poster = [[poster alloc] initWithAuthority:_authority pender:[pender new] presenter:_presenter];
    [home addChildViewController:_presenter];
    _presenter.view.frame = home.view.bounds;
    _presenter.view.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [home.view addSubview:_presenter.view];
    [_presenter didMoveToParentViewController:home];
    [_dispatcher setDelegate:(id)self];
    [_dispatcher registerDestination:self];
    [_dispatcher setDestination:self enabled:YES];
    _source = [[source alloc] initWithDispatcher:_dispatcher];
    Say(@"banners", @{@"destination": _identifier, @"delegate": Short(self.delegate), @"source": Short(_source), @"poster": Short(_poster)});
    _ready = YES;
    [self.delegate destinationDidBecomeReadyToReceiveNotifications:self];
    return self;
}

// When the dispatcher may hand this destination the next banner. SpringBoard's tells it 2.0 s after a banner that goes by
// itself is all the way on, and 1.0 s after a banner has gone; while a persistent banner is on it does not, so that a
// notification that comes or changes meanwhile waits in the dispatcher's queue (studio-slim-3: "Queue not ready, not
// posting queued notification", then "is now ready to receive notifications"). Told once for each banner posted.
- (void)becomeReadyAfter:(double)seconds {
    NSUInteger posted = _posted;
    __weak Banners *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        Banners *strongSelf = weakSelf;
        if (!strongSelf || strongSelf->_ready || strongSelf->_posted != posted) return;
        strongSelf->_ready = YES;
        Say(@"banners ready", @{@"after": @(seconds)});
        [strongSelf.delegate destinationDidBecomeReadyToReceiveNotifications:strongSelf];
    });
}

// BannerKit's view lies over the apps; an app that comes up later is put over it, so it is brought back on top.
- (void)keepOnTop {
    if (_presenter.view.superview) [_presenter.view.superview bringSubviewToFront:_presenter.view];
}

- (NSString *)identifier { return _identifier; }
- (id)endpoint { return nil; }
- (BOOL)isAlertDestination { return YES; }
- (BOOL)canReceiveNotificationRequest:(id)request { return _home != nil; }

- (void)postNotificationRequest:(id)request {
    dispatch_async(dispatch_get_main_queue(), ^{ [self show:request]; });
}

- (void)modifyNotificationRequest:(id)request {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self->_shown || ![[request notificationIdentifier] isEqual:[self->_request notificationIdentifier]]) return;
        self->_request = request;
        id look = [self->_shown notificationViewController];
        if ([look respondsToSelector:@selector(setNotificationRequest:)]) [look setNotificationRequest:request];
        Say(@"banner changed", @{@"notification": Short([request notificationIdentifier])});
    });
}

- (void)withdrawNotificationRequest:(id)request {
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([[request notificationIdentifier] isEqual:[self->_request notificationIdentifier]]) [self dismiss:@"withdrawn"];
    });
}

// A banner that is on the screen goes as the new one comes. SpringBoard's BannerKit takes it away itself ("Dismissing
// presentable … with reason 'BNBannerRevocationReasonReplaceExisting' with animation", studio-slim-3); here it put the
// new one over it instead, and the two could not be told apart afterwards, having the same identification when the
// notification is the same one changed (studio-empty-1). So it is asked to take the old one away first, for that reason.
- (void)show:(id)request {
    UIViewController *look = [[NSClassFromString(@"NCNotificationShortLookViewController") alloc] initWithNotificationRequest:request];
    id presentable = look ? [[NSClassFromString(@"NCNotificationPresentableViewController") alloc] initWithNotificationViewController:look] : nil;
    if (!presentable) {
        _ready = YES;
        [self.delegate destinationDidBecomeReadyToReceiveNotifications:self];
        return Say(@"banner not shown", @{@"shortLook": @(look != nil)});
    }
    id replaced = _shown, replacedRequest = _request;
    if (replaced) {
        _leaving = replaced;
        [self.delegate destination:self willDismissNotificationRequest:replacedRequest];
        NSString * __unsafe_unretained const *reason = (NSString * __unsafe_unretained const *)dlsym(RTLD_DEFAULT, "BNBannerRevocationReasonReplaceExisting");
        [_poster revokePresentableWithRequestIdentifier:[replaced requestIdentifier] requesterIdentifier:[replaced requesterIdentifier]
                                                 reason:reason ? *reason : @"another came" options:0 userInfo:nil error:nil];
        [self.delegate destination:self didDismissNotificationRequest:replacedRequest];
    }
    [(id)look setDelegate:(id)self];
    [presentable setDelegate:(id)self];
    _shown = presentable, _request = request, _goes = GoesByItself(request), _ready = NO, _posted++;
    NSUInteger turn = ++_turn;
    [self keepOnTop];
    [self.delegate destination:self willPresentNotificationRequest:request];
    NSError *error = nil;
    BOOL posted = [_poster postPresentable:presentable withOptions:0 userInfo:nil error:&error];
    Say(@"banner shown", @{@"notification": Short([request notificationIdentifier]), @"app": Short([request sectionIdentifier]), @"posted": @(posted),
                           @"error": error ? Short(error) : @"none", @"requester": Short([presentable requesterIdentifier]),
                           @"persistent": @(!_goes), @"inPlaceOfAnother": @(replaced != nil)});
    if (!posted) {
        _shown = nil, _request = nil, _ready = YES;
        [self.delegate destinationDidBecomeReadyToReceiveNotifications:self];
        return;
    }
    [self.delegate destination:self didPresentNotificationRequest:request];
    // Its time starts when it is all the way on (presentableDidAppearAsBanner:); this is for a banner that never got there.
    __weak Banners *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((BannerSeconds() + 5) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        Banners *strongSelf = weakSelf;
        if (strongSelf && strongSelf->_turn == turn) [strongSelf dismiss:@"it never came on"];
    });
}

- (void)dismiss:(NSString *)why {
    id presentable = _shown, request = _request;
    if (!presentable) return;
    _shown = nil, _request = nil;
    [self.delegate destination:self willDismissNotificationRequest:request];
    NSError *error = nil;
    [_poster revokePresentableWithRequestIdentifier:[presentable requestIdentifier] requesterIdentifier:[presentable requesterIdentifier]
                                             reason:why options:0 userInfo:nil error:&error];
    [self.delegate destination:self didDismissNotificationRequest:request];
    [self becomeReadyAfter:2.5];                         // should BannerKit not say that it has gone
    Say(@"banner gone", @{@"notification": Short([request notificationIdentifier]), @"why": why, @"error": error ? Short(error) : @"none"});
}

// BannerKit says, through the presentable, when the banner is all the way on and when it goes. SpringBoard takes away a
// banner that nobody touches six seconds after it is on (notif-slim-5: on at 32.266, taken away at 38.270), and so
// does this process; a persistent one it leaves. A banner that goes by itself, swiped up for one, is no longer this
// process's to take away.
- (void)presentableDidAppearAsBanner:(id)presentable {
    if (presentable != _shown) return;
    NSUInteger turn = ++_turn;
    // Persistent or not is the request's as it was posted, as BannerKit is told it then ("Posting sticky banner" in
    // SpringBoard's log). In this process the notification server posts a notification before its pipeline is done
    // and changes it when it is; the change says it goes by itself even where the app's style is persistent, and a
    // persistent banner went after six seconds (studio-demo-5). SpringBoard's pipeline was done before it posted.
    BOOL goes = _goes;
    Say(@"banner on", @{@"notification": Short([_request notificationIdentifier]), @"for": goes ? @(BannerSeconds()) : @"until something is done"});
    if (!goes) return;
    [self becomeReadyAfter:2];
    __weak Banners *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(BannerSeconds() * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        Banners *strongSelf = weakSelf;
        if (strongSelf && strongSelf->_turn == turn) [strongSelf dismiss:@"its time was up"];
    });
}

- (void)presentableWillDisappearAsBanner:(id)presentable withReason:(NSString *)reason {
    if (presentable == _leaving) {
        _leaving = nil;
        return Say(@"banner replaced", @{@"reason": reason ?: @"?"});
    }
    if (presentable != _shown) return;
    id request = _request;
    _shown = nil, _request = nil, _turn++;
    [self.delegate destination:self willDismissNotificationRequest:request];
    [self.delegate destination:self didDismissNotificationRequest:request];
    [self becomeReadyAfter:2.5];                         // should BannerKit not say that it has gone
    Say(@"banner went away", @{@"notification": Short([request notificationIdentifier]), @"reason": reason ?: @"?"});
}

- (void)presentableDidDisappearAsBanner:(id)presentable withReason:(NSString *)reason {
    Say(@"banner off", @{@"reason": reason ?: @"?"});
    if (!_shown) [self becomeReadyAfter:1];
}

// BannerKit's content view controller asks its delegate, SpringBoard, for the pan that moves its banners and takes them
// away when swiped up; without one a swipe on a banner was a tap, and it opened the app (notif-empty-swipe-2). Here the
// pan is on that controller's own view, which takes touches only over a banner.
- (UIGestureRecognizer *)panGestureRecognizerForPresenter:(id)presenter {
    UIPanGestureRecognizer *pan = [UIPanGestureRecognizer new];
    [[presenter view] addGestureRecognizer:pan];
    Say(@"banner pan", Short(pan));
    return pan;
}

// The dispatcher's delegate, as SpringBoard is: an action is carried out once the delegate says so, after SpringBoard
// has unlocked the device if the action asks for it. Without a delegate the dispatcher carried out nothing ("No
// delegate - can't execute action", notif-empty-2). Nothing is locked here.
- (void)dispatcher:(id)dispatcher willExecuteAction:(id)action forDestination:(id)destination notificationRequest:(id)request
    requestAuthentication:(BOOL)authenticate withParameters:(id)parameters completionBlock:(void (^)(BOOL))completion {
    Say(@"banner action", @{@"notification": Short([request notificationIdentifier]), @"action": Short(action), @"authenticate": @(authenticate)});
    if (completion) completion(YES);
}

- (void)dispatcher:(id)dispatcher didExecuteAction:(id)action forNotificationRequest:(id)request {
    Say(@"banner action done", @{@"notification": Short([request notificationIdentifier]), @"action": Short(action)});
}

// The short look's delegate. A tap is the request's default action, which goes to the dispatcher as SpringBoard sends it.
// A banner may be panned, so that BannerKit takes a swipe up as the banner's going: unanswered, the short look took a
// swipe for a tap and opened the app (notif-empty-final-testSwipingABannerAway).
- (BOOL)notificationViewControllerShouldInterpretTapAsDefaultAction:(id)controller { return YES; }
- (BOOL)notificationViewControllerShouldPan:(id)controller { return YES; }

- (void)notificationViewController:(id)controller requestPermissionToExecuteAction:(id)action withParameters:(id)parameters completion:(id)completion {
    NSString *types = TypesOf(completion);
    Say(@"banner asks to act", @{@"action": Short(action), @"completionTakes": types ?: @"?"});
    if ([types isEqual:@"v12@?0B8"]) ((void (^)(BOOL))completion)(YES);
}

- (void)notificationRequestPresenter:(id)presenter executeAction:(id)action withParameters:(id)parameters completion:(id)completion {
    id request = _request;
    Say(@"banner tapped", @{@"notification": Short([request notificationIdentifier]), @"action": Short(action), @"completionTakes": TypesOf(completion) ?: @"?"});
    [self.delegate destination:self executeAction:action forNotificationRequest:request requestAuthentication:NO withParameters:parameters completion:completion];
    [self dismiss:@"tapped"];
}

// Whatever else the dispatcher, BannerKit or the short look sends without asking first is said and answered with
// nothing, with the types its protocol gives: the dispatcher told its delegate of an action it had carried out without
// asking whether it listened, and that ended the process (notif-empty-4).
- (NSMethodSignature *)methodSignatureForSelector:(SEL)selector {
    NSMethodSignature *signature = [super methodSignatureForSelector:selector];
    if (signature) return signature;
    for (NSString *name in @[@"NCNotificationAlertDestination", @"NCNotificationAlertDestinationDelegate", @"NCNotificationDispatcherSourceDelegate",
                             @"NCNotificationViewControllerDelegate", @"BNPresentableObserving"]) {
        Protocol *protocol = objc_getProtocol(name.UTF8String);
        for (int required = 1; protocol && required >= 0; required--) {
            struct objc_method_description method = protocol_getMethodDescription(protocol, selector, required, YES);
            if (method.types) return [NSMethodSignature signatureWithObjCTypes:method.types];
        }
    }
    NSUInteger arguments = [[NSStringFromSelector(selector) componentsSeparatedByString:@":"] count] - 1;
    NSMutableString *types = [NSMutableString stringWithString:@"v@:"];
    for (NSUInteger index = 0; index < arguments; index++) [types appendString:@"@"];
    return [NSMethodSignature signatureWithObjCTypes:types.UTF8String];
}

- (void)forwardInvocation:(NSInvocation *)invocation {
    Say(@"banners told", NSStringFromSelector(invocation.selector));
}

// What else the dispatcher, BannerKit or the short look asks is said once, so that it shows in the log. They ask on
// queues of their own, XPC's among them, so the names said so far are kept under a lock.
- (BOOL)respondsToSelector:(SEL)selector {
    BOOL answer = [super respondsToSelector:selector];
    static NSMutableSet *said;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ said = [NSMutableSet set]; });
    NSString *name = NSStringFromSelector(selector);
    if (!answer && ([name hasPrefix:@"notification"] || [name hasPrefix:@"destination"] || [name hasPrefix:@"update"] ||
                    [name hasPrefix:@"presentable"] || [name hasPrefix:@"banner"] || [name hasPrefix:@"pan"] ||
                    [name hasPrefix:@"presenter"] || [name hasPrefix:@"content"] || [name hasPrefix:@"should"] ||
                    [name hasPrefix:@"preferred"] || [name hasPrefix:@"minimum"])) {
        BOOL first;
        @synchronized (said) {
            first = ![said containsObject:name];
            if (first) [said addObject:name];
        }
        if (first) Say(@"banners asked", name);
    }
    return answer;
}
@end

// The share sheet lists the extensions an app may share to from sharingd's list of them, which sharingd has only some
// half a second after it starts. In the almost-empty device sharingd starts when something first asks for it
// (empty_device.FRAMEWORK_DAEMONS), and the share sheet's own request was that first ask: the sheet came before the
// list and showed no app's extension, where a Simulator's sharingd, up since the boot, showed them (extprobe-empty-2,
// TODO T44). A Simulator's sharingd weighs 110 MB, so it is not started at boot here. It is woken when an app that has
// a share extension of its own is installed or starts, and from then on it is not ended for being idle. The connection
// functions are marked unavailable in the iPhone's SDK and are there at run time. Apps are installed and started on
// LaunchServices' and FrontBoard's queues, and idle daemons are ended on a timer's (EndIdleDaemons), so whether
// sharingd is wanted is said and read atomically, and the connection is made once.
static atomic_bool sharingWanted;

static BOOL HasShareExtension(NSString *app) {
    NSString *plugins = [app stringByAppendingPathComponent:@"PlugIns"];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:plugins error:nil] ?: @[]) {
        NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:[[plugins stringByAppendingPathComponent:name] stringByAppendingPathComponent:@"Info.plist"]];
        NSDictionary *extension = [info[@"NSExtension"] isKindOfClass:NSDictionary.class] ? info[@"NSExtension"] : nil;
        if ([extension[@"NSExtensionPointIdentifier"] isEqual:@"com.apple.share-services"]) return YES;
    }
    return NO;
}

static void WakeSharingFor(NSString *app, NSString *because) {
    if (![app hasSuffix:@".app"] || !HasShareExtension(app)) return;
    static xpc_connection_t (*create)(const char *, dispatch_queue_t, uint64_t);
    static void (*handle)(xpc_connection_t, xpc_handler_t), (*resume)(xpc_connection_t), (*send)(xpc_connection_t, xpc_object_t);
    static xpc_connection_t connection;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        create = (xpc_connection_t (*)(const char *, dispatch_queue_t, uint64_t))dlsym(RTLD_DEFAULT, "xpc_connection_create_mach_service");
        handle = (void (*)(xpc_connection_t, xpc_handler_t))dlsym(RTLD_DEFAULT, "xpc_connection_set_event_handler");
        resume = (void (*)(xpc_connection_t))dlsym(RTLD_DEFAULT, "xpc_connection_resume");
        send = (void (*)(xpc_connection_t, xpc_object_t))dlsym(RTLD_DEFAULT, "xpc_connection_send_message");
        if (!create || !handle || !resume || !send) return;
        // A message to the service the share sheet asks for has launchd start sharingd; sharingd does not answer it. One
        // connection for the process's life, which launchd starts sharingd again for if it has ended.
        connection = create("com.apple.sharing.sharesheet", dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), 0);
        handle(connection, ^(xpc_object_t event) {});
        resume(connection);
    });
    if (!connection) return;
    atomic_store(&sharingWanted, true);
    send(connection, xpc_dictionary_create(NULL, NULL, 0));
    Say(@"sharing woken", @{@"app": app.lastPathComponent, @"because": because});
}

// An app installed: LaunchServices tells its workspace's observers, as it tells SpringBoard.
@interface InstallWatcher : NSObject
@end

@implementation InstallWatcher
- (void)applicationsDidInstall:(NSArray *)applications {
    for (NSObject *application in applications)
        if ([application respondsToSelector:@selector(bundleURL)]) WakeSharingFor([(id)application bundleURL].path, @"installed");
}
@end

static void WatchInstalls(void) {
    static InstallWatcher *watcher;
    watcher = [InstallWatcher new];
    Class class = NSClassFromString(@"LSApplicationWorkspace");
    SEL shared = NSSelectorFromString(@"defaultWorkspace");
    NSObject *workspace = [class respondsToSelector:shared] ? ((id (*)(id, SEL))[class methodForSelector:shared])(class, shared) : nil;
    if ([workspace respondsToSelector:@selector(addObserver:)]) [(id)workspace addObserver:watcher];
}

@implementation HomeScreen {
    UIWindow *_display;                              // the window on the display, which shows _window (ShowWindowOnDisplay)
    UIWindow *_window;                               // what this process shows: the page, the status bars, the apps, banners and alerts
    NSMutableDictionary *_scenes, *_presenters, *_bundles;      // by process identifier
    NSMutableDictionary *_holders, *_bars;           // by process identifier: the view that holds an app's scene and its status bar, and that bar
    NSMutableDictionary *_surfaces, *_streams;       // by process identifier: the surface an app is drawn into for the Mac, and the drawing when it goes on
                                                     // (the screen's drawing is under "screen")
    NSMutableArray *_order;                          // the processes with a scene on the screen, the one in front last
    NSMutableDictionary *_expected;                  // by program: the appearance an app is to start in, said before it starts
    NSMutableSet *_background;                       // bundle identifiers of the apps that were asked for without a place on the screen
    NSMutableSet *_opened;                           // bundle identifiers of the apps asked for and not on the screen yet
    NSMutableArray *_alertQueue;                     // [token, alert] of the alerts waiting for their turn on the screen
    NSNumber *_shownAlert;                           // the token of the alert on the screen, and its controller
    UIAlertController *_shownController;
    NSMutableDictionary *_remoteAlerts;              // by handle: the handle, and once shown its scene, presenter, view and delegate
    NSMutableDictionary *_remoteAlertWanted;         // bundle identifier of a remote alert's process: the handle waiting for it
    NSMutableDictionary *_launchActions;             // bundle identifier: the actions of the request that started the app, until its scene is there
    Banners *_banners;                               // the destination for notifications that are to be banners
    id _screenSurface;                               // the surface the whole screen is drawn into for a picture of it
    id _homeBarSurface;                              // the surface the home screen's bar is drawn into for a picture of the home screen
    id _screenStreamSurface;                         // and the one it is drawn into again and again while the Mac watches it
    NSMutableDictionary *_layerSurfaces;             // by stream: the surfaces the library's layers are drawn into for the Mac
}

// A library of the lab's in this process: the one HOMESCREEN_LIBRARY names, loaded at the start, or one a request
// names ({"ask": "library", "path": P}). It exports HomeLibraryStart, called once with the root view controller and
// this process's way of saying what happens, and HomeLibraryAnswer, which gets the requests this process has no answer
// of its own for. The studio's Live Activities and widgets are one (experiments/studio/livehost.m, TODO T43). A library
// is never unloaded: one loaded later takes the requests, so each build of one goes to a path of its own.
static NSString *InsertFolder(void);                   // below, with the stand-ins for apps
static NSDictionary *(*LibraryAnswer)(NSDictionary *);
static CALayer *(*LibraryLayer)(NSString *);           // a layer the library has by name, which the Mac can have streamed
static NSDictionary *LoadLibrary(NSString *path, UIViewController *home) {
    void *library = dlopen(path.fileSystemRepresentation, RTLD_NOW);
    if (!library) return @{@"error": @(dlerror() ?: "dlopen failed"), @"path": path};
    void (*start)(UIViewController *, void (*)(NSString *, id)) = dlsym(library, "HomeLibraryStart");
    NSDictionary *(*answer)(NSDictionary *) = dlsym(library, "HomeLibraryAnswer");
    if (!answer) return @{@"error": @"the library has no HomeLibraryAnswer", @"path": path};
    LibraryAnswer = answer;
    LibraryLayer = dlsym(library, "HomeLibraryLayer");
    if (start) start(home, Say);
    Say(@"library loaded", @{@"path": path, @"started": @(start != NULL)});
    return @{@"loaded": path};
}

// The program a process runs. libproc is the Mac's and has no header in the iPhone's SDK.
// Whether an app is one of the system's that are never on the home screen (SBAppTags "hidden"), such as the renderers
// FrontBoard starts for a scene another process made.
static BOOL HiddenApp(NSString *bundle) {
    if (!bundle) return NO;
    id record = [[NSClassFromString(@"LSApplicationRecord") alloc] initWithBundleIdentifier:bundle allowPlaceholder:NO error:nil];
    NSURL *url = [record respondsToSelector:@selector(URL)] ? [record URL] : nil;
    id tags = url ? [NSBundle bundleWithURL:url].infoDictionary[@"SBAppTags"] : nil;
    return [tags isKindOfClass:NSArray.class] && [tags containsObject:@"hidden"];
}

static NSString *ProgramOf(int pid) {
    static int (*path)(int, void *, uint32_t);
    static dispatch_once_t once;
    dispatch_once(&once, ^{ path = dlsym(RTLD_DEFAULT, "proc_pidpath"); });
    char buffer[4096];
    return path && path(pid, buffer, sizeof(buffer)) > 0 ? @(buffer) : nil;
}

// An app that has grown too heavy. One that asks a service nobody answers asks again without pause and keeps
// what it allocates: the lab's probe was at 3.7 GB after three minutes. A device that stays up for many
// callers has nobody watching it, so every app with a scene is weighed every five seconds here and one past
// the limit is ended, and said.
- (void)endAppsHeavierThan:(double)megabytes {
    static dispatch_source_t timer;
    int (*usage)(int, int, void *) = dlsym(RTLD_DEFAULT, "proc_pid_rusage");
    if (!usage) {
        Say(@"weighing", @"this system does not say what a process weighs");
        return;
    }
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), 5 * NSEC_PER_SEC, NSEC_PER_SEC);
    dispatch_source_set_event_handler(timer, ^{
        for (NSNumber *key in self->_order.copy) {
            struct rusage_info_v2 info;
            if (usage(key.intValue, RUSAGE_INFO_V2, &info) != 0) continue;
            double weighs = info.ri_phys_footprint / 1e6;
            if (weighs <= megabytes) continue;
            Say(@"too heavy", @{@"pid": key, @"megabytes": @(round(weighs)), @"limit": @(megabytes), @"program": ProgramOf(key.intValue) ?: @"?"});
            kill(key.intValue, SIGKILL);
        }
    });
    dispatch_resume(timer);
    Say(@"weighing", @{@"endsAppsPastMegabytes": @(megabytes), @"everySeconds": @5});
}

// Where backboardd sends a keyboard's keys. SpringBoard tells it in rules: key events and key commands go to the
// keyboard-focus chain that starts at SpringBoard, and that chain runs from SpringBoard's own scene on to the scene of the
// app in front ("SB link" in a whole device's log, evidence/xctest-slim-2). The chain starts at the scene in SpringBoard's
// rules that no other rule leads to. With no rules at all backboardd sent the keys nowhere (kb-empty-6), so this process
// sets the same ones, with a token of its own where the chain starts.
static NSArray *keyboardRoutes;                      // backboardd keeps a rule for as long as its assertion is held
static id keyboardLink;                              // the link from this process's token to the app in front
static NSString *const KeyboardStart = @"attrapp-home";

static id KeyboardToken(NSString *string) { return [NSClassFromString(@"BKSHIDEventDeferringToken") tokenForString:string]; }

static void RouteKeyboard(void) {
    @try {
        id manager = [NSClassFromString(@"BKSHIDEventDeliveryManager") sharedInstance];
        id target = [NSClassFromString(@"BKSHIDEventDispatchingTarget") keyboardFocusTarget];
        NSSet *everyone = [NSSet setWithObject:[NSClassFromString(@"BKSHIDEventSenderDescriptor") wildcard]];
        id events = [[NSClassFromString(@"BKSMutableHIDEventDiscreteDispatchingPredicate") defaultFocusPredicate] mutableCopy];
        [events setSenderDescriptors:everyone];          // the default is no sender at all
        id commands = [NSClassFromString(@"BKSMutableHIDEventKeyCommandsDispatchingPredicate") new];
        [commands setSenderDescriptors:everyone];
        id eventRule = [NSClassFromString(@"BKSHIDEventDiscreteDispatchingRule") ruleForDispatchingDiscreteEventsMatchingPredicate:events toTarget:target];
        id commandRule = [NSClassFromString(@"BKSHIDEventKeyCommandsDispatchingRule") ruleForDispatchingKeyCommandsMatchingPredicate:commands toTargets:@[target]];
        id eventsHeld = [manager dispatchDiscreteEventsForReason:@"attrapp keyboard" withRules:@[eventRule]];
        id commandsHeld = [manager dispatchKeyCommandsForReason:@"attrapp key commands" withRule:commandRule];
        keyboardRoutes = @[eventsHeld ?: NSNull.null, commandsHeld ?: NSNull.null];
        Say(@"keyboard routed", @{@"events": [eventRule description], @"commands": [commandRule description],
                                  @"held": @(eventsHeld && commandsHeld)});
    } @catch (NSException *exception) {
        Say(@"keyboard routing raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

// The keyboard, when HOMESCREEN_KEYBOARD is set. An app that wants the keyboard asks Apple's keyboard arbiter for it, at
// the Mach service com.apple.UIKit.KeyboardManagement.hosted. SpringBoard's job owns that service and SpringBoard starts
// the arbiter, which is in KeyboardArbiter.framework (+[_UIKeyboardArbiterHost launch]); with neither, an app that asked
// for the keyboard waited for an answer and grew without end (TODO T35). This process starts the same arbiter when its
// job owns the service, which is the job's to say, with InputUI's job left on beside it.
static void StartKeyboardArbiter(void) {
    if (!getenv("HOMESCREEN_KEYBOARD")) return;
    void *framework = dlopen("/System/Library/PrivateFrameworks/KeyboardArbiter.framework/KeyboardArbiter", RTLD_NOW);
    Class host = NSClassFromString(@"_UIKeyboardArbiterHost");
    SEL launch = NSSelectorFromString(@"launch");
    @try {
        if ([host respondsToSelector:launch]) ((void (*)(id, SEL))[host methodForSelector:launch])(host, launch);
        Say(@"keyboard arbiter", @{@"framework": @(framework != NULL), @"host": host ? NSStringFromClass(host) : @"none",
                                   @"launched": @([host respondsToSelector:launch])});
    } @catch (NSException *exception) {
        Say(@"keyboard arbiter raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
    RouteKeyboard();
}

// Notifications, when HOMESCREEN_NOTIFICATIONS is set. An app's notification centre talks to usernotificationsd,
// which leaves to SpringBoard what SpringBoard does in a whole device: the permission question, the settings and
// BulletinBoard, at Mach services SpringBoard's job owns. SpringBoard starts both servers with one call each,
// BBServerRun and UNSUserNotificationServerRun, and lets BulletinBoard publish once it is up; this process makes the
// same calls when its job owns the services. Banners are shown as SpringBoard shows them (Banners, above). The question
// whether an app may send notifications is the server's own: it sends it as a CFUserNotification with its own words
// (UNSShowNotificationAuthorizationAlert), which this process shows and answers as any other alert, below.
static void StartNotificationServer(void) {
    if (!getenv("HOMESCREEN_NOTIFICATIONS")) return;
    void *board = dlopen("/System/Library/PrivateFrameworks/BulletinBoard.framework/BulletinBoard", RTLD_NOW);
    void *server = dlopen("/System/Library/PrivateFrameworks/UserNotificationsServer.framework/UserNotificationsServer", RTLD_NOW);
    void (*runBoard)(void) = board ? (void (*)(void))dlsym(board, "BBServerRun") : NULL;
    void (*allowPublication)(BOOL) = board ? (void (*)(BOOL))dlsym(board, "BBServerSetAllowsPublication") : NULL;
    void (*runServer)(void) = server ? (void (*)(void))dlsym(server, "UNSUserNotificationServerRun") : NULL;
    if (runBoard) runBoard();
    if (runServer) runServer();
    if (allowPublication) allowPublication(YES);
    Say(@"notification server", @{@"bulletinBoard": @(runBoard != NULL), @"server": @(runServer != NULL), @"publication": @(allowPublication != NULL),
                                  @"answer": getenv("HOMESCREEN_NOTIFICATION_ANSWER") ? @(getenv("HOMESCREEN_NOTIFICATION_ANSWER")) : @"none"});
}

// Daemons that end when they have been idle, when HOMESCREEN_IDLE_EXIT gives the seconds. A daemon that launchd
// tracks can say that it may be ended whenever it is clean, between pieces of work, and iOS ends such daemons when
// memory is wanted (idle exit); launchd starts one again when it is next asked for. This process ends the device's
// own daemons that have stayed clean that long, so that one an app wanted once is not kept for the rest of the boot.
// The simulator's SDK declares neither libproc nor proc_get_dirty, so the processes come from sysctl and the call
// from the library at run time (TODO T38).
static void EndIdleDaemons(void) {
    const char *given = getenv("HOMESCREEN_IDLE_EXIT");
    int seconds = given ? atoi(given) : 0;
    int (*dirtiness)(pid_t, uint32_t *) = (int (*)(pid_t, uint32_t *))dlsym(RTLD_DEFAULT, "proc_get_dirty");
    if (seconds <= 0 || !dirtiness) return;
    NSMutableDictionary<NSNumber *, NSDate *> *cleanSince = [NSMutableDictionary dictionary];
    pid_t launchd = getppid(), me = getpid();
    static dispatch_source_t timer;
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), 10 * NSEC_PER_SEC, NSEC_PER_SEC);
    dispatch_source_set_event_handler(timer, ^{
        int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)geteuid()};
        size_t size = 0;
        if (sysctl(query, 4, NULL, &size, NULL, 0) != 0) return;
        size += size / 4;
        struct kinfo_proc *all = malloc(size);
        if (!all || sysctl(query, 4, all, &size, NULL, 0) != 0) {
            free(all);
            return;
        }
        NSMutableSet *clean = [NSMutableSet set];
        NSDate *now = [NSDate date];
        for (size_t index = 0; index < size / sizeof(struct kinfo_proc); index++) {
            pid_t pid = all[index].kp_proc.p_pid;
            uint32_t flags = 0;
            // The device's daemons are launchd's children; tracked (1), allowing idle exit (2) and not dirty (4).
            if (all[index].kp_eproc.e_ppid != launchd || pid == me || dirtiness(pid, &flags) != 0 || (flags & 0x7) != 0x3) continue;
            if (atomic_load(&sharingWanted) && strcmp(all[index].kp_proc.p_comm, "sharingd") == 0) continue;     // WakeSharingFor
            NSNumber *key = @(pid);
            [clean addObject:key];
            NSDate *since = cleanSince[key];
            if (!since) {
                cleanSince[key] = now;
            } else if ([now timeIntervalSinceDate:since] >= seconds) {
                kill(pid, SIGKILL);
                [cleanSince removeObjectForKey:key];
                Say(@"idle daemon ended", @{@"pid": key, @"name": @(all[index].kp_proc.p_comm), @"cleanFor": @(round([now timeIntervalSinceDate:since]))});
            }
        }
        for (NSNumber *key in cleanSince.allKeys)
            if (![clean containsObject:key]) [cleanSince removeObjectForKey:key];
        free(all);
    });
    dispatch_resume(timer);
    Say(@"idle daemons end after", @(seconds));
}

// The physical buttons: home, and the side and volume buttons, which a whole device hands SpringBoard. backboardd
// dispatches them to the system environment's target and on along its deferring chain, which SpringBoard's rules
// start at its own window ("destinations for Keyboard event: <system; …; SpringBoard>", sysprobe-whole-1); with
// no such rules the home button XCTest pressed went nowhere ("destinations:<none>", sysprobe-empty-1). This process
// sets the same two rules, the chain starting at its root window. UIKit then made a press of it and sent it to no
// window ("shouldSend: 0", sysprobe-empty-3 to -6): SpringBoard takes it in a window of system gestures of its own. So
// the home-screen process reads it where UIKit prepares the press, and on its release the app in front goes to the
// background (goHome). The volume keys step the volume (VolumeKey), and the media keys go to the app that plays
// (MediaKey). Other buttons go on as before.
static NSArray *systemRoutes;                        // backboardd keeps the rules while these are held

static void RouteSystemButtons(UIWindow *window) {
    @try {
        id manager = [NSClassFromString(@"BKSHIDEventDeliveryManager") sharedInstance];
        id events = [[NSClassFromString(@"BKSMutableHIDEventDiscreteDispatchingPredicate") defaultSystemPredicate] mutableCopy];
        [events setSenderDescriptors:[NSSet setWithObject:[NSClassFromString(@"BKSHIDEventSenderDescriptor") wildcard]]];
        id rule = [NSClassFromString(@"BKSHIDEventDiscreteDispatchingRule") ruleForDispatchingDiscreteEventsMatchingPredicate:events
                                                                                                                   toTarget:[NSClassFromString(@"BKSHIDEventDispatchingTarget") systemTarget]];
        id dispatched = [manager dispatchDiscreteEventsForReason:@"attrapp system buttons" withRules:@[rule]];
        id start = [NSClassFromString(@"BKSMutableHIDEventDeferringPredicate") new];
        [start setEnvironment:[NSClassFromString(@"BKSHIDEventDeferringEnvironment") systemEnvironment]];
        unsigned int context = [window respondsToSelector:NSSelectorFromString(@"_contextId")]
            ? ((unsigned int (*)(id, SEL))[window methodForSelector:NSSelectorFromString(@"_contextId")])(window, NSSelectorFromString(@"_contextId")) : 0;
        id token = [NSClassFromString(@"BKSHIDEventDeferringToken") tokenForIdentifierOfCAContext:context];
        id target = [[NSClassFromString(@"BKSHIDEventDeferringTarget") alloc] initWithPID:getpid() token:token];
        id deferred = [manager deferEventsMatchingPredicate:start toTarget:target withReason:@"attrapp system buttons"];
        systemRoutes = @[dispatched ?: NSNull.null, deferred ?: NSNull.null];
        Say(@"system buttons routed", @{@"context": @(context), @"held": @(dispatched && deferred)});
    } @catch (NSException *exception) {
        Say(@"system button routing raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

// The home screen's window is not the one on the display. The window a home-screen process puts straight onto a display
// is UIKit's UIRootSceneWindow, and its context's space is the display's pixels: its root layer is the screen in points
// scaled three times. Accessibility gives an element's frame in the space of its window's context
// (AXUIConvertRectFromScreenToContextSpace), so every element in that window had a frame three times too large for a
// client that takes the frame for the screen's points, as Threading's snapshot and the Simulator's accessibility do: the
// status bar's time at x 0.611 for 0.20 (axframes-1, TODO T34). XCTest's taps on banners and alerts there were right.
// A window that another shows through a layer host, as this process shows an app's, has its context in points: a label
// in such a window had its right tap point in Threading's snapshot (axframes-1). So the home screen is a plain window of
// the same scene, shown in the display's window through a CALayerHost for its context. Whether SpringBoard's own
// windows are shown that way was not looked at.
//
// An app counts as in front, "Running Foreground" for XCTest, only while RunningBoard has given it visibility, which
// FrontBoard asks for as a grant inherited from where the app's scene is shown. UIKit's _UIVisibilityPropagationInteraction
// on the scene's view takes that source from the view's window: a root window by its address ("UIRootWindow:%p"), a
// hosted window by its context, or the window's FrontBoard scene (-[_UIVisibilityPropagationInteraction
// _visibilityLock_didMoveToWindow:]). The home screen's window is none of those, so an app in it got no visibility and
// XCTest could not bring it to the front (hosted-tapping-1). A view in that window takes its visibility from the window on
// the display, which shows it, as it did when it was in that window. The method that reads the window is called directly
// and cannot be replaced; the two ways into it can.
static UIWindow *homeWindow, *displayWindow;
static void (*originalVisibilityMove)(id, SEL, UIWindow *, UIWindow *);
static void (*originalVisibilityView)(id, SEL, UIView *);

static void VisibilityMove(id interaction, SEL selector, UIWindow *from, UIWindow *to) {
    originalVisibilityMove(interaction, selector, from, to && to == homeWindow ? displayWindow : to);
}

static void VisibilityView(id interaction, SEL selector, UIView *view) {
    originalVisibilityView(interaction, selector, view);
    if (view.window && view.window == homeWindow) VisibilityMove(interaction, NSSelectorFromString(@"_didMoveFromWindow:toWindow:"), nil, homeWindow);
}

static void ShowWindowOnDisplay(UIWindow *window, UIWindow *display) {
    homeWindow = window;
    displayWindow = display;
    Class interaction = NSClassFromString(@"_UIVisibilityPropagationInteraction");
    Method moved = class_getInstanceMethod(interaction, NSSelectorFromString(@"_didMoveFromWindow:toWindow:"));
    Method added = class_getInstanceMethod(interaction, @selector(didMoveToView:));
    if (moved && added && !originalVisibilityMove) {
        originalVisibilityMove = (void (*)(id, SEL, UIWindow *, UIWindow *))method_setImplementation(moved, (IMP)VisibilityMove);
        originalVisibilityView = (void (*)(id, SEL, UIView *))method_setImplementation(added, (IMP)VisibilityView);
    }
    SEL contextId = NSSelectorFromString(@"_contextId");
    unsigned int context = [window respondsToSelector:contextId] ? ((unsigned int (*)(id, SEL))[window methodForSelector:contextId])(window, contextId) : 0;
    CALayer *host = [NSClassFromString(@"CALayerHost") layer];
    [host setValue:@(context) forKey:@"contextId"];
    UIView *view = display.rootViewController.view;
    host.frame = view.bounds;
    [view.layer addSublayer:host];
    Say(@"window on the display", @{@"context": @(context), @"host": NSStringFromClass(host.class), @"visibilityFromTheDisplay": @(originalVisibilityMove != NULL)});
}

// The volume keys. A whole device's SpringBoard turns the volume of what plays up or down a sixteenth as a key goes
// down, and on while it is held: a sixteenth more 352 ms after the first, then one every 43 ms until the key comes up
// (volumekeys-2, a slim Simulator's SpringBoard). It says the new volume in its notify state
// com.apple.springboard.volumestate, as a whole percent rounded down (6, 12, 18 for 0.0625, 0.125, 0.1875,
// volumekeys-1), which CoreSimulatorBridge writes into the device's audio settings, where each app's audio library
// reads it (experiments/audio). This process does the same with the presses UIKit makes of the volume keys. It steps
// from the volume the state says, as SpringBoard steps from the one its audio server has, and keeps the sixteenths
// between steps, which a whole percent would lose. A whole Simulator's SpringBoard began at nothing after each boot,
// whatever the state said (60 before the first press, 6 after it); a phone's begins where the volume is. SpringBoard
// also shows its volume HUD, which this process does not draw.
static const long VolumeUpPress = 102, VolumeDownPress = 103;
static double KeysVolume = NAN;                     // the volume as this process last set it, on the main queue
static dispatch_source_t VolumeRepeat;              // while a volume key is held

static void StepVolume(int direction) {
    int token = 0;
    uint64_t was = 0;
    if (notify_register_check("com.apple.springboard.volumestate", &token) != NOTIFY_STATUS_OK)
        return Say(@"volume not stepped", @"the notify state could not be had");
    notify_get_state(token, &was);
    if (isnan(KeysVolume) || (uint64_t)floor(KeysVolume * 100 + 1e-6) != was) KeysVolume = was / 100.0;
    KeysVolume = fmin(1, fmax(0, KeysVolume + direction / 16.0));
    const uint64_t now = (uint64_t)floor(KeysVolume * 100 + 1e-6);
    if (now != was) {
        notify_set_state(token, now);
        notify_post("com.apple.springboard.volumestate");
        Say(@"volume stepped", @{@"from": @(was), @"to": @(now)});
    }
    notify_cancel(token);
}

// The device's volume as this process starts: sim_volume in the device's audio settings, which CoreSimulator writes
// before the device boots (60) and CoreSimulatorBridge after each change of the state, and which the apps play at. In
// a whole Simulator the state says it from the start (60 before the first press, volumekeys-1 to -3); here it said 0
// until somebody set it (volumekeys-4). So the state is set from the settings, unless it has been set already.
static void SeedVolume(void) {
    const char *named = getenv("SIMULATOR_AUDIO_SETTINGS_PATH"), *data = getenv("SIMULATOR_SHARED_RESOURCES_DIRECTORY");
    NSString *file = named && *named ? @(named) : data && *data ? [@(data) stringByAppendingPathComponent:@"var/run/simulatoraudio/audiosettings.plist"] : nil;
    NSNumber *volume = file ? [NSDictionary dictionaryWithContentsOfFile:file][@"sim_volume"] : nil;
    int token = 0;
    uint64_t state = 0;
    if (![volume isKindOfClass:NSNumber.class] || notify_register_check("com.apple.springboard.volumestate", &token) != NOTIFY_STATUS_OK)
        return Say(@"volume at the start", @{@"settings": file ?: @"", @"read": @NO});
    notify_get_state(token, &state);
    if (state == 0 && volume.unsignedLongLongValue > 0) {
        notify_set_state(token, MIN(volume.unsignedLongLongValue, 100));
        notify_post("com.apple.springboard.volumestate");
    }
    notify_cancel(token);
    Say(@"volume at the start", @{@"settings": volume, @"state": @(state)});
}

static void VolumeKey(long type, long phase) {
    if (phase != UIPressPhaseBegan && phase != UIPressPhaseEnded && phase != UIPressPhaseCancelled) return;
    if (VolumeRepeat) dispatch_source_cancel(VolumeRepeat);
    VolumeRepeat = nil;
    Say(@"volume key", @{@"up": @(type == VolumeUpPress), @"phase": @(phase)});
    if (phase != UIPressPhaseBegan) return;
    const int direction = type == VolumeUpPress ? 1 : -1;
    StepVolume(direction);
    VolumeRepeat = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(VolumeRepeat, dispatch_time(DISPATCH_TIME_NOW, 352 * NSEC_PER_MSEC), 43 * NSEC_PER_MSEC, 2 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(VolumeRepeat, ^{ StepVolume(direction); });
    dispatch_resume(VolumeRepeat);
}

// The media keys: play/pause, next and previous, which a keyboard, a Bluetooth remote or a watch sends on the consumer
// page. SpringBoard sends each as MediaRemote's command, which mediaremoted hands to the remote command centre of the
// app that plays (mediakeys-2, -3): play/pause toggles as the key goes down, held or not; next and previous go as the
// key is let go, unless it was held past 0.63 s (0.628 and 0.629 s), when a seek begins then and ends as it is let
// go. For the mute key SpringBoard sent nothing. UIKit makes a press of play/pause and hands next and previous to
// _handleHIDEvent: as keyboard events (mediakeys-4).
enum { MediaTogglePlayPause = 2, MediaBeginFastForward = 8, MediaEndFastForward = 9, MediaBeginRewind = 10, MediaEndRewind = 11,
       MediaNextInContext = 109, MediaPreviousInContext = 110 };
static const long PlayPausePress = 6;                // UIPressTypePlayPause
static const uint32_t ConsumerPage = 0x0C, PlayPauseUsage = 0xCD, NextUsage = 0xB5, PreviousUsage = 0xB6;
static const int64_t SeekAfter = 630 * NSEC_PER_MSEC;
static dispatch_source_t MediaHeld;                  // on the main queue, while next or previous is held
static int MediaSeek;                                // the seek that began while it was held, or 0

static void SendMediaCommand(int command) {
    static Boolean (*send)(int, CFDictionaryRef);
    static NSDictionary *options;
    if (!send) {
        void *remote = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_NOW);
        send = remote ? (Boolean (*)(int, CFDictionaryRef))dlsym(remote, "MRMediaRemoteSendCommand") : NULL;
        CFStringRef *interface = remote ? (CFStringRef *)dlsym(remote, "kMRMediaRemoteOptionRemoteControlInterfaceIdentifier") : NULL;
        options = interface ? @{(__bridge NSString *)*interface: @"HID.built-in"} : @{};      // SpringBoard's
    }
    Say(@"media command", @{@"command": @(command), @"sent": @(send && send(command, (__bridge CFDictionaryRef)options))});
}

static void MediaKey(uint32_t usage, BOOL down) {
    if (usage == PlayPauseUsage) {
        if (down) SendMediaCommand(MediaTogglePlayPause);
        return;
    }
    const BOOL next = usage == NextUsage;
    if (MediaHeld) dispatch_source_cancel(MediaHeld);
    if (!down) {
        if (MediaHeld) SendMediaCommand(MediaSeek == MediaBeginFastForward ? MediaEndFastForward : MediaSeek == MediaBeginRewind ? MediaEndRewind
                                        : next ? MediaNextInContext : MediaPreviousInContext);
        MediaHeld = nil;
        return;
    }
    MediaSeek = 0;
    MediaHeld = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(MediaHeld, dispatch_time(DISPATCH_TIME_NOW, SeekAfter), DISPATCH_TIME_FOREVER, 2 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(MediaHeld, ^{
        MediaSeek = next ? MediaBeginFastForward : MediaBeginRewind;
        SendMediaCommand(MediaSeek);
    });
    dispatch_resume(MediaHeld);
}

// UIKit's calls to UIKitEventForHIDEvent: and _internalHandleHIDEventBypassingUIEvent: are direct, not sent: a
// method put in their place is never called (sysprobe-empty-5, -7). The press it prepares for a button is sent, and
// the home button is press type 101, not one of UIPressType's public values (sysprobe-empty-8).
static const long HomeButtonPress = 101;
static BOOL (*originalPrepareButtonEvent)(id, SEL, id, long, long, double, double, unsigned long, BOOL, unsigned int);

static BOOL PrepareButtonEvent(id application, SEL selector, id event, long type, long phase, double timestamp, double force, unsigned long clicks,
                               BOOL longClick, unsigned int context) {
    if (type == HomeButtonPress) {
        Say(@"home button", @{@"phase": @(phase), @"clicks": @(clicks)});
        if (phase == UIPressPhaseEnded) dispatch_async(dispatch_get_main_queue(), ^{ [(id)[application delegate] goHome]; });
    } else if (type == VolumeUpPress || type == VolumeDownPress) {
        dispatch_async(dispatch_get_main_queue(), ^{ VolumeKey(type, phase); });
    } else if (type == PlayPausePress) {
        Say(@"media key", @{@"usage": @"play/pause", @"phase": @(phase)});
        if (phase == UIPressPhaseBegan) dispatch_async(dispatch_get_main_queue(), ^{ MediaKey(PlayPauseUsage, YES); });
    } else {
        Say(@"button", @{@"type": @(type), @"phase": @(phase)});
    }
    return originalPrepareButtonEvent ? originalPrepareButtonEvent(application, selector, event, type, phase, timestamp, force, clicks, longClick, context) : NO;
}

// Next and previous, which come here as keyboard events, are handed on to UIKit as well.
static void (*originalHandleHIDEvent)(id, SEL, void *);
static uint32_t (*HIDEventType)(void *);
static long (*HIDEventValue)(void *, uint32_t);

static void HandleHIDEvent(id application, SEL selector, void *event) {
    enum { KeyboardEvent = 3, UsagePage = 3 << 16, Usage = (3 << 16) | 1, Down = (3 << 16) | 2 };     // IOHIDEventTypes.h
    if (event && HIDEventType && HIDEventValue && HIDEventType(event) == KeyboardEvent && HIDEventValue(event, UsagePage) == ConsumerPage) {
        const uint32_t usage = (uint32_t)HIDEventValue(event, Usage);
        const BOOL down = HIDEventValue(event, Down) != 0;
        if (usage == NextUsage || usage == PreviousUsage) {
            Say(@"media key", @{@"usage": usage == NextUsage ? @"next" : @"previous", @"down": @(down)});
            dispatch_async(dispatch_get_main_queue(), ^{ MediaKey(usage, down); });
        }
    }
    if (originalHandleHIDEvent) originalHandleHIDEvent(application, selector, event);
}

static void TakePhysicalButtons(void) {
    Class shell = NSClassFromString(@"UISystemShellApplication");
    SEL prepare = NSSelectorFromString(@"_prepareButtonEvent:type:phase:timestamp:force:clickCount:longClick:contextID:");
    Method inherited = class_getInstanceMethod(shell, prepare);
    if (!shell || !inherited) return Say(@"no place for the home button", @"");
    originalPrepareButtonEvent = (BOOL (*)(id, SEL, id, long, long, double, double, unsigned long, BOOL, unsigned int))method_getImplementation(inherited);
    if (!class_addMethod(shell, prepare, (IMP)PrepareButtonEvent, method_getTypeEncoding(inherited)))
        method_setImplementation(class_getInstanceMethod(shell, prepare), (IMP)PrepareButtonEvent);
    SEL handle = NSSelectorFromString(@"_handleHIDEvent:");
    Method handling = class_getInstanceMethod(shell, handle);
    HIDEventType = (uint32_t (*)(void *))dlsym(RTLD_DEFAULT, "IOHIDEventGetType");
    HIDEventValue = (long (*)(void *, uint32_t))dlsym(RTLD_DEFAULT, "IOHIDEventGetIntegerValue");
    if (!handling) return Say(@"no place for the media keys", @"");
    originalHandleHIDEvent = (void (*)(id, SEL, void *))method_getImplementation(handling);
    if (!class_addMethod(shell, handle, (IMP)HandleHIDEvent, method_getTypeEncoding(handling)))
        method_setImplementation(class_getInstanceMethod(shell, handle), (IMP)HandleHIDEvent);
}

// The system's alerts, when HOMESCREEN_ALERTS or HOMESCREEN_NOTIFICATION_ANSWER is set. A daemon that wants to ask the
// user something, tccd for contacts or photos and locationd for location among them, sends a CFUserNotification: a
// Mach message to SpringBoard's com.apple.SBUserNotification holding the alert as a property list, with a reply port
// for the button that was tapped (CoreFoundation's CFUserNotification.c). With nobody at that service tccd denies at
// once and locationd waits without end (asks-empty-1). This process takes the service when its job owns it, writes
// down each alert and shows it, as SpringBoard does (showAlert:token:). A permission question it also answers when
// nobody has tapped within HOMESCREEN_ALERT_WAIT seconds, as its mode says: HOMESCREEN_ALERTS, or for the question
// about notifications HOMESCREEN_NOTIFICATION_ANSWER, `allow` or `deny` with the button that says so. Any other
// alert, and every alert with another mode (`observe`, `ask`), waits for a tap as in a whole device (TODO T38, T41).
extern kern_return_t bootstrap_check_in(mach_port_t bootstrap, const char *name, mach_port_t *port);

static NSMutableDictionary<NSNumber *, NSNumber *> *waitingAlerts;    // token: reply port, of alerts nobody has answered

// The button that answers an alert as `mode` says, as its place among the three (the response CoreFoundation hands
// back: 0, 1 or 2), or nil. tccd names its buttons (kTCCServicePhotos-allow-button, -deny-button, -limited-button);
// for contacts it asks in two steps, the first with only -deny-button and "Continue", -learn-more-button, which a
// user taps on the way to allowing (asks-empty-10). locationd does not name its buttons, and its English titles are
// read (asks-empty-9).
static NSNumber *AlertAnswer(NSDictionary *alert, const char *mode) {
    BOOL allow = !strcmp(mode, "allow"), deny = !strcmp(mode, "deny");
    if ((!allow && !deny) || ![@[@"tccd", @"locationd", @(getprogname())] containsObject:alert[@"AlertSource"] ?: @""]) return nil;
    NSArray *places = @[@"Default", @"Alternate", @"Other"];
    for (NSString *wanted in allow ? @[@"-allow-button", @"-learn-more-button"] : @[@"-deny-button"]) {
        for (NSUInteger place = 0; place < places.count; place++) {
            NSString *name = alert[[places[place] stringByAppendingString:@"ButtonAccessibilityIdentifier"]];
            if ([name isKindOfClass:NSString.class] && [name hasSuffix:wanted]) return @(place);
        }
    }
    NSArray *titles = allow ? @[@"Allow While Using App", @"Allow Full Access", @"Allow", @"OK", @"Continue"] : @[@"Don’t Allow", @"Don't Allow"];
    for (NSString *title in titles)
        for (NSUInteger place = 0; place < places.count; place++)
            if ([alert[[places[place] stringByAppendingString:@"ButtonTitle"]] isEqual:title]) return @(place);
    return nil;
}

// The mode that answers an alert: the question about notifications comes from this very process, whose notification
// server sends it, and is HOMESCREEN_NOTIFICATION_ANSWER's; the others are HOMESCREEN_ALERTS's.
static const char *AlertMode(NSDictionary *alert) {
    BOOL notifications = [alert[@"AlertSource"] isEqual:@(getprogname())];
    const char *mode = getenv(notifications ? "HOMESCREEN_NOTIFICATION_ANSWER" : "HOMESCREEN_ALERTS");
    return mode ?: "observe";
}

static double AlertWait(void) {
    const char *given = getenv("HOMESCREEN_ALERT_WAIT");
    return given && atof(given) >= 0 ? atof(given) : 10;
}

// The reply CoreFoundation waits for: the response as the message's id, with no property list after it. The reply
// port is a send-once right (CoreFoundation sends MACH_MSG_TYPE_MAKE_SEND_ONCE). A send that the kernel refuses for a
// gone asker, or that times out, leaves the right with this process, and it is destroyed then, as MIG's servers
// destroy a reply that cannot be delivered (mach_msg_server); otherwise each one would stay as a dead name.
static kern_return_t AnswerAlert(mach_port_t reply, mach_msg_id_t response) {
    mach_msg_base_t answer;
    memset(&answer, 0, sizeof answer);
    answer.header.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_MOVE_SEND_ONCE, 0);
    answer.header.msgh_size = sizeof answer;
    answer.header.msgh_remote_port = reply;
    answer.header.msgh_id = response;
    kern_return_t sent = mach_msg(&answer.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof answer, 0, MACH_PORT_NULL, 1000, MACH_PORT_NULL);
    if (sent == MACH_SEND_INVALID_DEST || sent == MACH_SEND_TIMED_OUT) mach_msg_destroy(&answer.header);
    return sent;
}

static void ReceiveAlert(mach_port_t port) {
    mach_msg_size_t size = 64 * 1024;
    mach_msg_header_t *message = malloc(size);
    if (!message) return;                            // the alert stays queued, and the source fires again for it
    kern_return_t got = mach_msg(message, MACH_RCV_MSG | MACH_RCV_LARGE | MACH_RCV_TIMEOUT, 0, size, port, 0, MACH_PORT_NULL);
    if (got == MACH_RCV_TOO_LARGE) {
        mach_msg_size_t needed = message->msgh_size + MAX_TRAILER_SIZE;
        mach_msg_header_t *larger = realloc(message, needed);
        if (larger) {
            message = larger;
            size = needed;
        }
        // With no room for it, the alert is received without MACH_RCV_LARGE into the buffer it did not fit, which has the
        // kernel take it off the queue and destroy it with its reply right; otherwise the source would fire for it again
        // and again.
        got = mach_msg(message, MACH_RCV_MSG | MACH_RCV_TIMEOUT, 0, size, port, 0, MACH_PORT_NULL);
    }
    if (got != KERN_SUCCESS) {
        free(message);
        return;
    }
    // CoreFoundation sends the flags as the message's id and the property list right after the header.
    NSUInteger length = message->msgh_size > sizeof(mach_msg_base_t) ? message->msgh_size - sizeof(mach_msg_base_t) : 0;
    NSData *data = [NSData dataWithBytes:(uint8_t *)message + sizeof(mach_msg_base_t) length:length];
    id alert = length ? [NSPropertyListSerialization propertyListWithData:data options:0 format:NULL error:NULL] : nil;
    NSMutableDictionary *said = [NSMutableDictionary dictionaryWithDictionary:@{@"flags": @(message->msgh_id), @"bytes": @(length),
                                                                               @"replyPort": @(message->msgh_remote_port != MACH_PORT_NULL)}];
    if ([alert isKindOfClass:NSDictionary.class]) {
        for (NSString *key in alert) {
            id value = alert[key];
            said[key] = [value isKindOfClass:NSString.class] || [value isKindOfClass:NSNumber.class] ? value : Short(value);
        }
    }
    Say(@"alert", said);
    NSNumber *token = [alert isKindOfClass:NSDictionary.class] && [alert[@"Token"] isKindOfClass:NSNumber.class] ? alert[@"Token"] : @0;
    mach_port_t reply = message->msgh_remote_port;
    BOOL kept = NO;                                  // whether the reply right is kept for the answer
    if (reply == MACH_PORT_NULL) {
        // No reply port: the asker cancelling or changing an alert it sent (CFUserNotificationCancel, …Update).
        if (message->msgh_id & (1 << 3) && waitingAlerts[token]) {
            mach_port_deallocate(mach_task_self(), waitingAlerts[token].unsignedIntValue);
            [waitingAlerts removeObjectForKey:token];
            [(HomeScreen *)UIApplication.sharedApplication.delegate withdrawAlert:token];
            Say(@"alert withdrawn", @{@"token": token});
        }
    } else if (![alert isKindOfClass:NSDictionary.class] || waitingAlerts[token]) {
        // Nothing to show, or the token of an alert that waits already, whose reply right this one's would take the place
        // of: the alert is not shown and its reply right is destroyed below, which the asker's port hears of from the
        // kernel, instead of a right that nothing would ever answer or free.
        Say(@"alert refused", @{@"token": token, @"why": [alert isKindOfClass:NSDictionary.class] ? @"an alert with that token waits" : @"no alert in it"});
    } else {
        waitingAlerts[token] = @(reply);
        kept = YES;
        [(HomeScreen *)UIApplication.sharedApplication.delegate showAlert:alert token:token];
    }
    // The rights the message brought and nothing keeps: its reply right where it was not kept, and any a message that is
    // not CoreFoundation's carried. The port it came in on is not among them.
    if (!kept) mach_msg_destroy(message);
    free(message);
}

static void ServeAlerts(void) {
    if (!getenv("HOMESCREEN_ALERTS") && !getenv("HOMESCREEN_NOTIFICATION_ANSWER")) return;
    mach_port_t port = MACH_PORT_NULL;
    kern_return_t checked = bootstrap_check_in(bootstrap_port, "com.apple.SBUserNotification", &port);
    Say(@"alerts served", @{@"checkedIn": @(checked), @"mode": @(getenv("HOMESCREEN_ALERTS") ?: "observe"),
                            @"notifications": @(getenv("HOMESCREEN_NOTIFICATION_ANSWER") ?: "observe"), @"waitSeconds": @(AlertWait())});
    if (checked != KERN_SUCCESS) return;
    waitingAlerts = [NSMutableDictionary dictionary];
    static dispatch_source_t source;
    source = dispatch_source_create(DISPATCH_SOURCE_TYPE_MACH_RECV, port, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(source, ^{ ReceiveAlert(port); });
    dispatch_resume(source);
}

// An alert as SpringBoard shows a CFUserNotification in a whole device: UIKit's own alert controller over the app in
// front, with the asker's header and message and its buttons in SpringBoard's order, the alternate, other and default
// button from the top (locationd's "Allow Once", "Allow While Using App", "Don't Allow"), each with the accessibility
// identifier the asker gave it (kTCCServicePhotos-allow-button). One at a time; the others wait their turn. A tap
// answers with that button. When the alert's mode answers it, and nobody has tapped within the wait, this process
// answers with the button the mode says, and the alert goes away as after a tap (TODO T41, since 6 December:
// shown first, then answered). Not shown: the picture above the header (SBUserNotificationHeaderImagePath) and
// the extension's view inside the alert (the photos or the map), which SpringBoard hosts.
- (void)showAlert:(NSDictionary *)alert token:(NSNumber *)token {
    if (!_alertQueue) _alertQueue = [NSMutableArray array];
    [_alertQueue addObject:@[token, alert]];
    [self showNextAlert];
}

- (void)showNextAlert {
    if (_shownAlert || !_alertQueue.count) return;
    // tccd asks its next question as soon as the last is answered, while that alert is still on its way off; UIKit does
    // not present during a transition, and the next alert stayed unseen (alerts-look-1). So it waits for the screen to
    // settle.
    UIViewController *top = _window.rootViewController;
    while (top.presentedViewController) top = top.presentedViewController;
    if (top.isBeingDismissed || top.isBeingPresented) {
        __weak HomeScreen *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [weakSelf showNextAlert]; });
        return;
    }
    NSNumber *token = _alertQueue.firstObject[0];
    NSDictionary *alert = _alertQueue.firstObject[1];
    [_alertQueue removeObjectAtIndex:0];
    if (!waitingAlerts[token]) return [self showNextAlert];        // withdrawn or answered while it waited
    NSString *header = [alert[@"AlertHeader"] isKindOfClass:NSString.class] ? alert[@"AlertHeader"] : nil;
    NSString *message = [alert[@"AlertMessage"] isKindOfClass:NSString.class] ? alert[@"AlertMessage"] : nil;
    UIAlertController *shown = [UIAlertController alertControllerWithTitle:header message:message preferredStyle:UIAlertControllerStyleAlert];
    NSArray *places = @[@"Default", @"Alternate", @"Other"];
    NSMutableArray *titles = [NSMutableArray array];
    __weak HomeScreen *weakSelf = self;
    for (NSNumber *place in @[@1, @2, @0]) {
        NSString *title = alert[[places[place.intValue] stringByAppendingString:@"ButtonTitle"]];
        if (![title isKindOfClass:NSString.class]) continue;
        UIAlertAction *action = [UIAlertAction actionWithTitle:title style:UIAlertActionStyleDefault handler:^(UIAlertAction *tapped) {
            [weakSelf answerAlert:token place:place.intValue by:@"a tap"];
            [weakSelf showNextAlert];
        }];
        NSString *identifier = alert[[places[place.intValue] stringByAppendingString:@"ButtonAccessibilityIdentifier"]];
        if ([identifier isKindOfClass:NSString.class]) action.accessibilityIdentifier = identifier;
        [shown addAction:action];
        [titles addObject:title];
    }
    if (!shown.actions.count) {                      // an alert that names no button has one, OK, the default
        [shown addAction:[UIAlertAction actionWithTitle:NSLocalizedStringFromTableInBundle(@"OK", @"Localizable", [NSBundle bundleForClass:UIApplication.class], nil)
                                                  style:UIAlertActionStyleDefault handler:^(UIAlertAction *tapped) {
            [weakSelf answerAlert:token place:0 by:@"a tap"];
            [weakSelf showNextAlert];
        }]];
    }
    if ([alert[@"AlertAccessibilityIdentifier"] isKindOfClass:NSString.class]) shown.view.accessibilityIdentifier = alert[@"AlertAccessibilityIdentifier"];
    _shownAlert = token;
    _shownController = shown;
    [top presentViewController:shown animated:YES completion:^{ Say(@"alert on the screen", @{@"token": token}); }];
    const char *mode = AlertMode(alert);
    NSNumber *answer = AlertAnswer(alert, mode);
    Say(@"alert shown", @{@"token": token, @"source": alert[@"AlertSource"] ?: @"", @"header": header ?: @"", @"buttons": titles,
                          @"answeredAfter": answer ? @(AlertWait()) : @"a tap only", @"mode": @(mode)});
    if (!answer) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(AlertWait() * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        HomeScreen *strongSelf = weakSelf;
        if (!strongSelf || ![strongSelf->_shownAlert isEqual:token] || !waitingAlerts[token]) return;
        [strongSelf answerAlert:token place:answer.intValue by:[NSString stringWithFormat:@"nobody in %g s; %s", AlertWait(), mode]];
        [shown dismissViewControllerAnimated:YES completion:^{ [weakSelf showNextAlert]; }];
    });
}

- (void)answerAlert:(NSNumber *)token place:(int)place by:(NSString *)who {
    if ([_shownAlert isEqual:token]) {
        _shownAlert = nil;
        _shownController = nil;
    }
    NSNumber *reply = waitingAlerts[token];
    if (!reply) return;
    [waitingAlerts removeObjectForKey:token];
    kern_return_t sent = AnswerAlert(reply.unsignedIntValue, place);
    Say(@"alert answered", @{@"token": token, @"button": @(place), @"by": who});
    if (sent != MACH_MSG_SUCCESS) Say(@"alert answer not delivered", @{@"token": token, @"error": @(sent)});
}

- (void)withdrawAlert:(NSNumber *)token {
    if (![_shownAlert isEqual:token]) return;
    UIAlertController *shown = _shownController;
    _shownAlert = nil;
    _shownController = nil;
    __weak HomeScreen *weakSelf = self;
    [shown dismissViewControllerAnimated:YES completion:^{ [weakSelf showNextAlert]; }];
}

// A remote alert's scene, as SpringBoard shows one: the definition's process is started if it does not run, and once
// FrontBoard has it, it gets a scene of SpringBoardUIServices' remote-alert kind whose host component carries the
// asker's configuration and activation, over everything on the screen (hostRemoteAlert:handleID:).
- (void)presentRemoteAlert:(NSString *)handleID handle:(NSMutableDictionary *)handle {
    @try {
        id definition = handle[@"definition"];
        id identity = [definition respondsToSelector:@selector(sceneProvidingProcess)] ? [definition sceneProvidingProcess] : nil;
        NSString *bundle = [identity respondsToSelector:@selector(embeddedApplicationIdentifier)] ? [identity embeddedApplicationIdentifier] : nil;
        if (!bundle && [definition respondsToSelector:@selector(serviceName)]) bundle = [definition serviceName];
        if (!identity && bundle) identity = [NSClassFromString(@"RBSProcessIdentity") identityForEmbeddedApplicationIdentifier:bundle];
        if (!_remoteAlerts) _remoteAlerts = [NSMutableDictionary dictionary];
        if (!_remoteAlertWanted) _remoteAlertWanted = [NSMutableDictionary dictionary];
        _remoteAlerts[handleID] = [@{@"handle": handle, @"bundle": bundle ?: @""} mutableCopy];
        Say(@"remote alert to show", @{@"handle": handleID, @"bundle": bundle ?: @"?", @"identity": Short(identity)});
        if (!bundle) return;
        NSObject *manager = [NSClassFromString(@"FBProcessManager") sharedInstance];
        NSArray *running = [manager applicationProcessesForBundleIdentifier:bundle];
        if (running.count) return [self hostRemoteAlert:running.lastObject handleID:handleID];
        _remoteAlertWanted[bundle] = handleID;
        [manager launchProcessWithContext:[[NSClassFromString(@"FBMutableProcessExecutionContext") alloc] initWithIdentity:identity]];
    } @catch (NSException *exception) {
        Say(@"remote alert raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

- (void)hostRemoteAlert:(NSObject *)process handleID:(NSString *)handleID {
    NSMutableDictionary *shown = _remoteAlerts[handleID];
    NSMutableDictionary *handle = shown[@"handle"];
    if (!shown || shown[@"scene"]) return;
    @try {
        NSNumber *key = @([process pid]);
        NSObject *definition = [NSClassFromString(@"FBSMutableSceneDefinition") definition];
        [definition setIdentity:[NSClassFromString(@"FBSSceneIdentity") identityForIdentifier:[@"attrapp-remote-alert-" stringByAppendingString:handleID]]];
        [definition setClientIdentity:[NSClassFromString(@"FBSSceneClientIdentity") identityForProcessIdentity:[process identity]]];
        [definition setSpecification:[NSClassFromString(@"SBSUIRemoteAlertSceneSpecification") specification]];
        // Made, given its parameters and then activated, as FrontBoard's newer way has it: a scene made with its
        // parameters is active at once, before the host component has handed over what the asker sent, and
        // ContactsUI's prompt stops when it finds no BundleRequestingSecondaryPrompt then (remote-alert-4).
        NSObject *scene = [[NSClassFromString(@"FBSceneManager") sharedInstance] createSceneWithDefinition:definition];
        if (!scene) return Say(@"remote alert scene not made", @{@"handle": handleID});
        [scene configureParameters:^(id parameters) {
            [parameters updateSettingsWithBlock:^(NSObject *settings) { [self describeScreenIn:settings for:key foreground:YES]; }];
        }];
        id component = [scene componentForExtension:NSClassFromString(@"SBSUIRemoteAlertSceneExtension")
                                            ofClass:NSClassFromString(@"SBSUIRemoteAlertSceneHostComponent")];
        id remote = handle[@"definition"], configuration = handle[@"configuration"], activation = handle[@"activation"];
        RemoteAlertScene *delegate = [RemoteAlertScene new];
        delegate.handleID = handleID;
        if ([remote respondsToSelector:@selector(configurationIdentifier)]) [component setConfigurationIdentifier:[remote configurationIdentifier]];
        if (configuration != NSNull.null) [component setConfigurationContext:configuration];
        if (activation != NSNull.null) [component setActivationContext:activation];
        [component setDelegate:(id)delegate];
        // FrontBoard activates a scene of this kind as it makes it, and stops the process that activates it again
        // ("legacy scenes can only ever be activated once", remote-alert-3).
        if (![scene isActive]) [scene activateWithTransitionContext:nil];
        NSObject *presenter = [[scene uiPresentationManager] createPresenterWithIdentifier:@"attrapp-remote-alert"];
        [presenter activate];
        UIView *root = _window.rootViewController.view;
        UIView *hosted = [presenter presentationView];
        hosted.frame = root.bounds;
        hosted.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [root addSubview:hosted];                    // over the app in front and its status bar
        [shown addEntriesFromDictionary:@{@"scene": scene, @"presenter": presenter, @"view": hosted, @"delegate": delegate, @"pid": key}];
        Say(@"remote alert shown", @{@"handle": handleID, @"scene": Short(scene), @"component": Short(component), @"active": @([scene isActive])});
        [remoteAlerts tell:handleID that:@"activated"];
        [self answerRemoteAlertLater:handleID activation:activation];
    } @catch (NSException *exception) {
        Say(@"remote alert scene raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

// Contacts' second question, answered when nobody has chosen within the wait, as the alerts are (HOMESCREEN_ALERTS
// `allow` or `deny`): the access a tap on "Share All" or "Don't Allow" would give is given through TCC, as
// `simctl privacy grant` gives it, and the prompt goes away; tccd then reads the answer and gives it to the app.
// ContactsUI's prompt writes the answer itself when it is tapped, and then nothing is left to do here.
- (void)answerRemoteAlertLater:(NSString *)handleID activation:(id)activation {
    const char *mode = getenv("HOMESCREEN_ALERTS");
    BOOL allow = mode && !strcmp(mode, "allow"), deny = mode && !strcmp(mode, "deny");
    NSDictionary *info = [activation respondsToSelector:@selector(userInfo)] ? [activation userInfo] : nil;
    NSString *bundle = [info isKindOfClass:NSDictionary.class] ? info[@"BundleRequestingSecondaryPrompt"] : nil;
    if ((!allow && !deny) || ![bundle isKindOfClass:NSString.class]) return;
    // Somebody choosing contacts one by one has the answer, and full access given in the middle of it would undo the
    // choice (review of 6 December). Two signs of somebody: backboardd's time of the last touch or button, which a
    // person's at the Simulator's window may move (not tried) and XCTest's taps do not (review-empty-3), and what the
    // prompt's scene has asked of its host since (RemoteAlertScene's inUse), which XCTest's taps do.
    static double (*lastUserEvent)(void);
    static dispatch_once_t once;
    dispatch_once(&once, ^{ lastUserEvent = (double (*)(void))dlsym(RTLD_DEFAULT, "BKSHIDServicesLastUserEventTime"); });
    double shownAt = lastUserEvent ? lastUserEvent() : 0;
    __weak HomeScreen *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(AlertWait() * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        HomeScreen *strongSelf = weakSelf;
        if (!strongSelf || !strongSelf->_remoteAlerts[handleID]) return;
        double now = lastUserEvent ? lastUserEvent() : 0;
        BOOL inUse = [strongSelf->_remoteAlerts[handleID][@"delegate"] inUse];
        if (!lastUserEvent || now != shownAt || inUse) {
            Say(@"remote alert left to whoever touched it", @{@"handle": handleID, @"touched": @(now != shownAt), @"inUse": @(inUse),
                                                               @"known": @(lastUserEvent != NULL)});
            return;
        }
        // With kTCCSetNoKill, as ContactsUI's prompt sets it (tcc_message_options_set_nokill_policy): a change of an
        // app's access otherwise ends the app, and the app that asked was gone with its answer (remote-alert-6).
        dlopen("/System/Library/PrivateFrameworks/TCC.framework/TCC", RTLD_NOW);
        Boolean (*set)(CFStringRef, CFStringRef, Boolean, CFDictionaryRef) =
            (Boolean (*)(CFStringRef, CFStringRef, Boolean, CFDictionaryRef))dlsym(RTLD_DEFAULT, "TCCAccessSetForBundleIdWithOptions");
        CFStringRef *noKill = (CFStringRef *)dlsym(RTLD_DEFAULT, "kTCCSetNoKill");
        NSDictionary *options = noKill ? @{(__bridge NSString *)*noKill: @YES} : @{};
        Boolean given = set ? set(CFSTR("kTCCServiceAddressBook"), (__bridge CFStringRef)bundle, allow, (__bridge CFDictionaryRef)options) : false;
        Say(@"remote alert answered", @{@"handle": handleID, @"app": bundle, @"by": [NSString stringWithFormat:@"nobody in %g s; %s", AlertWait(), mode],
                                         @"accessSet": @(given), @"noKill": @(noKill != NULL)});
        [strongSelf dismissRemoteAlert:handleID];
    });
}

- (void)dismissRemoteAlert:(NSString *)handleID {
    NSMutableDictionary *shown = handleID ? _remoteAlerts[handleID] : nil;
    if (!shown) return;
    [_remoteAlerts removeObjectForKey:handleID];
    [shown[@"view"] removeFromSuperview];
    if ([shown[@"presenter"] respondsToSelector:@selector(invalidate)]) [shown[@"presenter"] invalidate];
    if ([shown[@"scene"] respondsToSelector:@selector(invalidate)]) [shown[@"scene"] invalidate];
    Say(@"remote alert gone", @{@"handle": handleID});
    [remoteAlerts tell:handleID that:@"deactivated"];
    [remoteAlerts tell:handleID that:@"invalidated"];
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    UIScreen *screen = UIScreen.mainScreen;
    Say(@"application launched", @{@"class": NSStringFromClass(application.class), @"screen": NSStringFromCGRect(screen.bounds), @"scale": @(screen.scale)});
    StartKeyboardArbiter();
    StartNotificationServer();
    EndIdleDaemons();
    WatchInstalls();
    ServeAlerts();
    if (getenv("HOMESCREEN_ALERTS")) {
        remoteAlerts = [RemoteAlerts new];
        [remoteAlerts serve];
    }
    TakePhysicalButtons();
    SeedVolume();
    _scenes = [NSMutableDictionary dictionary];
    _presenters = [NSMutableDictionary dictionary];
    _holders = [NSMutableDictionary dictionary];
    _bars = [NSMutableDictionary dictionary];
    _surfaces = [NSMutableDictionary dictionary];
    _streams = [NSMutableDictionary dictionary];
    _order = [NSMutableArray array];
    _bundles = [NSMutableDictionary dictionary];
    _expected = [NSMutableDictionary dictionary];
    _background = [NSMutableSet set];
    _opened = [NSMutableSet set];
    _alertQueue = [NSMutableArray array];
    // The window a home-screen process puts straight onto a display, UIKit's own class for it; and the window of the
    // home screen, which that one shows (ShowWindowOnDisplay).
    _display = [[NSClassFromString(@"UIRootSceneWindow") alloc] initWithDisplayConfiguration:[screen displayConfiguration]];
    _display.rootViewController = [UIViewController new];
    _display.hidden = NO;
    _window = [[UIWindow alloc] initWithWindowScene:_display.windowScene];
    _window.rootViewController = [Home new];
    _window.hidden = NO;
    ShowWindowOnDisplay(_window, _display);
    WatchIslandSuppression(_display);
    [self followDeviceStyle];
    NSUInteger (*currentType)(void) = dlsym(RTLD_DEFAULT, "SBHScreenTypeForCurrentDevice");
    Say(@"root window", @{@"class": NSStringFromClass(_display.class), @"homeWindow": NSStringFromClass(_window.class), @"megabytes": @(Megabytes()),
                          @"screenTypeNow": currentType ? @(currentType()) : @-1});
    statusBar = MakeStatusBar(_window.rootViewController.view.bounds);
    // A second bar at the back of the page, under every app, so that the home screen can be pictured while an app is
    // in front and the bar above is hidden (homePictureAt:); it keeps the time with the others.
    homeBar = MakeStatusBar(_window.rootViewController.view.bounds);
    if (homeBar) {
        homeBar.hidden = YES;                        // until an app is in front (HomeScreenInFront)
        [_window.rootViewController.view insertSubview:homeBar atIndex:0];
        GiveStatusBarData(homeBar, NO);
    }
    if (statusBar) {
        [_window.rootViewController.view addSubview:statusBar];
        KeepTime();
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self say:@"status bar later" ofStatusBar:statusBar]; });
    }
    NSObject *processes = [NSClassFromString(@"FBProcessManager") sharedInstance];
    [processes addObserver:self];
    for (NSObject *process in [processes allProcesses]) {
        Say(@"process known at launch", Short(process));
        if (![process isCurrentProcess]) [[Life shared] watch:process];
    }
    [self takeOpenRequests];
    [NSFileManager.defaultManager createDirectoryAtPath:InsertFolder() withIntermediateDirectories:YES attributes:nil error:NULL];
    const char *requests = getenv("HOMESCREEN_CONTROL");
    if (requests) Listen(requests, ^(NSDictionary *request, void (^reply)(NSDictionary *)) { reply([self answer:request]); });
    double heavy = getenv("HOMESCREEN_HEAVY") ? atof(getenv("HOMESCREEN_HEAVY")) : 0;
    if (heavy > 0) [self endAppsHeavierThan:heavy];
    RouteSystemButtons(_display);
    // A banner that cannot be made must not take the home screen with it: an exception here ended the process at every
    // start (notif-empty-1).
    @try {
        if (getenv("HOMESCREEN_NOTIFICATIONS")) _banners = [[Banners alloc] initWithHome:_window.rootViewController];
    } @catch (NSException *exception) {
        Say(@"banners failed", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
    if (getenv("HOMESCREEN_LIBRARY")) {
        NSDictionary *loaded = LoadLibrary(@(getenv("HOMESCREEN_LIBRARY")), _window.rootViewController);
        if (loaded[@"error"]) Say(@"library not loaded", loaded);
    }
    return YES;
}

// The device's appearance, followed as SpringBoard follows it: UIKit's arbiter (DeviceStyle) posts
// UIUserInterfaceStyleArbiterStyleChangedNotification in this process when it has decided anew, and SpringBoard's
// SBDefaultUserInterfaceStyleProvider observes the same. Without the arbiter the setting as it was read at the start
// stays.
- (void)followDeviceStyle {
    @try {
        styleArbiter = [NSClassFromString(@"UIUserInterfaceStyleArbiter") sharedInstance];
    } @catch (NSException *exception) {
        Say(@"appearance", [NSString stringWithFormat:@"UIKit's arbiter was not made: %@: %@", exception.name, exception.reason]);
    }
    void **changed = dlsym(RTLD_DEFAULT, "UIUserInterfaceStyleArbiterStyleChangedNotification");      // an NSString constant of UIKit
    if (styleArbiter && changed)
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(deviceStyleChanged:) name:(__bridge NSString *)*changed object:styleArbiter];
    [self applyDeviceStyle:@"start"];
}

- (void)deviceStyleChanged:(NSNotification *)notification {
    [self applyDeviceStyle:@"changed"];
}

// The device's appearance told where SpringBoard tells it: to the home screen's own windows, which SpringBoard's trait
// arbitration gives it; to every app's scene (SBUserInterfaceStyleSceneUpdater), but an app's that the Mac gave an
// appearance of its own (the request "appearance", which the shared route makes for every app of a device it serves);
// and to the apps started from now on, in what they are told they start on. What the arbiter told the other processes
// of the device is said with it.
- (void)applyDeviceStyle:(NSString *)why {
    NSUInteger style = DeviceStyle();
    UIWindowScene *windows = _display.windowScene;
    if ([windows respondsToSelector:@selector(traitOverrides)]) windows.traitOverrides.userInterfaceStyle = style;
    else for (UIWindow *window in @[_display, _window]) window.overrideUserInterfaceStyle = style;
    NSMutableArray *told = [NSMutableArray array];
    for (NSNumber *key in _scenes.allKeys) {
        NSObject *scene = _scenes[key];
        if (_expected[ProgramOf(key.intValue) ?: @""] || ![scene respondsToSelector:@selector(updateSettingsWithBlock:)]) continue;
        [scene updateSettingsWithBlock:^(NSObject *settings) { [settings setUserInterfaceStyle:style]; }];
        [told addObject:key];
    }
    if (launchDisplay) {
        [launchDisplay setUserInterfaceStyle:style];
        [[NSClassFromString(@"UISApplicationSupportService") sharedInstance] setDefaultContext:MakeLaunchContext()];
    }
    int token;
    uint64_t published = 0;
    if (notify_register_check("com.apple.UIKit.SystemUIServiceUserInterfaceStyleNotification", &token) == NOTIFY_STATUS_OK) {
        notify_get_state(token, &published);
        notify_cancel(token);
    }
    Say(@"appearance", @{@"why": why, @"style": style == UIUserInterfaceStyleDark ? @"dark" : @"light", @"arbiter": styleArbiter ? Short(styleArbiter) : @"none",
                         @"published": @(published), @"scenesTold": told});
}

// Opening an application. `simctl launch`, xcodebuild and Xcode's test daemon do not start an app themselves:
// they ask the device's home-screen process to open it by its bundle identifier, on FrontBoard's open-application
// service. FrontBoard takes the request in this process and hands it to its system service's delegate, which in
// a whole Simulator is SpringBoard's workspace; with no delegate it answers "No delegate exists to handle open
// application requests". Here the app is started the way FrontBoard starts any process, through RunningBoard,
// with the arguments and the environment the request carries (a test's are how its bundle gets into the app).
// When the process is there it gets its scene like every other (host:).
- (void)takeOpenRequests {
    NSObject *service = [NSClassFromString(@"FBSystemService") sharedInstance];
    if (![service respondsToSelector:@selector(setDelegate:)]) {
        Say(@"open requests", @"FrontBoard has no system service that takes a delegate");
        return;
    }
    [service setDelegate:self];
    Say(@"open requests", @{@"service": Short(service)});
}

// What FrontBoard asks its delegate for is not in any header: each question is said once, with the answer. It may ask
// on any queue, so the questions said so far are kept under a lock.
- (BOOL)respondsToSelector:(SEL)selector {
    BOOL answer = [super respondsToSelector:selector];
    if (!strncmp(sel_getName(selector), "systemService", 13)) {
        static NSMutableSet *asked;
        static dispatch_once_t once;
        dispatch_once(&once, ^{ asked = [NSMutableSet set]; });
        NSString *name = NSStringFromSelector(selector);
        BOOL first;
        @synchronized (asked) {
            first = ![asked containsObject:name];
            if (first) [asked addObject:name];
        }
        if (first) Say(@"system service asks", @{@"selector": name, @"answered": @(answer)});
    }
    return answer;
}

// A value of the request's options by the end of its key, at the top or in a dictionary inside: FrontBoard's
// keys are "__Environment", "__Arguments" and the like under "__DebugOptions", and none of them is in a header.
static id Option(NSDictionary *options, NSString *ending) {
    for (NSString *key in options) if ([key isKindOfClass:NSString.class] && [key hasSuffix:ending]) return options[key];
    for (id value in options.allValues) {
        id found = [value isKindOfClass:NSDictionary.class] ? Option(value, ending) : nil;
        if (found) return found;
    }
    return nil;
}

// The device's folder of libraries that go into every app opened here: Library/attrapp/insert under its data folder.
// A stand-in that needs no host on the Mac puts its library there when it is asked for in this device (`attrapp
// network DEVICE on`, TODO T48), and the apps opened from then on have it. The folder is made at the start, which is
// how a tool knows that this device's home screen reads it.
static NSString *InsertFolder(void) {
    const char *data = getenv("SIMULATOR_SHARED_RESOURCES_DIRECTORY");
    return [data && *data ? @(data) : NSHomeDirectory() stringByAppendingPathComponent:@"Library/attrapp/insert"];
}

// An app's environment with attrapp's stand-ins for what no Simulator has. Where this process's job says so, its
// Bluetooth (TODO T36) and its camera (T42): each library (HOMESCREEN_BLUETOOTH_LIBRARY, HOMESCREEN_CAMERA_LIBRARY) goes
// into every app opened here, before any the request names, and ATTRAPP_BLUETOOTH or ATTRAPP_CAMERA tells it where its
// host is (HOMESCREEN_BLUETOOTH, HOMESCREEN_CAMERA, host:port) unless the request says so itself. And every library in
// the device's folder of them, by name. An app opened by XCTest for its UI tests is opened here too, so its tests meet
// the same peripherals, see the same pictures and are answered by the same rules.
static NSDictionary *WithStandIns(NSDictionary *environment) {
    NSMutableDictionary *with = [environment isKindOfClass:NSDictionary.class] ? environment.mutableCopy : [NSMutableDictionary dictionary];
    NSMutableArray<NSString *> *libraries = [NSMutableArray array];
    for (NSArray<NSString *> *standIn in @[@[@"HOMESCREEN_BLUETOOTH", @"ATTRAPP_BLUETOOTH"], @[@"HOMESCREEN_CAMERA", @"ATTRAPP_CAMERA"]]) {
        const char *host = getenv(standIn[0].UTF8String), *library = getenv([standIn[0] stringByAppendingString:@"_LIBRARY"].UTF8String);
        if (!host || !library) continue;
        [libraries insertObject:@(library) atIndex:0];
        if (!with[standIn[1]]) with[standIn[1]] = @(host);
    }
    NSString *folder = InsertFolder();
    NSArray<NSString *> *names = [[NSFileManager.defaultManager contentsOfDirectoryAtPath:folder error:NULL] sortedArrayUsingSelector:@selector(compare:)];
    for (NSString *name in names) {
        // A link to a build that is gone would keep every app from starting.
        NSString *library = [folder stringByAppendingPathComponent:name];
        if ([name.pathExtension isEqual:@"dylib"] && [NSFileManager.defaultManager isReadableFileAtPath:library]) [libraries addObject:library];
    }
    NSString *inserted = with[@"DYLD_INSERT_LIBRARIES"];
    if (inserted.length) [libraries addObject:inserted];
    if (libraries.count) with[@"DYLD_INSERT_LIBRARIES"] = [libraries componentsJoinedByString:@":"];
    return with.count || [environment isKindOfClass:NSDictionary.class] ? with : environment;
}

// The types a block takes, as the compiler wrote them into it; FrontBoard's completion is such a block.
static NSString *TypesOf(id block) {
    struct Literal { void *isa; int flags; int reserved; void *invoke; struct { unsigned long reserved, size; void *rest[3]; } *descriptor; } *literal = (__bridge void *)block;
    if (!literal || !(literal->flags & (1 << 30))) return @"?";
    return @((const char *)literal->descriptor->rest[literal->flags & (1 << 25) ? 2 : 0]);
}

// What an open request asks, as it is written down: its options' names, numbers and switches, the names of the
// environment's variables and how many arguments and actions there are. Never the values an app is started with,
// its environment's or its arguments, which may hold keys and tokens (review of 6 December), nor an action's URL.
static id OptionsSaid(id value) {
    if ([value isKindOfClass:NSNumber.class]) return value;
    if ([value isKindOfClass:NSString.class]) return [NSString stringWithFormat:@"<%lu characters>", (unsigned long)[value length]];
    if ([value isKindOfClass:NSArray.class] || [value isKindOfClass:NSSet.class]) {
        NSMutableArray *kinds = [NSMutableArray array];
        for (id item in value) [kinds addObject:NSStringFromClass([item class])];
        return @{@"count": @([value count]), @"kinds": kinds};
    }
    if (![value isKindOfClass:NSDictionary.class]) return value ? NSStringFromClass([value class]) : NSNull.null;
    NSMutableDictionary *said = [NSMutableDictionary dictionary];
    for (NSString *name in value) {
        id item = value[name];
        if ([name isEqual:@"__Environment"] && [item isKindOfClass:NSDictionary.class])
            said[name] = [[item allKeys] sortedArrayUsingSelector:@selector(compare:)];
        else
            said[name] = OptionsSaid(item);
    }
    return said;
}

- (void)systemService:(NSObject *)service handleOpenApplicationRequest:(NSObject *)request withCompletion:(void (^)(NSError *))given {
    // FrontBoard's block is on its stack: kept by a copy, or it is gone when the answer is ready.
    void (^completion)(NSError *) = [given copy];
    NSString *bundle = [request bundleIdentifier];
    NSDictionary *options = [[request options] dictionary] ?: @{};
    Say(@"open request", @{@"bundle": bundle ?: @"?", @"options": OptionsSaid(options), @"client": Short([request clientProcess]),
                           @"trusted": @([request isTrusted]), @"completionTakes": TypesOf(completion)});
    void (^answer)(NSString *) = ^(NSString *wrong) {
        NSError *error = wrong ? [NSError errorWithDomain:@"dev.scratch.simulacrum.homescreen" code:1 userInfo:@{NSLocalizedDescriptionKey: wrong}] : nil;
        Say(@"open answered", @{@"bundle": bundle ?: @"?", @"error": wrong ?: @"none"});
        if (completion) completion(error);
    };
    @try {
        NSObject *identity = [NSClassFromString(@"RBSProcessIdentity") identityForEmbeddedApplicationIdentifier:bundle];
        NSObject *context = [[NSClassFromString(@"FBMutableProcessExecutionContext") alloc] initWithIdentity:identity];
        NSDictionary *environment = WithStandIns(Option(options, @"Environment"));
        NSArray *arguments = Option(options, @"Arguments");
        NSString *output = Option(options, @"StandardOutPath"), *errors = Option(options, @"StandardErrorPath");
        if ([environment isKindOfClass:NSDictionary.class]) [context setEnvironment:environment];
        if ([arguments isKindOfClass:NSArray.class]) [context setArguments:arguments];
        if ([output isKindOfClass:NSString.class]) [context setStandardOutputURL:[NSURL fileURLWithPath:output]];
        if ([errors isKindOfClass:NSString.class]) [context setStandardErrorURL:[NSURL fileURLWithPath:errors]];
        if ([Option(options, @"WaitForDebugger") boolValue]) [context setWaitForDebugger:YES];
        NSObject *manager = [NSClassFromString(@"FBProcessManager") sharedInstance];
        // A request that waits for a debugger is for a new process: Xcode's run, and XCTest's launch of a test's runner
        // and of the app it tests, whose bundle gets into the app by the environment. Each ends the app itself first; one
        // still going then is ended here, or it would be brought forward with what it had been told. Any other request
        // brings an app that runs forward as it is, as SpringBoard does, with whatever debug options it carries:
        // `simctl launch` sends the caller's TERM at least, and every launch of an app in the background ended it and
        // started it cold (lifecycle-empty-1, where SpringBoard resumed the same process in lifecycle-slim-1; TODO T76).
        // XCTest's activate() sends empty ones (sysprobe-empty-9: a new process lost what the app had been told).
        // FrontBoard's options have no key for ending a running app: `simctl launch --terminate-running-process` ends
        // it before it asks.
        NSArray *running = [manager applicationProcessesForBundleIdentifier:bundle];
        // The actions for the app's scene: those the request carries, and a URL it asks the app to open, which comes as
        // its payload (simctl openurl, XCTest's open(_:)) and which SpringBoard hands the scene as an action to open it.
        // The app's scene(_:openURLContexts:), or SwiftUI's onOpenURL, then gets it; it went nowhere before (review of
        // 6 December, review-empty-1: "__PayloadURL", no "__Actions").
        NSMutableArray *actions = [NSMutableArray array];
        id carried = Option(options, @"__Actions");
        if ([carried isKindOfClass:NSArray.class] || [carried isKindOfClass:NSSet.class]) for (id action in carried) [actions addObject:action];
        NSURL *url = Option(options, @"__PayloadURL");
        id open = [url isKindOfClass:NSURL.class] ? [[NSClassFromString(@"UIOpenURLAction") alloc] initWithURL:url] : nil;
        if (open) [actions addObject:open];
        id debugging = options[@"__DebugOptions"];
        BOOL anew = [debugging isKindOfClass:NSDictionary.class] && [Option(debugging, @"WaitForDebugger") boolValue];
        // "__ActivateSuspended": the app is to run without coming onto the screen. Xcode starts a UI test's runner
        // so, and the runner then waits to find itself in the background before it starts the app it tests.
        BOOL background = [options[@"__ActivateSuspended"] boolValue];
        if (bundle) background ? [_background addObject:bundle] : [_background removeObject:bundle];
        if (running.count && !anew) {
            NSNumber *key = @([running.lastObject pid]);
            if ([_order containsObject:key]) [self answer:@{@"ask": @"front", @"pid": key}];
            else if (!background) [self host:running.lastObject];
            [self deliver:actions to:key];
            return answer(nil);
        }
        for (NSObject *process in running) if ([process pid] > 0) kill([process pid], SIGKILL);
        // The request's actions (a URL to open, a notification to show) go to the scene the new process gets, which
        // is not there yet; they were lost before (review of 6 December). Each start keeps its own and none of an
        // earlier one's: a start whose app never came onto the screen leaves its actions to nobody.
        if (bundle) {
            if (!_launchActions) _launchActions = [NSMutableDictionary dictionary];
            _launchActions[bundle] = actions.count ? actions : nil;
            [_opened addObject:bundle];
        }
        [manager launchProcessWithContext:context];
        Say(@"open launched", @{@"bundle": bundle ?: @"?", @"identity": Short(identity), @"endedFirst": @(running.count)});
        // The request is answered when the process runs: whoever asked wants its process identifier next.
        NSSet *before = [NSSet setWithArray:[running valueForKey:@"pid"]];
        __block int waited = 0;
        __block BOOL again = NO;
        __block void (^look)(void) = ^{
            NSArray *now = [manager applicationProcessesForBundleIdentifier:bundle];
            for (NSObject *process in now) {
                if ([process pid] <= 0 || [before containsObject:@([process pid])]) continue;
                Say(@"open runs", @{@"bundle": bundle ?: @"?", @"process": Short(process), @"afterMilliseconds": @(waited * 50)});
                look = nil;
                return answer(nil);
            }
            // FrontBoard makes no new process for an app whose last one has not finished exiting ("Did not create a
            // new process: A process for app<…> already exists"), which is the case when the request comes the moment
            // after the app was killed from outside. Once that process is gone, the launch is asked for again.
            if (!again && running.count && !now.count) {
                again = YES;
                [manager launchProcessWithContext:context];
                Say(@"open launched again", @{@"bundle": bundle ?: @"?", @"afterMilliseconds": @(waited * 50)});
            }
            if (++waited > 400) { look = nil; return answer(@"the application's process did not start in 20 seconds"); }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), look);
        };
        dispatch_async(dispatch_get_main_queue(), look);
    } @catch (NSException *exception) {
        answer([NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

// Telling whoever listens that a process runs. SpringBoard says so for every process whose state changes, as an
// accessibility notification with the process's identifier, and Xcode's test daemon waits for it: a UI test that
// has started its app stays at "Wait for accessibility to load" until the home-screen process has said that the
// app's process is "resumed". The number is the one XCTest's own support library calls
// kAXPidStatusChangedNotification, and the three keys are SpringBoard's, as the daemon's log shows them.
static void SayProcessRuns(int pid, BOOL runs) {
    if (pid <= 0) return;
    UIAccessibilityPostNotification(1021, @{@"pid": @(pid), @"suspended-status": runs ? @"resumed" : @"suspended", @"display-type": @0});
}

// FBProcessManagerObserver. FrontBoard adds a process when it has connected to the workspace service, and tells its
// observers on a queue of its own. What the process itself can say is asked here; where it goes is decided on the main
// queue, whose are the apps asked for (_remoteAlertWanted, _background, _opened, _expected), in the order FrontBoard
// added the processes. Nothing here is answered to FrontBoard.
- (void)processManager:(id)manager didAddProcess:(NSObject *)process {
    Say(@"process added", Short(process));
    if ([process isCurrentProcess]) return;
    [[Life shared] watch:process];
    NSString *program = ProgramOf([process pid]);
    WakeSharingFor([program stringByDeletingLastPathComponent], @"started");
    // Now, and again when it has had time to start: the notification only goes out once accessibility is loaded here.
    for (NSNumber *after in @[@0, @1, @3])
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(after.doubleValue * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if ([[manager allProcesses] containsObject:process]) SayProcessRuns([process pid], YES);
        });
    NSString *bundle = [process respondsToSelector:@selector(bundleIdentifier)] ? [process bundleIdentifier] : nil;
    // The keyboard's process (InputUI) connects like an app when its job is on. It is no app: SpringBoard gives it
    // scenes of the keyboard's own kind, which this does not do yet, and a scene as large as the screen would cover
    // the app that is typed into.
    if (bundle && [bundle isEqual:@"com.apple.InputUI"]) {
        Say(@"process kept off the screen", Short(process));
        return;
    }
    BOOL app = [process isKindOfClass:NSClassFromString(@"FBApplicationProcess")], hidden = app && HiddenApp(bundle);
    dispatch_async(dispatch_get_main_queue(), ^{
        if (bundle && self->_remoteAlertWanted[bundle]) {
            NSString *handleID = self->_remoteAlertWanted[bundle];
            [self->_remoteAlertWanted removeObjectForKey:bundle];
            [self hostRemoteAlert:process handleID:handleID];
            return;
        }
        if (bundle && [self->_background containsObject:bundle]) {
            Say(@"process kept off the screen", Short(process));
            [self hostInBackground:process];
            return;
        }
        // Only an app comes onto the screen, as on a phone. FrontBoard adds every process that connects to it: daemons that
        // use its services (liveactivitiesd, chronod), the extensions chronod starts to learn their widgets, and the
        // system's renderers, hidden apps that FrontBoard starts for a scene another process made (WidgetRenderer_Activities
        // for a Live Activity's host). Each of them was given a scene as large as the screen: the newest covered the app and
        // sent it to the background, and the extensions, being on the screen, stayed (studio-demo-8: 30 of them, 3.5 GB in
        // the device, the News widget's extension in front and Leverans suspended). A hidden app that was asked for comes.
        BOOL asked = bundle && [self->_opened containsObject:bundle];
        // An app the shared route starts is a process FrontBoard knows by no bundle (`simctl spawn`), and the Mac names its
        // program before it starts it (the request "appearance" with a "program"): kept off with the rest, every served
        // app was, and no launch of the shared route came onto the screen (home-picture-1).
        BOOL announced = self->_expected[program ?: @""] != nil;
        if (!announced && (!app || (hidden && !asked))) {
            Say(@"process kept off the screen", @{@"process": Short(process), @"why": @"no app, or a hidden one nobody asked for"});
            return;
        }
        if (bundle) [self->_opened removeObject:bundle];
        [self host:process];
    });
}

// The actions a request to open an app that runs carries, delivered to its scene as SpringBoard delivers them. Apple's
// notification server hands a notification to the app in front so, as a UIWillPresentNotificationAction that the app
// answers with how to present it; with none delivered the server took the answer to be "not at all" (TODO T37).
- (void)deliver:(id)actions to:(NSNumber *)key {
    if (![actions isKindOfClass:NSArray.class] && ![actions isKindOfClass:NSSet.class]) return;
    NSSet *set = [actions isKindOfClass:NSSet.class] ? actions : [NSSet setWithArray:actions];
    NSObject *scene = _scenes[key];
    BOOL sent = scene && set.count && [scene respondsToSelector:@selector(sendActions:)];
    if (sent) [scene sendActions:set];
    Say(@"actions delivered", @{@"pid": key, @"actions": OptionsSaid(set), @"sent": @(sent)});
}

// An app that was asked for without a place on the screen gets a scene all the same, in the background and in no
// view. SpringBoard does so for a UI test's runner: its scene goes to BG-Active, and FrontBoard then holds an
// assertion for the process, "FBWorkspace (BG-Active[40])", until the scene leaves the background. With no scene
// the runner had only the background task it takes at launch, about 30 seconds, and one that was slow to load
// accessibility was ended by RunningBoard before it connected ("Test crashed with signal kill before establishing
// connection"; TODO T35, runner-1, and SpringBoard's own log in runner-slim-1).
- (void)hostInBackground:(NSObject *)process {
    @try {
        NSNumber *key = @([process pid]);
        if (_scenes[key]) return;
        NSObject *definition = [NSClassFromString(@"FBSMutableSceneDefinition") definition];
        [definition setIdentity:[NSClassFromString(@"FBSSceneIdentity") identityForIdentifier:[NSString stringWithFormat:@"attrapp-%@", key]]];
        [definition setClientIdentity:[NSClassFromString(@"FBSSceneClientIdentity") identityForProcessIdentity:[process identity]]];
        [definition setSpecification:[NSClassFromString(@"UIApplicationSceneSpecification") specification]];
        NSObject *parameters = [NSClassFromString(@"FBSMutableSceneParameters") parametersForSpecification:[definition specification]];
        [parameters updateSettingsWithBlock:^(NSObject *settings) { [self describeScreenIn:settings for:key foreground:NO]; }];
        NSObject *scene = [[NSClassFromString(@"FBSceneManager") sharedInstance] createSceneWithDefinition:definition initialParameters:parameters];
        if (scene && ![scene isActive]) [scene activateWithTransitionContext:nil];
        Say(@"scene made in the background", @{@"scene": Short(scene), @"active": @([scene isActive])});
        if (scene) _scenes[key] = scene;
    } @catch (NSException *exception) {
        Say(@"background scene raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}

// The home button: the app in front goes to the background, as under SpringBoard, and the screen shows what is under
// it. Its scene stays, as a scene made in the background does (hostInBackground:), without a view on the screen, so
// that opening the app again brings that scene forward (host:) and the app is told it came back (TODO T41).
- (void)goHome {
    NSNumber *key = _order.lastObject;
    if (!key) return;
    [self sendToBackground:key];
    Say(@"went home", @{@"pid": key, @"inFront": _order.lastObject ?: @"nothing"});
}

// An app's scene to the background: off the screen, and told so, its scene kept for when it comes forward again.
- (void)sendToBackground:(NSNumber *)key {
    NSObject *scene = _scenes[key];
    if ([_presenters[key] respondsToSelector:@selector(invalidate)]) [_presenters[key] invalidate];
    [_holders[key] removeFromSuperview];
    [_holders removeObjectForKey:key];
    [_bars removeObjectForKey:key];
    [_presenters removeObjectForKey:key];
    [_order removeObject:key];
    if ([scene respondsToSelector:@selector(updateSettingsWithBlock:)])
        [scene updateSettingsWithBlock:^(NSObject *settings) { [self describeScreenIn:settings for:key foreground:NO]; }];
    [self focusKeyboardOnFront];
    if (!_order.count) HomeScreenInFront(YES);       // the home screen again
}

- (void)processManager:(id)manager didRemoveProcess:(NSObject *)process {
    Say(@"process removed", Short(process));
    NSNumber *key = @([process pid]);
    [[Life shared] forget:key.intValue];
    // A remote alert's process that is gone takes its alert with it, and the asker is told, as when it ends its scene.
    dispatch_async(dispatch_get_main_queue(), ^{
        for (NSString *handleID in [self->_remoteAlerts.allKeys copy])
            if ([self->_remoteAlerts[handleID][@"pid"] isEqual:key]) [self dismissRemoteAlert:handleID];
    });
    dispatch_async(dispatch_get_main_queue(), ^{ SayProcessRuns(key.intValue, NO); });
    dispatch_async(dispatch_get_main_queue(), ^{
        [self streamOf:key at:0];                    // first: once it returns, no picture of the app is being drawn
        [self->_surfaces removeObjectForKey:key];
        [self->_holders[key] removeFromSuperview];       // the one that was under it shows now
        [self->_holders removeObjectForKey:key];
        [self->_bars removeObjectForKey:key];
        [self->_presenters removeObjectForKey:key];
        [self->_scenes removeObjectForKey:key];
        [self->_bundles removeObjectForKey:key];
        [self->_order removeObject:key];
        [self focusKeyboardOnFront];
        if (!self->_order.count) HomeScreenInFront(YES); // the home screen again
    });
}

// What the Mac may ask. {"ask": "apps"}: which processes have a scene on the screen, from the back to the
// front. {"ask": "front", "pid": N}: put that process's scene on top, with its status bar. Every scene stays
// in the foreground and its app goes on drawing; only the order of the views changes, so the compositor
// shows another app and touches go to it. The answer comes before the screen has changed: the compositor
// draws the new order with its next frame.
// {"ask": "picture", "pid": N, "path": FILE}: a picture of that process's scene as a PNG, wherever it is in
// the order (without a path it is taken and not kept); with "whole": true the picture has the app's status
// bar in it, as a screenshot would.
// {"ask": "stream", "pid": N, "rate": R}: draw that app's whole picture R times a second into one surface and
// say the surface's number, for a process on the Mac to open; with a rate of 0, stop and say how it went.
// {"ask": "appearance", "pid": N, "style": "light" or "dark"}: tell that app's scene the appearance, as
// SpringBoard tells every scene the device's; here each app can have its own, and keeps it when its scene is
// described anew or the device's appearance changes. With "program": PATH in the place of the pid it is for
// the app that will be started from that path, which then starts in it.
// {"ask": "url", "pid": N, "url": TEXT}: hand that app a URL to open, with the action UIKit has for it
// (UIOpenURLAction), sent to its scene as SpringBoard sends one.
// {"ask": "screen", "path": FILE}: the screen as it is shown, a banner included, as a PNG.
// {"ask": "home", "path": FILE}: the home screen with no app on it, the page and its status bar, as a PNG, whatever is in
// front: what a device served from the shared device shows when none of its apps runs.
// {"ask": "stream", "screen": true, "rate": R, "scale": S}: the screen as it is shown, drawn R times a second into one
// surface as an app's stream is, at S times the screen's pixels (0 < S <= 1; 1 when not given); a rate of 0 stops it.
- (NSDictionary *)launchBundle:(NSString *)bundle {
    @try {
        NSObject *manager = [NSClassFromString(@"FBProcessManager") sharedInstance];
        NSArray *running = [manager applicationProcessesForBundleIdentifier:bundle];
        NSObject *existing = running.lastObject;
        if (existing && [existing pid] > 0) {
            [self host:existing];
            return @{@"ok": @YES, @"pid": @([existing pid]), @"resumed": @YES};
        }
        NSObject *identity = [NSClassFromString(@"RBSProcessIdentity") identityForEmbeddedApplicationIdentifier:bundle];
        if (!identity) return @{@"error": [NSString stringWithFormat:@"no identity for %@", bundle]};
        NSObject *context = [[NSClassFromString(@"FBMutableProcessExecutionContext") alloc] initWithIdentity:identity];
        NSMutableDictionary *env = [NSMutableDictionary dictionaryWithDictionary:NSProcessInfo.processInfo.environment];
        for (NSString *k in @[@"XPC_SERVICE_NAME", @"XPC_FLAGS", @"CA_ASSERT_MAIN_THREAD_TRANSACTIONS", @"OS_ACTIVITY_MODE", @"HOMESCREEN_CONTROL", @"HOMESCREEN_ONE_APP", @"HOMESCREEN_PAGE"])
            [env removeObjectForKey:k];
        env[@"SIMUWEB_NSXPC_NIL"] = @"com.apple.iconservices";
        [context setEnvironment:WithStandIns(env)];
        [context setStandardOutputURL:[NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/appout.log"]];
        [context setStandardErrorURL:[NSURL fileURLWithPath:@"/Volumes/SystemRoot/work/apperr.log"]];
        [_opened addObject:bundle];
        [manager launchProcessWithContext:context];
        Say(@"launch asked", @{@"bundle": bundle, @"identity": Short(identity)});
        return @{@"ok": @YES, @"launched": @YES};
    } @catch (NSException *exception) {
        return @{@"error": [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]};
    }
}

- (NSDictionary *)answer:(NSDictionary *)request {
    NSString *ask = request[@"ask"];
    NSNumber *key = request[@"pid"];
    NSNumber *before = _order.lastObject;
    if ([ask isEqual:@"state"]) {
        NSMutableArray *apps = [NSMutableArray array];
        NSObject *front = _order.lastObject;
        for (NSNumber *key in _scenes.allKeys) {
            NSObject *scene = _scenes[key];
            NSArray *layers = nil;
            @try {
                if ([scene respondsToSelector:@selector(layerManager)]) layers = [[[scene layerManager] layers] allObjects];
            } @catch (NSException *exception) {}
            NSNumber *active = [scene respondsToSelector:@selector(isActive)] ? @([scene isActive]) : @NO;
            [apps addObject:@{@"pid": key, @"bundle": _bundles[key] ?: @"", @"front": @([front isEqual:key]),
                              @"presented": @(_holders[key] != nil), @"active": active, @"layers": @(layers.count ?: 0)}];
        }
        return @{@"ok": @YES, @"apps": apps, @"front": front ?: NSNull.null, @"home": @(_order.count == 0)};
    }
    if ([ask isEqual:@"launch"] || [ask isEqual:@"open"]) {
        NSString *bundle = request[@"bundle"];
        NSDictionary *answer = [bundle isKindOfClass:NSString.class] ? [self launchBundle:bundle]
                                                                      : @{@"error": @"a launch takes a \"bundle\""};
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"goHome"] || [ask isEqual:@"background"]) {
        [self goHome];
        NSDictionary *answer = @{@"ok": @YES, @"apps": _order.copy, @"front": (id)_order.lastObject ?: NSNull.null};
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"appearance"]) {
        NSString *style = request[@"style"], *program = request[@"program"];
        NSDictionary *answer;
        if (![style isEqual:@"light"] && ![style isEqual:@"dark"])
            answer = @{@"error": @"an appearance is \"light\" or \"dark\""};
        else if ([program isKindOfClass:NSString.class]) {
            _expected[program] = style;
            answer = @{@"program": program, @"style": style};
        } else if (![key isKindOfClass:NSNumber.class] || !_scenes[key])
            answer = @{@"error": [NSString stringWithFormat:@"no scene of process %@ is on the screen", key], @"apps": _order.copy};
        else if (![_scenes[key] respondsToSelector:@selector(updateSettingsWithBlock:)])
            answer = @{@"error": @"FrontBoard's scene does not take new settings the way this knows"};
        else {
            NSUInteger wanted = [style isEqual:@"dark"] ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
            [_scenes[key] updateSettingsWithBlock:^(NSObject *settings) { [settings setUserInterfaceStyle:wanted]; }];
            NSString *running = ProgramOf(key.intValue);
            if (running) _expected[running] = style;
            answer = @{@"pid": key, @"style": style};
        }
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"url"]) {
        NSString *text = request[@"url"];
        NSURL *url = [text isKindOfClass:NSString.class] ? [NSURL URLWithString:text] : nil;
        NSObject *scene = [key isKindOfClass:NSNumber.class] ? _scenes[key] : nil;
        NSDictionary *answer;
        if (!scene)
            answer = @{@"error": [NSString stringWithFormat:@"no scene of process %@ is on the screen", key], @"apps": _order.copy};
        else if (!url)
            answer = @{@"error": @"that is not a URL"};
        else {
            // UIKit's own action for a URL, which an app's UIKit hands to its scene delegate or to onOpenURL.
            NSObject *action = [(NSObject *)[NSClassFromString(@"UIOpenURLAction") alloc] initWithURL:url];
            if (action && [scene respondsToSelector:@selector(sendActions:)]) {
                [scene sendActions:[NSSet setWithObject:action]];
                answer = @{@"pid": key, @"url": text, @"sent": Short(action)};
            } else {
                answer = @{@"error": @"UIKit and FrontBoard do not send a URL to a scene the way this knows"};
            }
        }
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"library"]) {
        NSString *path = request[@"path"];
        NSDictionary *answer = [path isKindOfClass:NSString.class] ? LoadLibrary(path, _window.rootViewController) : @{@"error": @"a library takes a \"path\""};
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"home"]) {
        NSString *path = request[@"path"];
        return [path isKindOfClass:NSString.class] ? [self homePictureAt:path] : @{@"error": @"a picture of the home screen takes a \"path\""};
    }
    if ([ask isEqual:@"screen"]) {
        NSString *path = request[@"path"];
        return [path isKindOfClass:NSString.class] ? [self screenPictureAt:path] : @{@"error": @"a picture of the screen takes a \"path\""};
    }
    if ([ask isEqual:@"stream"] && [request[@"layer"] isKindOfClass:NSString.class]) {
        NSNumber *rate = request[@"rate"], *scale = request[@"scale"];
        double fraction = [scale isKindOfClass:NSNumber.class] && scale.doubleValue > 0 && scale.doubleValue <= 1 ? scale.doubleValue : 1;
        NSDictionary *answer = [rate isKindOfClass:NSNumber.class] ? [self streamOfLayer:request[@"layer"] at:rate.doubleValue scale:fraction]
                                                                   : @{@"error": @"a stream takes a \"rate\", pictures a second; 0 stops it"};
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"stream"] && [request[@"screen"] boolValue]) {
        NSNumber *rate = request[@"rate"], *scale = request[@"scale"];
        double fraction = [scale isKindOfClass:NSNumber.class] && scale.doubleValue > 0 && scale.doubleValue <= 1 ? scale.doubleValue : 1;
        NSDictionary *answer = [rate isKindOfClass:NSNumber.class] ? [self screenStreamAt:rate.doubleValue scale:fraction]
                                                                   : @{@"error": @"a stream takes a \"rate\", pictures a second; 0 stops it"};
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    }
    if ([ask isEqual:@"front"]) {
        if (![key isKindOfClass:NSNumber.class] || !_holders[key]) {
            Say(@"asked", @{@"request": request, @"refused": @"no scene of that process is on the screen"});
            return @{@"error": [NSString stringWithFormat:@"no scene of process %@ is on the screen", key], @"apps": _order.copy};
        }
        if (![before isEqual:key]) {
            [_order removeObject:key];
            [_order addObject:key];
            [_window.rootViewController.view bringSubviewToFront:_holders[key]];
            [self focusKeyboardOnFront];
        }
    } else if ([ask isEqual:@"picture"] || [ask isEqual:@"stream"]) {
        NSString *path = request[@"path"];
        NSNumber *rate = request[@"rate"];
        NSDictionary *answer;
        if (![key isKindOfClass:NSNumber.class] || !_holders[key])
            answer = @{@"error": [NSString stringWithFormat:@"no scene of process %@ is on the screen", key], @"apps": _order.copy};
        else if ([ask isEqual:@"stream"])
            answer = [rate isKindOfClass:NSNumber.class] ? [self streamOf:key at:rate.doubleValue] : @{@"error": @"a stream takes a \"rate\", pictures a second; 0 stops it"};
        else if ([request[@"whole"] boolValue])
            answer = [path isKindOfClass:NSString.class] ? [self wholePictureOf:key at:path] : @{@"error": @"a whole picture takes a \"path\""};
        else
            answer = [self pictureOf:key at:[path isKindOfClass:NSString.class] ? path : nil];
        Say(@"asked", @{@"request": request, @"answer": answer});
        return answer;
    } else if (![ask isEqual:@"apps"]) {
        if (LibraryAnswer) return LibraryAnswer(request);
        return @{@"error": @"ask for \"apps\" or \"screen\", for \"stream\" with \"screen\": true, or for \"front\", \"picture\", \"stream\", \"appearance\" or \"url\" with a \"pid\""};
    }
    NSDictionary *answer = @{@"apps": _order.copy, @"front": (id)_order.lastObject ?: NSNull.null, @"frontBefore": (id)before ?: NSNull.null};
    Say(@"asked", @{@"request": request, @"answer": answer});
    return answer;
}

// A scene's picture without the screen: FrontBoard's own, the one SpringBoard takes of an app for the app
// switcher. The compositor is handed the scene's layers by their numbers and draws them into a surface
// (CARenderServerCreateSnapshots, with a list of contexts), so the scene does not have to be in front. It is
// the app's scene only: the status bar is the home-screen process's and is not in it.
- (NSDictionary *)pictureOf:(NSNumber *)key at:(NSString *)path {
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    // Nothing of the picture outlives the answer in this process. The helpers on the Mac keep its surface,
    // 12 to 13 MB, for some seconds more (measurements.md).
    @autoreleasepool {
        NSObject *snapshot = [_scenes[key] respondsToSelector:@selector(createSnapshot)] ? [_scenes[key] createSnapshot] : nil;
        [snapshot capture];
        CGImageRef image = [snapshot respondsToSelector:@selector(CGImage)] ? [snapshot CGImage] : NULL;
        if (!image) return @{@"error": @"FrontBoard made no picture of the scene", @"snapshot": Short(snapshot)};
        BOOL written = path && [UIImagePNGRepresentation([UIImage imageWithCGImage:image]) writeToFile:path atomically:YES];
        return @{@"path": path ?: (id)NSNull.null, @"written": @(written), @"width": @(CGImageGetWidth(image)), @"height": @(CGImageGetHeight(image)),
                 @"milliseconds": @(round((CFAbsoluteTimeGetCurrent() - began) * 1000)), @"snapshot": Short(snapshot)};
    }
}

// The same with the app's status bar in it, as a screenshot of the device has it while that app is in front:
// the view that holds the scene and the bar, drawn by the compositor into a surface (DrawLayerInto above).
- (NSDictionary *)wholePictureOf:(NSNumber *)key at:(NSString *)path {
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    UIScreen *screen = UIScreen.mainScreen;
    CALayer *layer = [_holders[key] layer];
    IOSurfaceRef surface = [self surfaceOf:key];
    size_t width = surface ? IOSurfaceGetWidth(surface) : 0, height = surface ? IOSurfaceGetHeight(surface) : 0;
    BOOL drawn = DrawLayerInto(surface, [[layer context] contextId], (uint64_t)(uintptr_t)layer, screen.scale, [screen respondsToSelector:@selector(_name)] ? [screen _name] : nil);
    if (!drawn) return @{@"error": @"the compositor did not draw the app's view"};
    BOOL written = WritePicture(surface, path);
    return @{@"path": path, @"written": @(written), @"width": @(width), @"height": @(height), @"whole": @YES,
             @"milliseconds": @(round((CFAbsoluteTimeGetCurrent() - began) * 1000))};
}

// The screen as it is shown: this process's root view, with the apps' views, their status bars and a banner in it,
// drawn by the compositor into a surface as an app's whole picture is. In milliseconds, where `simctl io screenshot`
// took 12 s at a load average of 100 and a banner had gone before it was taken (TODO T43, studio-demo-1).
- (NSDictionary *)screenPictureAt:(NSString *)path {
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    UIScreen *screen = UIScreen.mainScreen;
    UIView *root = _window.rootViewController.view;
    if (!_screenSurface) {
        CGSize size = root.bounds.size;
        _screenSurface = (__bridge_transfer id)MakeSurface((size_t)lround(size.width * screen.scale), (size_t)lround(size.height * screen.scale));
    }
    IOSurfaceRef surface = (__bridge IOSurfaceRef)_screenSurface;
    BOOL drawn = DrawLayerInto(surface, [[root.layer context] contextId], (uint64_t)(uintptr_t)root.layer, screen.scale,
                               [screen respondsToSelector:@selector(_name)] ? [screen _name] : nil);
    if (!drawn) return @{@"error": @"the compositor did not draw the screen"};
    BOOL written = WritePicture(surface, path);
    return @{@"path": path, @"written": @(written), @"width": @(IOSurfaceGetWidth(surface)), @"height": @(IOSurfaceGetHeight(surface)),
             @"milliseconds": @(round((CFAbsoluteTimeGetCurrent() - began) * 1000))};
}

// The home screen with no app on it, whatever is in front: the page's colour, and the home screen's bar that is shown,
// the one over the page or the one at its back, drawn by the compositor as an app's whole picture is. A device served from the shared device with none of its apps running is
// a home screen, as a Simulator's screenshot of a device whose apps are all closed is; the shared route had answered
// that it had no screen, and the agent went looking (agent-experiment-12).
- (NSDictionary *)homePictureAt:(NSString *)path {
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    UIScreen *screen = UIScreen.mainScreen;
    UIView *page = _window.rootViewController.view;
    double scale = screen.scale;
    size_t width = (size_t)lround(page.bounds.size.width * scale), height = (size_t)lround(page.bounds.size.height * scale);
    UIColor *colour = [(page.backgroundColor ?: UIColor.systemBackgroundColor) resolvedColorWithTraitCollection:page.traitCollection];
    IOSurfaceRef bar = NULL;
    UIView *shown = statusBar && !statusBar.hidden ? statusBar : homeBar;   // a hidden one the compositor does not draw
    if (shown) {
        if (!_homeBarSurface)
            _homeBarSurface = (__bridge_transfer id)MakeSurface((size_t)lround(shown.bounds.size.width * scale), (size_t)lround(shown.bounds.size.height * scale));
        bar = (__bridge IOSurfaceRef)_homeBarSurface;
        // A bar with no size, or no memory for its surface, gives none: an answer that says so, not a process that ends.
        if (!bar) return @{@"error": @"no surface could be made for the home screen's bar"};
        // Cleared first: what the compositor leaves clear of the bar's own layers would otherwise keep the last picture's time.
        if (IOSurfaceLock(bar, 0, NULL) != KERN_SUCCESS) return @{@"error": @"the home screen's bar's surface could not be locked"};
        memset(IOSurfaceGetBaseAddress(bar), 0, IOSurfaceGetBytesPerRow(bar) * IOSurfaceGetHeight(bar));
        IOSurfaceUnlock(bar, 0, NULL);
        if (!DrawLayerInto(bar, [[shown.layer context] contextId], (uint64_t)(uintptr_t)shown.layer, scale,
                           [screen respondsToSelector:@selector(_name)] ? [screen _name] : nil))
            return @{@"error": @"the compositor did not draw the home screen's bar"};
    }
    size_t top = (size_t)lround(shown.frame.origin.y * scale);
    id wallpaper = page.layer.contents;                  // attrapp's background, where the page has one (HOMESCREEN_PAGE)
    BOOL written = WriteHomePicture(bar, top, width, height, colour, (__bridge CGImageRef)wallpaper, path);
    return @{@"path": path, @"written": @(written), @"width": @(width), @"height": @(height), @"bar": @(bar != NULL),
             @"milliseconds": @(round((CFAbsoluteTimeGetCurrent() - began) * 1000))};
}

// The surface an app is drawn into for the Mac, as large as its view in pixels; made when it is first wanted.
- (IOSurfaceRef)surfaceOf:(NSNumber *)key {
    if (!_surfaces[key]) {
        CGSize size = [_holders[key] bounds].size;
        double scale = UIScreen.mainScreen.scale;
        _surfaces[key] = (__bridge_transfer id)MakeSurface((size_t)lround(size.width * scale), (size_t)lround(size.height * scale));
    }
    return (__bridge IOSurfaceRef)_surfaces[key];
}

// Start, change or stop the drawing of an app's whole picture for the Mac. The surface's number is all a
// process on the Mac needs, and it stays the same for as long as the app is there.
- (NSDictionary *)streamOf:(NSNumber *)key at:(double)rate {
    NSDictionary *went = [self stopStream:key];
    if (rate <= 0) return went ?: @{@"stopped": @NO, @"error": @"no stream of that app runs"};
    if (![self surfaceOf:key]) return @{@"error": @"no surface could be made"};
    return [self stream:key of:[_holders[key] layer] into:[self surfaceOf:key] scale:UIScreen.mainScreen.scale rate:rate];
}

// The same for the screen as it is shown: this process's root view, as screenPictureAt: draws it, into a surface of
// its own as large as `fraction` of the screen's pixels, so that a page on the Mac can show the screen as it changes
// without reading 12.6 MB a picture (TODO T43). A layer of the lab's library is streamed the same way (streamOfLayer:).
- (NSDictionary *)screenStreamAt:(double)rate scale:(double)fraction {
    NSDictionary *went = [self stopStream:@"screen"];
    if (rate <= 0) return went ?: @{@"stopped": @NO, @"error": @"no stream of the screen runs"};
    UIView *root = _window.rootViewController.view;
    double scale = UIScreen.mainScreen.scale * fraction;
    size_t width = (size_t)lround(root.bounds.size.width * scale), height = (size_t)lround(root.bounds.size.height * scale);
    IOSurfaceRef surface = (__bridge IOSurfaceRef)_screenStreamSurface;
    if (!surface || IOSurfaceGetWidth(surface) != width || IOSurfaceGetHeight(surface) != height)
        _screenStreamSurface = (__bridge_transfer id)MakeSurface(width, height);
    if (!_screenStreamSurface) return @{@"error": @"no surface could be made"};
    return [self stream:@"screen" of:root.layer into:(__bridge IOSurfaceRef)_screenStreamSurface scale:scale rate:rate];
}

// A layer of the lab's library, as the screen is streamed: a Live Activity or a widget as the system's renderer draws
// it, which the library keeps under the apps (experiments/studio/livehost.m). The stream draws the layer by its number
// and its context's, so a layer that has gone is no longer drawn and nothing else happens. A new size gets a new surface.
- (NSDictionary *)streamOfLayer:(NSString *)name at:(double)rate scale:(double)fraction {
    NSString *key = [@"layer:" stringByAppendingString:name];
    NSDictionary *went = [self stopStream:key];
    if (rate <= 0) return went ?: @{@"stopped": @NO, @"error": @"no stream of that layer runs"};
    CALayer *layer = LibraryLayer ? LibraryLayer(name) : nil;
    if (!layer) return @{@"error": @"no library has a layer of that name"};
    double scale = UIScreen.mainScreen.scale * fraction;
    size_t width = (size_t)lround(layer.bounds.size.width * scale), height = (size_t)lround(layer.bounds.size.height * scale);
    if (!width || !height) return @{@"error": @"the layer has no size"};
    if (!_layerSurfaces) _layerSurfaces = [NSMutableDictionary dictionary];
    IOSurfaceRef surface = (__bridge IOSurfaceRef)_layerSurfaces[key];
    if (!surface || IOSurfaceGetWidth(surface) != width || IOSurfaceGetHeight(surface) != height)
        _layerSurfaces[key] = (__bridge_transfer id)MakeSurface(width, height);
    if (!_layerSurfaces[key]) return @{@"error": @"no surface could be made"};
    return [self stream:key of:layer into:(__bridge IOSurfaceRef)_layerSurfaces[key] scale:scale rate:rate];
}

// The stream of that name stopped, and how it went; nil when none ran. A cancelled timer starts no more pictures, but
// one that is being drawn goes on: the counts are read on the stream's queue behind it, and when this returns nothing of
// the stream is drawing any more, so that what is taken away after it (processManager:didRemoveProcess:) is not drawn.
- (NSDictionary *)stopStream:(id)key {
    Stream *running = _streams[key];
    if (!running) return nil;
    dispatch_source_cancel(running->timer);
    [_streams removeObjectForKey:key];
    __block NSUInteger frames = 0, failed = 0;
    __block double milliseconds = 0, worst = 0;
    dispatch_sync(running->queue, ^{
        frames = running->frames, failed = running->failed, milliseconds = running->milliseconds, worst = running->worst;
    });
    double seconds = CFAbsoluteTimeGetCurrent() - running->began;
    return @{@"stopped": @YES, @"frames": @(frames), @"failed": @(failed), @"seconds": @(round(seconds * 10) / 10),
             @"aSecond": @(seconds > 0 ? round(frames / seconds * 10) / 10 : 0),
             @"millisecondsEach": @(frames ? round(milliseconds / frames * 100) / 100 : 0),
             @"worstMilliseconds": @(round(worst * 10) / 10), @"megabytes": @(Megabytes())};
}

// The pictures a second a stream is drawn at, at the most: twice a 60 Hz screen's, as a ProMotion screen refreshes. And
// at the least one every ten seconds, so that the timer's interval is never one of days, or past what it can hold.
static const double MostPicturesASecond = 120, FewestPicturesASecond = 0.1;

- (NSDictionary *)stream:(id)key of:(CALayer *)layer into:(IOSurfaceRef)surface scale:(double)scale rate:(double)asked {
    UIScreen *screen = UIScreen.mainScreen;
    double rate = fmin(fmax(asked, FewestPicturesASecond), MostPicturesASecond);     // fmax takes the number over a NaN
    Stream *stream = [Stream new];
    stream->surface = (IOSurfaceRef)CFRetain(surface);
    stream->rate = rate;
    stream->began = CFAbsoluteTimeGetCurrent();
    // The layer and its context are named by numbers, which is all the compositor is told: nothing of UIKit is
    // touched off the main thread. The stream is stopped before the view goes (processManager:didRemoveProcess:).
    uint32_t context = [[layer context] contextId];
    uint64_t name = (uint64_t)(uintptr_t)layer;
    NSString *display = [screen respondsToSelector:@selector(_name)] ? [screen _name] : nil;
    dispatch_queue_t queue = dispatch_queue_create("stream", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    stream->queue = queue;
    stream->timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, DISPATCH_TIMER_STRICT, queue);
    dispatch_source_set_timer(stream->timer, DISPATCH_TIME_NOW, (uint64_t)(NSEC_PER_SEC / rate), 0);
    dispatch_source_set_event_handler(stream->timer, ^{
        CFAbsoluteTime before = CFAbsoluteTimeGetCurrent();
        BOOL drawn = DrawLayerInto(stream->surface, context, name, scale, display);
        double took = (CFAbsoluteTimeGetCurrent() - before) * 1000;
        if (drawn) stream->frames++; else stream->failed++;
        stream->milliseconds += took;
        if (took > stream->worst) stream->worst = took;
    });
    dispatch_resume(stream->timer);
    _streams[key] = stream;
    NSMutableDictionary *answer = [@{@"surface": @(IOSurfaceGetID(stream->surface)), @"width": @(IOSurfaceGetWidth(stream->surface)),
                                     @"height": @(IOSurfaceGetHeight(stream->surface)), @"bytesPerRow": @(IOSurfaceGetBytesPerRow(stream->surface)),
                                     @"pixels": @"BGRA", @"rate": @(rate)} mutableCopy];
    if (rate != asked && isfinite(asked)) answer[@"rateAsked"] = @(asked);         // JSON has no NaN
    return answer;
}

// An app's bar as that app wants it. SpringBoard reads the same three things from the scene
// (SBDeviceApplicationSceneStatusBarStateProvider), and gives hidden and alpha to two views: hidden to the bar, which
// hides by taking its own alpha to 0 (-[UIStatusBar_Base _setHidden:animationParameters:]), and the scene's alpha to
// the bar inside it (-[SBMainDisplaySceneLayoutStatusBarView _applyStatusBarAlpha:toSceneWithIdentifier:], on
// -[STUIStatusBar_Wrapper statusBar]). An app that hides its bar still says alpha 1, as UIKit says 0 only while it
// overrides the bar itself (-[UIStatusBarManager _updateAlpha]); given to the bar too, that 1 brought a hidden bar
// straight back, and an app that hid its bar kept it (statusbar-empty-1).
- (void)applyStatusBarWishesOf:(NSNumber *)key {
    UIView *bar = _bars[key];
    NSObject *wishes = [_scenes[key] clientSettings];
    if (!bar || !wishes) return;
    BOOL hidden = [wishes statusBarHidden];
    NSInteger style = [wishes statusBarModernStyle];
    double alpha = [wishes statusBarAlpha];
    bar.hidden = hidden;
    UIView *inner = [bar respondsToSelector:@selector(statusBar)] ? [bar statusBar] : nil;
    if ([inner isKindOfClass:UIView.class]) inner.alpha = alpha;
    else if (!hidden) bar.alpha = alpha;             // with nothing inside, the alpha of a hidden bar would show it
    if ([bar respondsToSelector:@selector(requestResolvedStyle:)]) [bar requestResolvedStyle:style];
    Say(@"status bar wishes", @{@"of": key, @"hidden": @(hidden), @"modernStyle": @(style), @"alpha": @(alpha), @"style": @([wishes statusBarStyle]),
                                @"defaultStyle": @([wishes defaultStatusBarStyle]), @"partStyles": Short([wishes statusBarPartStyles])});
}

- (void)say:(NSString *)step ofStatusBar:(UIView *)bar {
    NSObject *inner = [bar respondsToSelector:@selector(statusBar)] ? [bar statusBar] : nil;
    Say(step, @{@"bar": Short(bar), @"inner": Short(inner), @"data": Short([inner respondsToSelector:@selector(currentData)] ? [inner currentData] : nil),
                @"resolvedStyle": [bar respondsToSelector:@selector(currentResolvedStyle)] ? @([bar currentResolvedStyle]) : @-1,
                @"megabytes": @(Megabytes())});
}

// FBSceneObserver: an app changed what its scene asks for.
- (void)scene:(NSObject *)scene didUpdateClientSettings:(id)update {
    dispatch_async(dispatch_get_main_queue(), ^{ for (NSNumber *key in [self->_scenes allKeysForObject:scene]) [self applyStatusBarWishesOf:key]; });
}

- (void)scene:(NSObject *)scene didUpdateClientSettingsWithDiff:(id)diff oldClientSettings:(id)old transitionContext:(id)context {
    dispatch_async(dispatch_get_main_queue(), ^{ for (NSNumber *key in [self->_scenes allKeysForObject:scene]) [self applyStatusBarWishesOf:key]; });
}

// Which app the keyboard's keys go to, said two ways: in the front scene's settings, which UIKit reads, and to backboardd,
// which hands a key to the end of the keyboard-focus chain; the second made the keys arrive (kb-empty-7, TODO T35). The
// keyboard's arbiter is not told. With the event-deferring graph, which iOS 27 keeps keyboard focus in, the arbiter in
// InputUI stops at -focusApplicationWithProcessIdentifier: ("Unexpected call … while UIKitUsingEventDeferringGraph=YES"):
// told so, InputUI crashed at every change of the app in front, and once an app's keyboard waited for it without end
// (agent-experiment-5, kb-loop-1).
- (void)focusKeyboardOnFront {
    if (!getenv("HOMESCREEN_KEYBOARD")) return;      // without the keyboard an app's scene is told nothing of this
    id environment = [NSClassFromString(@"BKSHIDEventDeferringEnvironment") keyboardFocusEnvironment];
    if (!environment) return;
    NSNumber *front = _order.lastObject;
    __block NSUInteger named = 0;
    for (NSNumber *key in _order) {
        NSObject *scene = _scenes[key];
        NSArray *targets = [key isEqual:front] ? @[environment] : @[];
        if (![scene respondsToSelector:@selector(updateSettingsWithBlock:)]) continue;
        [scene updateSettingsWithBlock:^(NSObject *settings) {
            if (![settings respondsToSelector:@selector(setTargetOfEventDeferringEnvironments:)]) return;
            [settings setTargetOfEventDeferringEnvironments:targets];
            named++;
        }];
    }
    // backboardd's chain is made to run on from this process to the app in front, as SpringBoard's runs from its scene to
    // the app's ("SB link"). The app's own rule takes it from there to the app's window.
    NSObject *scene = front ? _scenes[front] : nil;
    SEL token = NSSelectorFromString(@"identityToken");
    id identity = scene && [scene respondsToSelector:token] ? ((id (*)(id, SEL))[scene methodForSelector:token])(scene, token) : nil;
    NSString *linked = nil;
    if (keyboardRoutes) {
        [keyboardLink invalidate];
        keyboardLink = nil;
        NSString *string = [identity respondsToSelector:@selector(stringRepresentation)] ? [identity stringRepresentation] : nil;
        if (string) {
            id predicate = [NSClassFromString(@"BKSMutableHIDEventDeferringPredicate") new];
            [predicate setEnvironment:environment];
            [predicate setToken:KeyboardToken(KeyboardStart)];
            id target = [[NSClassFromString(@"BKSHIDEventDeferringTarget") alloc] initWithPID:front.intValue token:KeyboardToken(string)];
            keyboardLink = [[NSClassFromString(@"BKSHIDEventDeliveryManager") sharedInstance] deferEventsMatchingPredicate:predicate toTarget:target withReason:@"attrapp link"];
            linked = string;
        }
    }
    Say(@"keyboard focus", @{@"front": front ?: NSNull.null, @"named": @(named), @"linked": linked ?: NSNull.null});
}

// What an app's scene is told about the screen, in the foreground or in the background.
- (void)describeScreenIn:(NSObject *)settings for:(NSNumber *)key foreground:(BOOL)foreground {
    UIScreen *screen = UIScreen.mainScreen;
    [settings setDisplayConfiguration:[screen displayConfiguration]];
    [settings setFrame:screen.bounds];
    [settings setLevel:1];
    [settings setForeground:foreground];
    [settings setInterfaceOrientation:UIInterfaceOrientationPortrait];
    // The screen's edges, by SpringBoardHome's own method for putting them into a scene's settings: the safe
    // area upright, the periphery, and how far the home affordance reaches into the scene.
    if ([edgeInfo respondsToSelector:@selector(sb_applyDisplayEdgeInfoToSceneSettings:)]) [edgeInfo sb_applyDisplayEdgeInfoToSceneSettings:settings];
    // Four more things SpringBoard was found to tell an app's scene in a whole Simulator. The appearance is the
    // device's (DeviceStyle), unless the Mac gave this program one of its own.
    NSString *own = _expected[ProgramOf(key.intValue) ?: @""];
    [settings setUserInterfaceStyle:own ? ([own isEqual:@"dark"] ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight) : DeviceStyle()];
    [settings setCanShowAlerts:YES];
    [settings setStatusBarParts:0xFFFF];     // every part of the bar may be shown
    Class corners = NSClassFromString(@"BSCornerRadiusConfiguration");
    if (cornerRadius > 0 && [corners instancesRespondToSelector:@selector(initWithCornerRadius:)])
        [settings setCornerRadiusConfiguration:[[corners alloc] initWithCornerRadius:cornerRadius]];
    // How tall the bar is in each orientation. Without it an app takes the bar for absent and says it wants
    // none. SpringBoard asks its bar the same (-[SBDeviceApplicationSceneHandle _defaultStatusBarHeights]).
    if ([statusBar respondsToSelector:@selector(heightForOrientation:isAzulBLinked:)])
        for (NSInteger orientation = UIInterfaceOrientationPortrait; orientation <= UIInterfaceOrientationLandscapeRight; orientation++)
            [settings setDefaultStatusBarHeight:[statusBar heightForOrientation:orientation isAzulBLinked:YES] forOrientation:orientation];
}

// A scene for the process, as large as the screen, and UIKit's view for it in the home screen's window, under a status
// bar of the app's own. A process that has a scene in the background already brings that one forward, as
// SpringBoard brings an app's scene forward.
- (void)host:(NSObject *)process {
    @try {
        NSNumber *key = @([process pid]);
        NSObject *scene = _scenes[key];
        if (scene && [_order containsObject:key]) return;
        if (scene && [scene respondsToSelector:@selector(updateSettingsWithBlock:)]) {
            [scene updateSettingsWithBlock:^(NSObject *settings) { [self describeScreenIn:settings for:key foreground:YES]; }];
            Say(@"scene brought forward", @{@"scene": Short(scene), @"active": @([scene isActive])});
        } else {
            NSObject *definition = [NSClassFromString(@"FBSMutableSceneDefinition") definition];
            // FrontBoard makes one scene for one identity: a background scene that cannot come forward keeps its own.
            NSString *identity = scene ? [NSString stringWithFormat:@"attrapp-%@-front", key] : [NSString stringWithFormat:@"attrapp-%@", key];
            [definition setIdentity:[NSClassFromString(@"FBSSceneIdentity") identityForIdentifier:identity]];
            [definition setClientIdentity:[NSClassFromString(@"FBSSceneClientIdentity") identityForProcessIdentity:[process identity]]];
            [definition setSpecification:[NSClassFromString(@"UIApplicationSceneSpecification") specification]];
            NSObject *parameters = [NSClassFromString(@"FBSMutableSceneParameters") parametersForSpecification:[definition specification]];
            [parameters updateSettingsWithBlock:^(NSObject *settings) { [self describeScreenIn:settings for:key foreground:YES]; }];
            Say(@"scene asked for", @{@"definition": Short(definition), @"parameters": Short(parameters)});
            scene = [[NSClassFromString(@"FBSceneManager") sharedInstance] createSceneWithDefinition:definition initialParameters:parameters];
            Say(@"scene made", @{@"scene": Short(scene), @"active": @([scene isActive])});
            if (!scene) return;
        }
        _scenes[key] = scene;
        // In a device of an agent's own one app is in front, as on an iPhone: the one before it goes to the background
        // and is told so (HOMESCREEN_ONE_APP, which its home job sets). Without it, as on the shared route, every app
        // stays in front, each standing for a device of its own and drawn for the Mac (review of 6 December: an app
        // under Settings had stayed in the foreground).
        if (getenv("HOMESCREEN_ONE_APP"))
            for (NSNumber *other in _order.copy)
                if (![other isEqual:key]) [self sendToBackground:other];
        [_order addObject:key];                      // a new app comes up in front
        [scene addObserver:self];
        if (![scene isActive]) {
            [scene activateWithTransitionContext:nil];
            Say(@"scene activated", @{@"active": @([scene isActive])});
        }
        [self focusKeyboardOnFront];
        [_banners keepOnTop];
        NSString *started = [process respondsToSelector:@selector(bundleIdentifier)] ? [process bundleIdentifier] : nil;
        if (started) _bundles[key] = started;
        id waiting = started ? _launchActions[started] : nil;
        if (waiting) {
            [_launchActions removeObjectForKey:started];
            [self deliver:waiting to:key];
        }
        NSObject *presenter = [[scene uiPresentationManager] createPresenterWithIdentifier:@"attrapp"];
        [presenter activate];
        // The scene's view and a status bar of the app's own in one view, as SpringBoard's layout view for an app
        // holds both (SBMainDisplaySceneLayoutStatusBarView). The view on top is what the screen shows, and each
        // of them can be drawn for the Mac whether it is on top or not.
        // Put the app's presentation view straight into the display window's
        // view hierarchy (not inside the hosted home window): the display
        // scene's context then hosts the app's CALayerHost directly, which is
        // what the compositor in this stack renders (a CALayerHost nested
        // inside another CALayerHost does not show the app).
        UIView *root = _display.rootViewController.view ?: _window.rootViewController.view;
        UIView *holder = [[UIView alloc] initWithFrame:root.bounds];
        holder.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        UIView *hosted = [presenter presentationView];
        hosted.frame = holder.bounds;
        hosted.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [holder addSubview:hosted];
        UIView *bar = MakeStatusBar(holder.bounds);
        if (bar) [holder addSubview:bar];
        [root addSubview:holder];
        [CATransaction begin]; [CATransaction setDisableActions:YES]; holder.alpha = 1.0; [CATransaction commit]; [CATransaction flush];
        if (bar) GiveStatusBarData(bar, NO);         // the bar changes when the app first says what it wants
        HomeScreenInFront(NO);                       // the app's bar now; the home screen's is under every app
        _holders[key] = holder;
        _bars[key] = bar;
        _presenters[key] = presenter;
        Say(@"scene presented", @{@"presenter": Short(presenter), @"view": Short(hosted)});
        for (NSNumber *after in @[@1, @3, @8]) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(after.doubleValue * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                Say(@"scene later", @{@"after": after, @"active": @([scene isActive]), @"layers": Short([[scene layerManager] layers]),
                                      @"clientSettings": Short([scene clientSettings]), @"megabytes": @(Megabytes())});
                if (after.intValue == 3 && bar) [self say:@"status bar with the app" ofStatusBar:bar];
            });
        }
    } @catch (NSException *exception) {
        Say(@"hosting raised", [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    }
}
@end

// An app in the background, as a phone's daemons keep it (TODO T76; docs/knowledge/lifecycle.md). RunningBoard decides
// when an app runs, and freezes one that nothing keeps running with pid_suspend, in a Simulator as on a phone, but for one
// rule of the Simulator's own: an app with the audio background mode is never frozen there ("Ignoring suspend because
// this process is simulated and has background audio capabilities", -[RBProcess _lock_suspend] in the runtime's
// RunningBoard; audio-frozen-1 and -2). What keeps such an app running while it plays or records is there already: on a
// phone the audio server's assertions (the domain com.apple.mediaexperience: MediaPlayback, AudioRecording), in a
// Simulator the same assertions, which the runtime's CoreAudio holds on its own process while its I/O runs on the Mac's
// audio server, and attrapp's audio library in its place (lifecycle-audio-empty-2). Once they are gone RunningBoard
// calculates the app suspended, and this process freezes it, as RunningBoard freezes any other app. The freeze is one
// flag of the kernel's, which RunningBoard's own pid_resume, called whenever an app is to run again, takes away.
// And an app with the bluetooth-central mode that RunningBoard has suspended is woken when attrapp's Bluetooth library
// has something for it from its host, waiting in the app's connection to the host, which is what bluetoothd wakes such
// an app for on a phone: with bluetoothd's assertion reason, Bluetooth, held ten seconds, about the time Apple's Core
// Bluetooth guide gives an app it wakes. Every other app RunningBoard freezes and thaws itself; nothing here touches it.

enum { TaskRunning = 2, TaskSuspended = 3 };                    // FBProcessTaskState, as NSStringFromFBProcessTaskState names it
static const NSUInteger BluetoothReason = 5;                    // NSStringFromRBSLegacyReason(5) is Bluetooth
static const NSUInteger BluetoothFlags = 1 | 2 | 4;             // PreventTaskSuspend, PreventTaskThrottleDown, AllowIdleSleep
static const double BluetoothSeconds = 10;
static const int BluetoothLibraryPort = 5810;                   // where the library looks with no ATTRAPP_BLUETOOTH

static int (*Freeze)(int), (*Thaw)(int);                        // pid_suspend and pid_resume
static int (*ProcessInfo)(int, int, uint64_t, void *, int);     // proc_pidinfo
static int (*DescriptorInfo)(int, int, int, void *, int);       // proc_pidfdinfo

// The Mac's account of a process's sockets (sys/proc_info.h, which the iPhone's SDK does not have): the list of its
// descriptors (PROC_PIDLISTFDS) and one socket's description (PROC_PIDFDSOCKETINFO, a socket_fdinfo of 792 bytes). Only
// the kind, the bytes waiting to be read and a TCP connection's far port are read; the rest keeps the layout, which the
// assertion checks against the numbers of the Mac's own header.
enum { ListDescriptors = 1, DescribeSocket = 3, DescriptorIsSocket = 2, SocketIsTCP = 2 };
struct Descriptor { int32_t number; uint32_t type; };
struct SocketBuffer { uint32_t waiting, most, buffers, buffersMost, least; int16_t flags, timeout; };
struct SocketDescription {
    uint8_t file[24], status[136];
    uint64_t socket, control;
    int32_t type, protocolNumber, family;
    int16_t options, linger, state, queued, incomplete, queueLimit, timeout;
    uint16_t error;
    uint32_t outOfBand;
    struct SocketBuffer receiving, sending;
    int32_t kind;
    uint32_t reserved;
    union { struct { int32_t farPort, nearPort; } tcp; uint64_t room[66]; } connection;
};
_Static_assert(sizeof(struct SocketDescription) == 792 && offsetof(struct SocketDescription, receiving) == 208 &&
               offsetof(struct SocketDescription, kind) == 256 && offsetof(struct SocketDescription, connection) == 264,
               "socket_fdinfo as the Mac's header lays it out");

static BOOL IsConnectionTo(int pid, int descriptor, int port, struct SocketDescription *socket) {
    return DescriptorInfo(pid, descriptor, DescribeSocket, socket, sizeof *socket) == sizeof *socket && socket->kind == SocketIsTCP &&
           ntohs((uint16_t)socket->connection.tcp.farPort) == port;
}

// The bytes waiting in a process's TCP connection to a far port, or -1 if it has none. `known` is the descriptor found
// the last time, looked at first: a frozen app cannot have closed it.
static int WaitingFrom(int pid, int port, int *known) {
    struct SocketDescription socket;
    if (*known >= 0 && IsConnectionTo(pid, *known, port, &socket)) return (int)socket.receiving.waiting;
    *known = -1;
    int size = ProcessInfo(pid, ListDescriptors, 0, NULL, 0);
    if (size <= 0) return -1;
    NSMutableData *list = [NSMutableData dataWithLength:(NSUInteger)size + 16 * sizeof(struct Descriptor)];
    size = ProcessInfo(pid, ListDescriptors, 0, list.mutableBytes, (int)list.length);
    const struct Descriptor *descriptors = list.bytes;
    for (int i = 0; i < size / (int)sizeof(struct Descriptor); i++)
        if (descriptors[i].type == DescriptorIsSocket && IsConnectionTo(pid, descriptors[i].number, port, &socket)) {
            *known = descriptors[i].number;
            return (int)socket.receiving.waiting;
        }
    return -1;
}

// A process's environment as the Mac's kernel keeps it, after its arguments (KERN_PROCARGS2: their count, the program,
// the arguments, then each NAME=VALUE).
static NSDictionary<NSString *, NSString *> *EnvironmentOf(int pid) {
    int name[3] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = 0;
    if (sysctl(name, 3, NULL, &size, NULL, 0) != 0 || size <= sizeof(int)) return @{};
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (sysctl(name, 3, data.mutableBytes, &size, NULL, 0) != 0 || size <= sizeof(int)) return @{};
    const char *at = (const char *)data.bytes + sizeof(int), *end = (const char *)data.bytes + size;
    int arguments = *(const int *)data.bytes;
    at += strnlen(at, (size_t)(end - at));                      // the program
    while (at < end && !*at) at++;                              // and what pads it
    for (int i = 0; i < arguments && at < end; i++) at += strnlen(at, (size_t)(end - at)) + 1;
    NSMutableDictionary *environment = [NSMutableDictionary dictionary];
    while (at < end && *at) {
        size_t length = strnlen(at, (size_t)(end - at));
        NSString *pair = [[NSString alloc] initWithBytes:at length:length encoding:NSUTF8StringEncoding];
        NSRange equals = pair ? [pair rangeOfString:@"="] : NSMakeRange(NSNotFound, 0);
        if (equals.location != NSNotFound) environment[[pair substringToIndex:equals.location]] = [pair substringFromIndex:NSMaxRange(equals)];
        at += length + 1;
    }
    return environment;
}

// Where an app's Bluetooth library finds its host: the port in ATTRAPP_BLUETOOTH (host:port), or the library's own
// where it is put into the app and no host is named. 0 for an app without it.
static int BluetoothPort(NSDictionary<NSString *, NSString *> *environment) {
    NSString *where = environment[@"ATTRAPP_BLUETOOTH"];
    if (where.length) return [[where componentsSeparatedByString:@":"].lastObject intValue];
    return [environment[@"DYLD_INSERT_LIBRARIES"] containsString:@"bluetooth"] ? BluetoothLibraryPort : 0;
}

@implementation Life {
    dispatch_queue_t _queue;                                    // everything below is this queue's
    NSMutableDictionary<NSNumber *, NSDictionary *> *_apps;     // pid → its program, its audio mode, its Bluetooth host's port
    NSMutableSet<NSNumber *> *_frozen;                          // frozen here, until it runs again
    NSMutableSet<NSNumber *> *_sleeping;                        // apps with bluetooth-central that RunningBoard has suspended
    NSMutableDictionary<NSNumber *, NSNumber *> *_sockets;      // pid → its connection to the Bluetooth host, -1 not known
    NSMutableDictionary<NSNumber *, id> *_woken;                // pid → bluetoothd's assertion
    dispatch_source_t _looking;
}

+ (instancetype)shared {
    static Life *life;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ life = [Life new]; });
    return life;
}

- (instancetype)init {
    if (!(self = [super init])) return nil;
    _queue = dispatch_queue_create("dev.scratch.attrapp.life", DISPATCH_QUEUE_SERIAL);
    _apps = [NSMutableDictionary dictionary];
    _frozen = [NSMutableSet set];
    _sleeping = [NSMutableSet set];
    _sockets = [NSMutableDictionary dictionary];
    _woken = [NSMutableDictionary dictionary];
    Freeze = dlsym(RTLD_DEFAULT, "pid_suspend");
    Thaw = dlsym(RTLD_DEFAULT, "pid_resume");
    ProcessInfo = dlsym(RTLD_DEFAULT, "proc_pidinfo");
    DescriptorInfo = dlsym(RTLD_DEFAULT, "proc_pidfdinfo");
    return self;
}

// An app that RunningBoard's rules leave to this process: one with the audio mode, or one with bluetooth-central and
// attrapp's Bluetooth library. FrontBoard tells its observers each state RunningBoard calculates for it.
- (void)watch:(NSObject *)process {
    if (![process isKindOfClass:NSClassFromString(@"FBApplicationProcess")]) return;
    dispatch_async(_queue, ^{
        NSNumber *pid = @([process pid]);
        NSString *program = ProgramOf(pid.intValue);
        NSURL *plist = program ? [NSURL fileURLWithPath:[program.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"Info.plist"]] : nil;
        NSArray *modes = plist ? [NSDictionary dictionaryWithContentsOfURL:plist error:NULL][@"UIBackgroundModes"] : nil;
        modes = [modes isKindOfClass:NSArray.class] ? modes : @[];
        BOOL audio = [modes containsObject:@"audio"];
        int port = [modes containsObject:@"bluetooth-central"] && ProcessInfo && DescriptorInfo ? BluetoothPort(EnvironmentOf(pid.intValue)) : 0;
        if (!audio && !port) return;
        self->_apps[pid] = @{@"program": program.lastPathComponent, @"audio": @(audio), @"port": @(port)};
        [process addObserver:self];
        NSInteger now = 0;
        @try {
            now = [[process valueForKey:@"state"] taskState];
        } @catch (NSException *exception) {
        }
        Say(@"life watched", @{@"pid": pid, @"program": program.lastPathComponent, @"audio": @(audio), @"bluetoothPort": @(port), @"taskState": @(now)});
        [self app:pid became:now];
    });
}

- (void)forget:(int)pid {
    dispatch_async(_queue, ^{
        NSNumber *key = @(pid);
        if (!self->_apps[key]) return;
        [self->_woken[key] invalidate];
        for (NSMutableDictionary *each in @[self->_apps, self->_sockets, self->_woken]) [each removeObjectForKey:key];
        [self->_frozen removeObject:key];
        [self->_sleeping removeObject:key];
    });
}

// FBProcessObserver: RunningBoard's calculation for the app, as FrontBoard passes it on.
- (void)process:(NSObject *)process stateDidChangeFromState:(NSObject *)from toState:(NSObject *)to {
    NSInteger was = [from taskState], now = [to taskState];
    NSNumber *pid = @([process pid]);
    if (was != now) dispatch_async(_queue, ^{ [self app:pid became:now]; });
}

- (void)app:(NSNumber *)pid became:(NSInteger)taskState {
    NSDictionary *app = _apps[pid];
    if (!app) return;
    if (taskState == TaskSuspended) {
        if ([app[@"audio"] boolValue] && ![_frozen containsObject:pid]) {
            int frozen = Freeze ? Freeze(pid.intValue) : -1, failure = frozen == 0 ? 0 : errno;
            if (frozen == 0) [_frozen addObject:pid];
            Say(@"frozen", @{@"pid": pid, @"program": app[@"program"], @"done": @(frozen == 0), @"errno": @(failure),
                             @"why": @"RunningBoard calculated it suspended, and in a Simulator skips an app with the audio mode"});
        }
        if ([app[@"port"] intValue] > 0 && !_woken[pid]) {
            [_sleeping addObject:pid];
            [self lookForBluetooth];
        }
    } else if (taskState == TaskRunning) {
        [_sleeping removeObject:pid];
        if ([_frozen containsObject:pid]) {
            [_frozen removeObject:pid];
            int thawed = Thaw ? Thaw(pid.intValue) : -1;        // as a rule RunningBoard's own pid_resume has done it already
            Say(@"thawed", @{@"pid": pid, @"program": app[@"program"], @"by": thawed == 0 ? @"the home screen" : @"RunningBoard"});
        }
    }
}

// The apps with bluetooth-central that RunningBoard has suspended are looked at four times a second while there are any.
- (void)lookForBluetooth {
    if (_looking || !_sleeping.count) return;
    _looking = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _queue);
    dispatch_source_set_timer(_looking, DISPATCH_TIME_NOW, NSEC_PER_SEC / 4, NSEC_PER_SEC / 20);
    dispatch_source_set_event_handler(_looking, ^{
        for (NSNumber *pid in self->_sleeping.allObjects) {
            int known = self->_sockets[pid] ? self->_sockets[pid].intValue : -1;
            int waiting = WaitingFrom(pid.intValue, [self->_apps[pid][@"port"] intValue], &known);
            self->_sockets[pid] = @(known);
            if (waiting > 0) [self wake:pid waiting:waiting];
        }
        if (!self->_sleeping.count) {
            dispatch_source_cancel(self->_looking);
            self->_looking = nil;
        }
    });
    dispatch_resume(_looking);
}

// bluetoothd's assertion: the app runs until it is given up, ten seconds on, and then as long as something else keeps
// it running, a background task it began or the sound it plays.
- (void)wake:(NSNumber *)pid waiting:(int)waiting {
    [_sleeping removeObject:pid];
    id reason = [NSClassFromString(@"RBSLegacyAttribute") attributeWithReason:BluetoothReason flags:BluetoothFlags];
    id assertion = [[NSClassFromString(@"RBSAssertion") alloc] initWithExplanation:@"attrapp: Bluetooth has something for it, as bluetoothd says"
                                                                              target:[NSClassFromString(@"RBSTarget") targetWithPid:pid.intValue]
                                                                          attributes:@[reason]];
    NSError *error;
    BOOL held = [assertion acquireWithError:&error];
    Say(@"woken for Bluetooth", @{@"pid": pid, @"program": _apps[pid][@"program"] ?: @"?", @"bytes": @(waiting), @"held": @(held),
                                   @"error": error ? error.description : @""});
    if (!held) return;
    _woken[pid] = assertion;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(BluetoothSeconds * NSEC_PER_SEC)), _queue, ^{
        if (self->_woken[pid] != assertion) return;
        [assertion invalidate];
        [self->_woken removeObjectForKey:pid];
        Say(@"Bluetooth's time over", @{@"pid": pid, @"program": self->_apps[pid][@"program"] ?: @"?"});
    });
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        setvbuf(stdout, NULL, _IOLBF, 0);
        NSTimeInterval seconds = argc > 1 ? atof(argv[1]) : 0;
        NSBundle *uikit = [NSBundle bundleForClass:UIView.class];
        Say(@"start", @{@"pid": @(getpid()), @"identifier": NSBundle.mainBundle.bundleIdentifier ?: @"none", @"uikit": uikit.infoDictionary[@"CFBundleVersion"] ?: @"?",
                        @"serviceDomains": [NSBundle.mainBundle.infoDictionary[@"BSServiceDomains"] allKeys] ?: @[]});
        if (seconds > 0) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ Say(@"leaving", @(seconds)); exit(0); });
        // SpringBoard's main function does these two things in this order.
        id (*initialize)(void (^)(NSObject *)) = dlsym(RTLD_DEFAULT, "FBSystemShellInitialize");
        if (!initialize) {
            dlopen("/System/Library/PrivateFrameworks/FrontBoard.framework/FrontBoard", RTLD_NOW);
            initialize = dlsym(RTLD_DEFAULT, "FBSystemShellInitialize");
        }
        if (!initialize) { Say(@"no FBSystemShellInitialize", @""); return 1; }
        static id kept;
        kept = initialize(^(NSObject *shellOptions) { Say(@"shell options", Short(shellOptions)); });
        Say(@"shell initialized", @{@"shell": Short(kept), @"megabytes": @(Megabytes())});
        StartApplicationSupport();
        return UIApplicationMain(argc, argv, @"UISystemShellApplication", @"HomeScreen");
    }
}
