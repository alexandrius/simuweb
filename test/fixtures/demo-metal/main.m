// Metal demo: creates the default Metal device, runs an offscreen render pass
// with animated clear colors, reads pixels back and shows them in UIKit.
#import <UIKit/UIKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#include <mach/mach_time.h>

static double ms_since(uint64_t t0) {
    mach_timebase_info_data_t tb; mach_timebase_info(&tb);
    uint64_t dt = mach_absolute_time() - t0;
    return (double)dt * tb.numer / tb.denom / 1e6;
}

@interface MetalVC : UIViewController
@property (nonatomic, strong) UILabel *info;
@property (nonatomic, strong) UIImageView *imageView;
@end
@implementation MetalVC
- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"Metal Demo";
    self.view.backgroundColor = [UIColor blackColor];
    self.info = [[UILabel alloc] initWithFrame:CGRectMake(12, 120, 378, 150)];
    self.info.textColor = [UIColor whiteColor];
    self.info.numberOfLines = 0;
    self.info.font = [UIFont monospacedSystemFontOfSize:13 weight:UIFontWeightRegular];
    self.info.text = @"creating Metal device…";
    [self.view addSubview:self.info];
    self.imageView = [[UIImageView alloc] initWithFrame:CGRectMake(101, 300, 200, 200)];
    self.imageView.contentMode = UIViewContentModeScaleAspectFit;
    self.imageView.layer.borderColor = [UIColor whiteColor].CGColor;
    self.imageView.layer.borderWidth = 1;
    [self.view addSubview:self.imageView];
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{ [self renderMetal]; });
}
- (void)renderMetal {
    fprintf(stderr, "MTL_DEMO start\n"); fflush(stderr);
    uint64_t t0 = mach_absolute_time();
    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    double devMs = ms_since(t0);
    if (!dev) {
        dispatch_async(dispatch_get_main_queue(), ^{ self.info.text = @"MTLCreateSystemDefaultDevice() = nil"; });
        fprintf(stderr, "MTL_DEMO no_device ms=%.1f\n", devMs); fflush(stderr); return;
    }
    fprintf(stderr, "MTL_DEMO device name=%s ms=%.1f headless=%d lowPower=%d\n", [[dev name] UTF8String], devMs, (int)dev.isHeadless, (int)dev.isLowPower);
    id<MTLCommandQueue> q = [dev newCommandQueue];
    const NSUInteger W = 64, H = 64;
    MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm width:W height:H mipmapped:NO];
    td.usage = MTLTextureUsageRenderTarget;
    td.storageMode = MTLStorageModeShared;
    id<MTLTexture> tex = [dev newTextureWithDescriptor:td];
    NSMutableString *log = [NSMutableString stringWithFormat:@"device: %s\ntexture: %lux%lu shared\n", [[dev name] UTF8String], (unsigned long)W, (unsigned long)H];
    NSString *hex = @"";
    for (int frame = 0; frame < 3; frame++) {
        uint64_t tf = mach_absolute_time();
        id<MTLCommandBuffer> cb = [q commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = tex;
        rp.colorAttachments[0].loadAction = MTLLoadActionClear;
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        double r = frame == 0 ? 0.10 : (frame == 1 ? 0.85 : 0.15);
        double g = frame == 0 ? 0.45 : (frame == 1 ? 0.25 : 0.75);
        double b = frame == 0 ? 0.95 : (frame == 1 ? 0.20 : 0.95);
        rp.colorAttachments[0].clearColor = MTLClearColorMake(r, g, b, 1.0);
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        double fms = ms_since(tf);
        NSError *err = cb.error;
        [log appendFormat:@"frame%d: %.0fms status=%ld err=%@\n", frame, fms, (long)cb.status, err ? err.localizedDescription : @"none"];
        fprintf(stderr, "MTL_DEMO frame=%d ms=%.1f status=%ld err=%s\n", frame, fms, (long)cb.status, err ? [[err description] UTF8String] : "none"); fflush(stderr);
        uint8_t px[W * H * 4];
        [tex getBytes:px bytesPerRow:W * 4 fromRegion:MTLRegionMake2D(0, 0, W, H) mipmapLevel:0];
        hex = [NSString stringWithFormat:@"pixel0: %02x %02x %02x %02x", px[0], px[1], px[2], px[3]];
    }
    // build a CGImage from the last readback pixel buffer
    uint8_t *buf = calloc(W * H * 4, 1);
    [tex getBytes:buf bytesPerRow:W * 4 fromRegion:MTLRegionMake2D(0, 0, W, H) mipmapLevel:0];
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef c = CGBitmapContextCreate(buf, W, H, 8, W * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGImageRef cg = CGBitmapContextCreateImage(c);
    UIImage *img = [UIImage imageWithCGImage:cg];
    CGImageRelease(cg); CGContextRelease(c); CGColorSpaceRelease(cs); free(buf);
    dispatch_async(dispatch_get_main_queue(), ^{
        self.imageView.image = img;
        self.info.text = [NSString stringWithFormat:@"%@%@", log, hex];
        fprintf(stderr, "MTL_DEMO done %s\n", [hex UTF8String]); fflush(stderr);
    });
}
@end
@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (strong, nonatomic) UIWindow *window;
@end
@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions {
    if (![scene isKindOfClass:[UIWindowScene class]]) return;
    UIWindow *window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:[MetalVC new]];
    window.rootViewController = nav;
    self.window = window;
    [window makeKeyAndVisible];
    fprintf(stderr, "MTL_DEMO scene willConnect bounds=%.0fx%.0f\n", window.bounds.size.width, window.bounds.size.height);
}
@end
@interface AppDelegate : UIResponder <UIApplicationDelegate>
@end
@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    fprintf(stderr, "MTL_DEMO didFinishLaunching\n");
    return YES;
}
@end
int main(int argc, char *argv[]) { @autoreleasepool { return UIApplicationMain(argc, argv, nil, @"AppDelegate"); } }
