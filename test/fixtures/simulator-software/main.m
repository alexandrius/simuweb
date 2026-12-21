#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>

int main(int argc, char **argv) {
    (void) argc; (void) argv;
    @autoreleasepool {
        NSLog(@"SIMUWEB_SOFT_START");
        UIView *view = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 320, 480)];
        view.backgroundColor = [UIColor colorWithRed:0.11 green:0.24 blue:0.58 alpha:1.0];

        UILabel *label = [[UILabel alloc] initWithFrame:CGRectMake(60, 210, 200, 60)];
        label.text = @"Tap to test";
        label.textColor = UIColor.whiteColor;
        label.textAlignment = NSTextAlignmentCenter;
        [view addSubview:label];

        UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat defaultFormat];
        format.opaque = YES;
        UIGraphicsImageRenderer *renderer =
            [[UIGraphicsImageRenderer alloc] initWithSize:view.bounds.size format:format];
        UIImage *image = [renderer imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
            [view.layer renderInContext:ctx.CGContext];
        }];
        NSData *png = UIImagePNGRepresentation(image);
        BOOL wrote = [png writeToFile:@"/Volumes/SystemRoot/work/soft-test.png" atomically:YES];
        NSLog(@"SIMUWEB_SOFT_OK bytes=%lu wrote=%d", (unsigned long) png.length, wrote);
    }
    return 0;
}
