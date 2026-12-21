// Interactive UIKit demo: navigation, buttons, counter, push/pop, CoreAnimation.
#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>

@interface RootVC : UIViewController
@property (nonatomic, strong) UILabel *status;
@property (nonatomic, strong) UIView *box;
@property (nonatomic, assign) NSInteger taps;
@end
@implementation RootVC
- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"UIKit Demo";
    self.view.backgroundColor = [UIColor systemGroupedBackgroundColor];
    self.status = [[UILabel alloc] initWithFrame:CGRectMake(20, 150, 362, 44)];
    self.status.text = @"taps: 0";
    self.status.textAlignment = NSTextAlignmentCenter;
    self.status.font = [UIFont systemFontOfSize:28 weight:UIFontWeightSemibold];
    [self.view addSubview:self.status];
    self.box = [[UIView alloc] initWithFrame:CGRectMake(151, 220, 100, 100)];
    self.box.backgroundColor = [UIColor systemBlueColor];
    self.box.layer.cornerRadius = 20;
    [self.view addSubview:self.box];
    UIButton *count = [UIButton buttonWithType:UIButtonTypeSystem];
    count.frame = CGRectMake(60, 360, 130, 50);
    [count setTitle:@"Tap +1" forState:UIControlStateNormal];
    count.titleLabel.font = [UIFont systemFontOfSize:20 weight:UIFontWeightMedium];
    [count addTarget:self action:@selector(tapCounter) forControlEvents:UIControlEventTouchUpInside];
    [self.view addSubview:count];
    UIButton *next = [UIButton buttonWithType:UIButtonTypeSystem];
    next.frame = CGRectMake(212, 360, 130, 50);
    [next setTitle:@"Push Page" forState:UIControlStateNormal];
    next.titleLabel.font = [UIFont systemFontOfSize:20 weight:UIFontWeightMedium];
    [next addTarget:self action:@selector(pushPage) forControlEvents:UIControlEventTouchUpInside];
    [self.view addSubview:next];
    UILabel *hint = [[UILabel alloc] initWithFrame:CGRectMake(20, 440, 362, 60)];
    hint.text = @"Real UIKit app running in restored iOS simulator";
    hint.textAlignment = NSTextAlignmentCenter;
    hint.numberOfLines = 2;
    hint.textColor = [UIColor secondaryLabelColor];
    [self.view addSubview:hint];
    fprintf(stderr, "DEMO_UIKIT viewDidLoad bounds=%.0fx%.0f\n", self.view.bounds.size.width, self.view.bounds.size.height);
}
- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    // continuous CoreAnimation so animations are visibly active/capturable
    CABasicAnimation *a = [CABasicAnimation animationWithKeyPath:@"transform.rotation.z"];
    a.fromValue = @0; a.toValue = @(M_PI * 2); a.duration = 6.0; a.repeatCount = HUGE_VAL;
    [self.box.layer addAnimation:a forKey:@"spin"];
}
- (void)tapCounter {
    self.taps++;
    self.status.text = [NSString stringWithFormat:@"taps: %ld", (long)self.taps];
    self.box.backgroundColor = (self.taps % 2) ? [UIColor systemGreenColor] : [UIColor systemBlueColor];
    fprintf(stderr, "DEMO_UIKIT tap taps=%ld\n", (long)self.taps);
}
- (void)pushPage {
    UIViewController *vc = [UIViewController new];
    vc.title = @"Second Page";
    vc.view.backgroundColor = [UIColor systemBackgroundColor];
    UILabel *l = [[UILabel alloc] initWithFrame:CGRectMake(20, 180, 362, 60)];
    l.text = @"Pushed second page"; l.textAlignment = NSTextAlignmentCenter; l.font = [UIFont systemFontOfSize:26 weight:UIFontWeightMedium];
    [vc.view addSubview:l];
    [self.navigationController pushViewController:vc animated:YES];
    fprintf(stderr, "DEMO_UIKIT push\n");
}
@end
@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (strong, nonatomic) UIWindow *window;
@end
@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions {
    if (![scene isKindOfClass:[UIWindowScene class]]) return;
    UIWindow *window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:[RootVC new]];
    window.rootViewController = nav;
    self.window = window;
    [window makeKeyAndVisible];
    fprintf(stderr, "DEMO_UIKIT scene willConnect bounds=%.0fx%.0f\n", window.bounds.size.width, window.bounds.size.height);
}
@end
@interface AppDelegate : UIResponder <UIApplicationDelegate>
@end
@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    fprintf(stderr, "DEMO_UIKIT didFinishLaunching\n");
    return YES;
}
@end
int main(int argc, char *argv[]) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, @"AppDelegate"); }
}
