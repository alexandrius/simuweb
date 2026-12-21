// Simplest possible Xcode-style UIKit app: no scenes, no storyboard,
// no manual simfb ring writes. Just UIApplicationMain + UIWindow + label.
#import <UIKit/UIKit.h>

@interface AppDelegate : UIResponder <UIApplicationDelegate>
@property (strong, nonatomic) UIWindow *window;
@end

@implementation AppDelegate
- (BOOL)application:(UIApplication *)application
        didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    CGRect bounds = [UIScreen mainScreen].bounds;
    NSLog(@"SAMPLE-APP didFinishLaunching bounds=%@", NSStringFromCGRect(bounds));

    self.window = [[UIWindow alloc] initWithFrame:bounds];
    UIViewController *vc = [[UIViewController alloc] init];
    vc.view.backgroundColor = [UIColor systemBlueColor];

    UILabel *label = [[UILabel alloc] initWithFrame:vc.view.bounds];
    label.text = @"Hello from Xcode sample";
    label.textAlignment = NSTextAlignmentCenter;
    label.font = [UIFont systemFontOfSize:32.0];
    label.textColor = [UIColor whiteColor];
    label.autoresizingMask = UIViewAutoresizingFlexibleWidth |
                             UIViewAutoresizingFlexibleHeight;
    [vc.view addSubview:label];

    self.window.rootViewController = vc;
    [self.window makeKeyAndVisible];
    NSLog(@"SAMPLE-APP window=%@ hidden=%d key=%d", self.window,
          (int)self.window.hidden, (int)self.window.isKeyWindow);
    return YES;
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        NSLog(@"SAMPLE-APP main argc=%d", argc);
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
    }
}
