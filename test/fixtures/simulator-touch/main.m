#import <UIKit/UIKit.h>

@interface TouchController : UIViewController
@property(nonatomic) UIButton *button;
#ifdef SIMUWEB_FRAME_PROBE
@property(nonatomic) CADisplayLink *displayLink;
@property(nonatomic) NSArray<UIView *> *frameMarkers;
@property(nonatomic) NSUInteger frameNumber;
#ifdef SIMUWEB_TIMER_PROBE
@property(nonatomic) NSTimer *frameTimer;
#endif
#endif
@end

@implementation TouchController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorWithRed:0.11 green:0.24 blue:0.58 alpha:1];

    self.button = [UIButton buttonWithType:UIButtonTypeSystem];
    self.button.translatesAutoresizingMaskIntoConstraints = NO;
    self.button.backgroundColor = UIColor.whiteColor;
    self.button.layer.cornerRadius = 12;
    self.button.titleLabel.font = [UIFont preferredFontForTextStyle:UIFontTextStyleHeadline];
    [self.button setTitle:@"Tap to test" forState:UIControlStateNormal];
    [self.button addTarget:self action:@selector(confirmTouch) forControlEvents:UIControlEventTouchDown];
    [self.view addSubview:self.button];
    [NSLayoutConstraint activateConstraints:@[
        [self.button.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.button.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
        [self.button.widthAnchor constraintEqualToConstant:180],
        [self.button.heightAnchor constraintEqualToConstant:56],
    ]];
#ifdef SIMUWEB_FRAME_PROBE
    UIStackView *strip = [[UIStackView alloc] init];
    strip.translatesAutoresizingMaskIntoConstraints = NO;
    strip.spacing = 5;
    NSMutableArray<UIView *> *markers = [NSMutableArray array];
    for (NSUInteger index = 0; index < 8; index++) {
        UIView *marker = [[UIView alloc] init];
        marker.backgroundColor = [UIColor blackColor];
        [marker.widthAnchor constraintEqualToConstant:12].active = YES;
        [strip addArrangedSubview:marker];
        [markers addObject:marker];
    }
    self.frameMarkers = markers;
    [self.view addSubview:strip];
    [NSLayoutConstraint activateConstraints:@[
        [strip.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [strip.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor constant:54],
        [strip.heightAnchor constraintEqualToConstant:30],
    ]];
#endif
}

#ifdef SIMUWEB_FRAME_PROBE
- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
#ifdef SIMUWEB_TIMER_PROBE
    self.frameTimer = [NSTimer scheduledTimerWithTimeInterval:1.0 / 30.0
                                                       target:self
                                                     selector:@selector(updateFrame:)
                                                     userInfo:nil
                                                      repeats:YES];
#else
    self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(updateFrame:)];
    [self.displayLink addToRunLoop:[NSRunLoop mainRunLoop] forMode:NSRunLoopCommonModes];
#endif
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
#ifdef SIMUWEB_TIMER_PROBE
    [self.frameTimer invalidate];
    self.frameTimer = nil;
#else
    [self.displayLink invalidate];
    self.displayLink = nil;
#endif
}

- (void)updateFrame:(__unused id)displayLink {
    NSUInteger frame = ++self.frameNumber;
    if ((frame % 30) == 0)
        NSLog(@"SIMUWEB_FRAME %lu", (unsigned long) frame);
    for (NSUInteger index = 0; index < self.frameMarkers.count; index++) {
        self.frameMarkers[index].backgroundColor =
            ((frame >> index) & 1) ? [UIColor whiteColor] : [UIColor blackColor];
    }
}
#endif

- (void)confirmTouch {
    NSLog(@"SIMUWEB_UIKIT_TOUCH_RECEIVED");
    self.view.backgroundColor = [UIColor colorWithRed:0.06 green:0.56 blue:0.36 alpha:1];
    [self.button setTitle:@"Touch received" forState:UIControlStateNormal];
}
@end

@interface TouchScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic) UIWindow *window;
@end

@implementation TouchScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session
      options:(UISceneConnectionOptions *)options {
    if (![scene isKindOfClass:UIWindowScene.class]) {
        return;
    }
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.rootViewController = [[TouchController alloc] init];
    [self.window makeKeyAndVisible];
}
@end

@interface TouchApp : UIResponder <UIApplicationDelegate>
@end

@implementation TouchApp
- (UISceneConfiguration *)application:(UIApplication *)application
    configurationForConnectingSceneSession:(UISceneSession *)session
    options:(UISceneConnectionOptions *)options {
    UISceneConfiguration *configuration = [[UISceneConfiguration alloc] initWithName:nil
                                                                         sessionRole:session.role];
    configuration.delegateClass = TouchScene.class;
    return configuration;
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(TouchApp.class));
    }
}
