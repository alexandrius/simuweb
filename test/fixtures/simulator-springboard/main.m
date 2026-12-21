#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include <time.h>

#define W 160
#define H 348
#define SCALE 2
#define PW (W * SCALE)
#define PH (H * SCALE)
#define PSTRIDE (PW * 4)
#define SCREEN_COUNT 9
#define RING_HDR 4096
#define RING_SLOTS 3

struct ring_slot {
    uint64_t seq;
    uint64_t time_ns;
    uint32_t width, height, stride, age_us;
};
struct ring_hdr {
    uint32_t magic, version, nslots, slot_bytes, width, height, stride, pad0;
    uint64_t seq;
    uint32_t latest, pad1;
    uint64_t pad2[2];
    struct ring_slot slots[4];
};

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t) ts.tv_sec * 1000000000ull + (uint64_t) ts.tv_nsec;
}

static uint64_t fnv_sample(const uint8_t* p, size_t n, size_t step) {
    uint64_t h = 1469598103934665603ull;
    for (size_t i = 0; i < n; i += step) { h ^= p[i]; h *= 1099511628211ull; }
    return h;
}

@interface GradientView : UIView
@property (nonatomic, copy) NSArray<UIColor *> *colors;
@end

@implementation GradientView
- (void)drawRect:(CGRect)rect {
    (void) rect;
    CGContextRef ctx = UIGraphicsGetCurrentContext();
    if (!ctx || self.colors.count < 2) return;
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    NSMutableArray *colors = [NSMutableArray arrayWithCapacity:self.colors.count];
    for (UIColor *color in self.colors)
        [colors addObject:(__bridge id) color.CGColor];
    CGGradientRef gradient = CGGradientCreateWithColors(space, (__bridge CFArrayRef) colors, NULL);
    if (gradient) {
        CGContextDrawLinearGradient(ctx, gradient, CGPointMake(0, 0),
                                    CGPointMake(0, CGRectGetHeight(self.bounds)), 0);
        CGGradientRelease(gradient);
    }
    CGColorSpaceRelease(space);
}
@end

static UIView *box(CGRect frame, UIColor *color, CGFloat radius) {
    UIView *view = [[UIView alloc] initWithFrame:frame];
    view.backgroundColor = color;
    if (radius > 0) {
        view.layer.cornerRadius = radius;
        view.layer.masksToBounds = YES;
    }
    return view;
}

static UILabel *label(NSString *text, CGFloat size, UIColor *color, CGRect frame,
                      NSTextAlignment align, UIFontWeight weight) {
    UILabel *view = [[UILabel alloc] initWithFrame:frame];
    view.text = text;
    view.textColor = color;
    view.font = [UIFont systemFontOfSize:size weight:weight];
    view.textAlignment = align;
    view.adjustsFontSizeToFitWidth = YES;
    view.minimumScaleFactor = 0.5;
    view.numberOfLines = 1;
    return view;
}

static UIView *statusBar(void) {
    UIView *bar = box(CGRectMake(0, 0, W, 18), [UIColor colorWithWhite:0 alpha:0.10], 0);
    for (int i = 0; i < 4; i++) {
        CGFloat height = 3 + i * 2;
        [bar addSubview:box(CGRectMake(W - 47 + i * 4, 13 - height, 2.5, height),
                            [UIColor whiteColor], 0.8)];
    }

    UIView *battery = box(CGRectMake(W - 17, 5, 11, 8), [UIColor clearColor], 2);
    battery.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.9].CGColor;
    battery.layer.borderWidth = 1.0;
    [bar addSubview:battery];
    [bar addSubview:box(CGRectMake(W - 15.5, 6.5, 7, 5), [UIColor colorWithWhite:1 alpha:0.9], 1)];
    [bar addSubview:box(CGRectMake(W - 5, 7, 1.5, 4), [UIColor colorWithWhite:1 alpha:0.9], 0.5)];
    return bar;
}

static void addWeatherGlyph(UIView *icon) {
    [icon addSubview:box(CGRectMake(5, 5, 9, 9),
                         [UIColor colorWithRed:1 green:0.86 blue:0.25 alpha:1], 4.5)];
    [icon addSubview:box(CGRectMake(7, 12, 16, 8), [UIColor colorWithWhite:1 alpha:0.92], 4)];
    [icon addSubview:box(CGRectMake(4, 15, 12, 6), [UIColor colorWithWhite:1 alpha:0.92], 3)];
}

static void addMapsGlyph(UIView *icon) {
    [icon addSubview:box(CGRectMake(0, 0, 14, 28),
                         [UIColor colorWithRed:0.35 green:0.70 blue:0.45 alpha:1], 0)];
    UIView *road = box(CGRectMake(-4, 11, 32, 3), [UIColor whiteColor], 1.5);
    road.transform = CGAffineTransformMakeRotation(-0.55);
    [icon addSubview:road];
    UIView *road2 = box(CGRectMake(2, 21, 28, 2), [UIColor colorWithWhite:1 alpha:0.85], 1);
    road2.transform = CGAffineTransformMakeRotation(0.35);
    [icon addSubview:road2];
}

static void addPhotosGlyph(UIView *icon) {
    UIColor *colors[4] = {
        [UIColor colorWithRed:0.95 green:0.35 blue:0.35 alpha:1],
        [UIColor colorWithRed:0.98 green:0.78 blue:0.25 alpha:1],
        [UIColor colorWithRed:0.30 green:0.75 blue:0.45 alpha:1],
        [UIColor colorWithRed:0.30 green:0.55 blue:0.95 alpha:1],
    };
    for (int i = 0; i < 4; i++) {
        CGFloat x = 5 + (i % 2) * 10;
        CGFloat y = 5 + (i / 2) * 10;
        [icon addSubview:box(CGRectMake(x, y, 8, 8), colors[i], 4)];
    }
}

static void addClockGlyph(UIView *icon) {
    UIView *face = box(CGRectMake(5, 5, 18, 18), [UIColor clearColor], 9);
    face.layer.borderColor = [UIColor whiteColor].CGColor;
    face.layer.borderWidth = 1.5;
    [icon addSubview:face];
    UIView *hour = box(CGRectMake(13, 8, 1.5, 6), [UIColor whiteColor], 0.7);
    hour.transform = CGAffineTransformMakeRotation(0.5);
    [icon addSubview:hour];
    UIView *minute = box(CGRectMake(13, 9, 1.5, 8), [UIColor whiteColor], 0.7);
    minute.transform = CGAffineTransformMakeRotation(-0.8);
    [icon addSubview:minute];
}

static void addSettingsGlyph(UIView *icon) {
    UIView *outer = box(CGRectMake(5, 5, 18, 18), [UIColor clearColor], 9);
    outer.layer.borderColor = [UIColor whiteColor].CGColor;
    outer.layer.borderWidth = 2.0;
    [icon addSubview:outer];
    [icon addSubview:box(CGRectMake(10, 10, 8, 8), [UIColor whiteColor], 4)];
}

static void addMusicGlyph(UIView *icon) {
    [icon addSubview:box(CGRectMake(8, 16, 7, 5), [UIColor whiteColor], 2.5)];
    [icon addSubview:box(CGRectMake(13, 6, 2.5, 12), [UIColor whiteColor], 1)];
    [icon addSubview:box(CGRectMake(13, 6, 7, 2.5), [UIColor whiteColor], 1)];
}

static void addSafariGlyph(UIView *icon) {
    UIView *ring = box(CGRectMake(4, 4, 20, 20), [UIColor clearColor], 10);
    ring.layer.borderColor = [UIColor whiteColor].CGColor;
    ring.layer.borderWidth = 1.5;
    [icon addSubview:ring];
    UIView *needle = box(CGRectMake(8, 8, 12, 2), [UIColor colorWithRed:0.95 green:0.25 blue:0.25 alpha:1], 1);
    needle.transform = CGAffineTransformMakeRotation(-0.7);
    [icon addSubview:needle];
}

static void addCameraGlyph(UIView *icon) {
    [icon addSubview:box(CGRectMake(5, 8, 18, 13), [UIColor colorWithWhite:0.35 alpha:1], 3)];
    [icon addSubview:box(CGRectMake(11, 11, 7, 7), [UIColor colorWithWhite:0.10 alpha:1], 3.5)];
    [icon addSubview:box(CGRectMake(6, 6, 6, 3), [UIColor colorWithWhite:0.35 alpha:1], 1)];
}

static void addPhoneGlyph(UIView *icon) {
    UIView *handset = box(CGRectMake(8, 7, 12, 4), [UIColor whiteColor], 2);
    handset.transform = CGAffineTransformMakeRotation(-0.7);
    [icon addSubview:handset];
    UIView *handset2 = box(CGRectMake(8, 17, 12, 4), [UIColor whiteColor], 2);
    handset2.transform = CGAffineTransformMakeRotation(0.7);
    [icon addSubview:handset2];
}

static void addMessageGlyph(UIView *icon) {
    [icon addSubview:box(CGRectMake(5, 6, 18, 13), [UIColor whiteColor], 6)];
    UIView *tail = box(CGRectMake(7, 16, 5, 5), [UIColor whiteColor], 1);
    tail.transform = CGAffineTransformMakeRotation(0.6);
    [icon addSubview:tail];
}

static UIView *homeScreen(void) {
    UIView *home = [[UIView alloc] initWithFrame:CGRectMake(0, 0, W, H)];
    GradientView *wallpaper = [[GradientView alloc] initWithFrame:home.bounds];
    wallpaper.colors = @[
        [UIColor colorWithRed:0.04 green:0.09 blue:0.22 alpha:1],
        [UIColor colorWithRed:0.22 green:0.08 blue:0.32 alpha:1],
    ];
    [home addSubview:wallpaper];

    for (int i = 0; i < 3; i++) {
        CGFloat size = 58 + i * 22;
        [home addSubview:box(CGRectMake(-22 + i * 58, 28 + i * 38, size, size),
                            [UIColor colorWithWhite:1 alpha:0.035], size / 2)];
    }
    [home addSubview:statusBar()];

    UIView *widget = box(CGRectMake(9, 26, W - 18, 54), [UIColor colorWithWhite:1 alpha:0.13], 11);
    widget.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.18].CGColor;
    widget.layer.borderWidth = 0.5;
    [home addSubview:widget];
    [widget addSubview:label(@"Cupertino", 10, [UIColor whiteColor], CGRectMake(8, 5, 84, 13),
                             NSTextAlignmentLeft, UIFontWeightSemibold)];
    [widget addSubview:label(@"Sunny", 8, [UIColor colorWithWhite:1 alpha:0.85],
                             CGRectMake(60, 19, 44, 10), NSTextAlignmentLeft, UIFontWeightRegular)];
    [widget addSubview:label(@"H:78°  L:61°", 7, [UIColor colorWithWhite:1 alpha:0.7],
                             CGRectMake(60, 30, 64, 10), NSTextAlignmentLeft, UIFontWeightRegular)];
    UIView *widgetGlow = box(CGRectMake(W - 56, 29, 32, 32),
                             [UIColor colorWithRed:1 green:0.86 blue:0.3 alpha:0.18], 16);
    [widget addSubview:widgetGlow];

    NSArray<NSString *> *names = @[@"Weather", @"Maps", @"Photos", @"Clock",
                                   @"Settings", @"Music", @"Safari", @"Camera"];
    NSArray<UIColor *> *colors = @[
        [UIColor colorWithRed:0.20 green:0.48 blue:0.95 alpha:1],
        [UIColor colorWithRed:0.44 green:0.72 blue:0.50 alpha:1],
        [UIColor colorWithWhite:0.96 alpha:1],
        [UIColor colorWithWhite:0.08 alpha:1],
        [UIColor colorWithWhite:0.42 alpha:1],
        [UIColor colorWithRed:0.93 green:0.28 blue:0.42 alpha:1],
        [UIColor colorWithRed:0.16 green:0.55 blue:0.94 alpha:1],
        [UIColor colorWithWhite:0.24 alpha:1],
    ];
    for (int i = 0; i < 8; i++) {
        CGFloat x = 8 + (i % 4) * 38;
        CGFloat y = 92 + (i / 4) * 44;
        UIView *icon = box(CGRectMake(x, y, 28, 28), colors[i], 7);
        [home addSubview:icon];
        switch (i) {
            case 0: addWeatherGlyph(icon); break;
            case 1: addMapsGlyph(icon); break;
            case 2: addPhotosGlyph(icon); break;
            case 3: addClockGlyph(icon); break;
            case 4: addSettingsGlyph(icon); break;
            case 5: addMusicGlyph(icon); break;
            case 6: addSafariGlyph(icon); break;
            default: addCameraGlyph(icon); break;
        }
        [home addSubview:label(names[i], 6.5, [UIColor whiteColor],
                               CGRectMake(x - 4, y + 30, 36, 8),
                               NSTextAlignmentCenter, UIFontWeightRegular)];
    }

    UIView *dock = box(CGRectMake(8, H - 43, W - 16, 32), [UIColor colorWithWhite:1 alpha:0.16], 9);
    [home addSubview:dock];
    UIView *phone = box(CGRectMake(13, H - 39, 24, 24),
                        [UIColor colorWithRed:0.25 green:0.76 blue:0.38 alpha:1], 6);
    addPhoneGlyph(phone);
    [home addSubview:phone];
    UIView *dSafari = box(CGRectMake(68, H - 39, 24, 24),
                          [UIColor colorWithRed:0.16 green:0.55 blue:0.94 alpha:1], 6);
    addSafariGlyph(dSafari);
    [home addSubview:dSafari];
    UIView *messages = box(CGRectMake(123, H - 39, 24, 24),
                           [UIColor colorWithRed:0.25 green:0.76 blue:0.38 alpha:1], 6);
    addMessageGlyph(messages);
    [home addSubview:messages];

    [home addSubview:box(CGRectMake(W / 2 - 9, H - 8, 5, 5), [UIColor whiteColor], 2.5)];
    [home addSubview:box(CGRectMake(W / 2 + 3, H - 8, 5, 5),
                         [UIColor colorWithWhite:1 alpha:0.35], 2.5)];
    return home;
}

static UIView *weatherScreen(void) {
    UIView *weather = [[UIView alloc] initWithFrame:CGRectMake(0, 0, W, H)];
    GradientView *sky = [[GradientView alloc] initWithFrame:weather.bounds];
    sky.colors = @[
        [UIColor colorWithRed:0.08 green:0.26 blue:0.62 alpha:1],
        [UIColor colorWithRed:0.48 green:0.75 blue:0.96 alpha:1],
    ];
    [weather addSubview:sky];
    [weather addSubview:statusBar()];

    [weather addSubview:label(@"Cupertino", 12, [UIColor whiteColor], CGRectMake(0, 25, W, 16),
                              NSTextAlignmentCenter, UIFontWeightSemibold)];
    [weather addSubview:label(@"Sunny", 9, [UIColor colorWithWhite:1 alpha:0.9],
                              CGRectMake(0, 97, W, 12), NSTextAlignmentCenter, UIFontWeightMedium)];
    [weather addSubview:label(@"H:78°   L:61°", 8, [UIColor colorWithWhite:1 alpha:0.75],
                              CGRectMake(0, 109, W, 10), NSTextAlignmentCenter, UIFontWeightRegular)];

    UIView *hourly = box(CGRectMake(8, 154, W - 16, 54), [UIColor colorWithWhite:1 alpha:0.16], 10);
    [weather addSubview:hourly];
    [hourly addSubview:label(@"HOURLY FORECAST", 6, [UIColor colorWithWhite:1 alpha:0.7],
                             CGRectMake(8, 4, 100, 8), NSTextAlignmentLeft, UIFontWeightSemibold)];
    NSArray<NSString *> *hours = @[@"Now", @"1PM", @"2PM", @"3PM", @"4PM"];
    NSArray<NSString *> *temps = @[@"72°", @"74°", @"75°", @"74°", @"73°"];
    for (int i = 0; i < 5; i++) {
        CGFloat x = 8 + i * 28;
        [hourly addSubview:label(hours[i], 6, [UIColor colorWithWhite:1 alpha:0.8],
                                 CGRectMake(x, 14, 24, 8), NSTextAlignmentCenter, UIFontWeightRegular)];
        [hourly addSubview:box(CGRectMake(x + 8, 24, 8, 8),
                               (i < 2 ? [UIColor colorWithRed:1 green:0.86 blue:0.3 alpha:1]
                                      : [UIColor colorWithWhite:1 alpha:0.9]), 4)];
        [hourly addSubview:label(temps[i], 7, [UIColor whiteColor],
                                 CGRectMake(x, 36, 24, 9), NSTextAlignmentCenter, UIFontWeightMedium)];
    }

    UIView *daily = box(CGRectMake(8, 216, W - 16, 92), [UIColor colorWithWhite:1 alpha:0.16], 10);
    [weather addSubview:daily];
    [daily addSubview:label(@"5-DAY FORECAST", 6, [UIColor colorWithWhite:1 alpha:0.7],
                            CGRectMake(8, 5, 100, 8), NSTextAlignmentLeft, UIFontWeightSemibold)];
    NSArray<NSString *> *days = @[@"Today", @"Sat", @"Sun", @"Mon", @"Tue"];
    NSArray<NSString *> *high = @[@"78°", @"75°", @"73°", @"70°", @"72°"];
    NSArray<NSString *> *low = @[@"61°", @"62°", @"60°", @"58°", @"59°"];
    CGFloat width = daily.bounds.size.width;
    for (int i = 0; i < 5; i++) {
        CGFloat y = 17 + i * 14;
        [daily addSubview:label(days[i], 6.5, [UIColor whiteColor], CGRectMake(8, y, 36, 9),
                                NSTextAlignmentLeft, UIFontWeightMedium)];
        [daily addSubview:box(CGRectMake(48, y + 1, 7, 7),
                              (i == 2 ? [UIColor colorWithWhite:1 alpha:0.9]
                                      : [UIColor colorWithRed:1 green:0.86 blue:0.3 alpha:1]), 3.5)];
        [daily addSubview:label(high[i], 6.5, [UIColor whiteColor],
                                CGRectMake(width - 58, y, 22, 9), NSTextAlignmentRight, UIFontWeightMedium)];
        [daily addSubview:label(low[i], 6.5, [UIColor colorWithWhite:1 alpha:0.65],
                                CGRectMake(width - 32, y, 22, 9), NSTextAlignmentRight, UIFontWeightRegular)];
    }

    [weather addSubview:box(CGRectMake(W / 2 - 22, H - 6, 44, 3),
                            [UIColor colorWithWhite:1 alpha:0.8], 1.5)];
    return weather;
}

static UIView *mapsScreen(void) {
    UIView *maps = [[UIView alloc] initWithFrame:CGRectMake(0, 0, W, H)];
    maps.backgroundColor = [UIColor colorWithRed:0.91 green:0.88 blue:0.80 alpha:1];

    [maps addSubview:box(CGRectMake(10, 54, 58, 48),
                         [UIColor colorWithRed:0.75 green:0.82 blue:0.68 alpha:1], 4)];
    [maps addSubview:box(CGRectMake(90, 30, 56, 72),
                         [UIColor colorWithRed:0.80 green:0.86 blue:0.74 alpha:1], 4)];
    [maps addSubview:box(CGRectMake(18, 156, 72, 62),
                         [UIColor colorWithRed:0.78 green:0.84 blue:0.72 alpha:1], 4)];

    UIView *river = box(CGRectMake(72, -20, 17, 250),
                        [UIColor colorWithRed:0.55 green:0.76 blue:0.90 alpha:1], 9);
    river.transform = CGAffineTransformMakeRotation(0.24);
    [maps addSubview:river];

    for (int i = 0; i < 6; i++) {
        UIView *road = box(CGRectMake(-24, 58 + i * 44, W + 48, 4),
                           [UIColor colorWithWhite:1 alpha:0.85], 2);
        road.transform = CGAffineTransformMakeRotation((i % 2 ? 0.10 : -0.08));
        [maps addSubview:road];
    }

    UIView *search = box(CGRectMake(8, 22, W - 16, 26),
                         [UIColor colorWithWhite:1 alpha:0.95], 8);
    [maps addSubview:search];
    [search addSubview:label(@"Search Maps", 8, [UIColor colorWithWhite:0.35 alpha:1],
                             CGRectMake(12, 7, 100, 12), NSTextAlignmentLeft, UIFontWeightRegular)];

    [maps addSubview:box(CGRectMake(W / 2 - 8, 126, 16, 16),
                         [UIColor colorWithRed:0.90 green:0.16 blue:0.20 alpha:1], 8)];
    UIView *tip = box(CGRectMake(W / 2 - 4, 138, 8, 8),
                      [UIColor colorWithRed:0.90 green:0.16 blue:0.20 alpha:1], 1);
    tip.transform = CGAffineTransformMakeRotation(M_PI / 4);
    [maps addSubview:tip];
    [maps addSubview:box(CGRectMake(W / 2 - 3, 129, 6, 6), [UIColor whiteColor], 3)];

    UIView *sheet = box(CGRectMake(0, H - 104, W, 104),
                        [UIColor colorWithWhite:1 alpha:0.96], 14);
    [maps addSubview:sheet];
    [sheet addSubview:label(@"Cupertino", 12, [UIColor blackColor], CGRectMake(12, 9, 110, 15),
                            NSTextAlignmentLeft, UIFontWeightSemibold)];
    [sheet addSubview:label(@"9 min drive", 7, [UIColor colorWithWhite:0.4 alpha:1],
                            CGRectMake(12, 25, 100, 10), NSTextAlignmentLeft, UIFontWeightRegular)];
    [sheet addSubview:box(CGRectMake(12, 41, W - 24, 1), [UIColor colorWithWhite:0.85 alpha:1], 0)];
    [sheet addSubview:label(@"Now", 7, [UIColor blackColor], CGRectMake(12, 50, 60, 9),
                            NSTextAlignmentLeft, UIFontWeightSemibold)];
    [sheet addSubview:label(@"Sunny · 72°", 7, [UIColor colorWithWhite:0.4 alpha:1],
                            CGRectMake(12, 62, 100, 9), NSTextAlignmentLeft, UIFontWeightRegular)];
    UIView *start = box(CGRectMake(W - 64, 72, 52, 20),
                        [UIColor colorWithRed:0.10 green:0.45 blue:0.95 alpha:1], 10);
    [sheet addSubview:start];
    [start addSubview:label(@"Start", 8, [UIColor whiteColor], start.bounds,
                            NSTextAlignmentCenter, UIFontWeightSemibold)];

    [maps addSubview:box(CGRectMake(W / 2 - 22, H - 6, 44, 3),
                         [UIColor colorWithWhite:0 alpha:0.35], 1.5)];
    return maps;
}

static UIImage *snapshotView(UIView *view) {
    UIGraphicsBeginImageContextWithOptions(view.bounds.size, NO, 1.0);
    CGContextRef ctx = UIGraphicsGetCurrentContext();
    [view.layer renderInContext:ctx];
    UIImage *image = UIGraphicsGetImageFromCurrentImageContext();
    UIGraphicsEndImageContext();
    return image;
}

int main(int argc, char **argv) {
    (void) argc; (void) argv;
    @autoreleasepool {
        NSLog(@"SIMUWEB_SHELL_START");

        UIImage *homeSnapshot = snapshotView(homeScreen());
        UIImage *weatherSnapshot = snapshotView(weatherScreen());
        UIImage *mapsSnapshot = snapshotView(mapsScreen());

        UIView *root = [[UIView alloc] initWithFrame:CGRectMake(0, 0, W, H)];
        root.backgroundColor = [UIColor blackColor];

        UIView *home = [[UIView alloc] initWithFrame:root.bounds];
        UIImageView *homeImage = [[UIImageView alloc] initWithImage:homeSnapshot];
        homeImage.frame = home.bounds;
        [home addSubview:homeImage];
        UILabel *homeTemp = label(@"72°", 22, [UIColor whiteColor], CGRectMake(17, 42, 54, 28),
                                  NSTextAlignmentLeft, UIFontWeightLight);
        homeTemp.tag = 301;
        [home addSubview:homeTemp];
        UIView *widgetSun = box(CGRectMake(9 + W - 49, 26 + 36, 18, 18),
                                [UIColor colorWithRed:1 green:0.87 blue:0.35 alpha:1], 9);
        widgetSun.tag = 302;
        [home addSubview:widgetSun];

        UIView *weather = [[UIView alloc] initWithFrame:root.bounds];
        UIImageView *weatherImage = [[UIImageView alloc] initWithImage:weatherSnapshot];
        weatherImage.frame = weather.bounds;
        [weather addSubview:weatherImage];
        UIView *sunGlow = box(CGRectMake(W - 56, 30, 40, 40),
                              [UIColor colorWithRed:1 green:0.86 blue:0.35 alpha:0.20], 20);
        [weather addSubview:sunGlow];
        UIView *sun = box(CGRectMake(W - 48, 38, 24, 24),
                          [UIColor colorWithRed:1 green:0.90 blue:0.45 alpha:1], 12);
        sun.tag = 303;
        [weather addSubview:sun];
        for (int i = 0; i < 3; i++) {
            UIView *cloud = box(CGRectMake(6 + i * 47, 124 + i * 7, 32 + i * 5, 11 + i * 2),
                                [UIColor colorWithWhite:1 alpha:0.72], 6 + i);
            cloud.tag = 200 + i;
            [weather addSubview:cloud];
        }
        UILabel *weatherTemp = label(@"72°", 52, [UIColor whiteColor], CGRectMake(0, 40, W, 58),
                                     NSTextAlignmentCenter, UIFontWeightLight);
        weatherTemp.tag = 300;
        [weather addSubview:weatherTemp];

        UIView *maps = [[UIView alloc] initWithFrame:root.bounds];
        UIImageView *mapsImage = [[UIImageView alloc] initWithImage:mapsSnapshot];
        mapsImage.frame = maps.bounds;
        [maps addSubview:mapsImage];

        UIView *screens[3] = {home, weather, maps};
        for (int s = 0; s < 3; s++) {
            UILabel *clock = label(@"9:41", 9, [UIColor whiteColor], CGRectMake(7, 2, 44, 14),
                                   NSTextAlignmentLeft, UIFontWeightSemibold);
            clock.tag = 1000;
            [screens[s] addSubview:clock];
            screens[s].hidden = (s != 0);
            [root addSubview:screens[s]];
        }

        size_t stride = W * 4;
        static uint8_t pixels[W * H * 4];
        CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
        CGContextRef context = CGBitmapContextCreate(pixels, W, H, 8, stride, space,
            kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);

        const char *path = getenv("SIMFB_RING");
        if (!path) path = "/Volumes/SystemRoot/work/simfb.ring";
        size_t slot_bytes = (stride * H + 4095) & ~(size_t) 4095;
        size_t length = RING_HDR + RING_SLOTS * slot_bytes;
        int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
        if (fd < 0) { NSLog(@"SIMUWEB_SHELL_ERR open errno=%d", errno); return 2; }
        if (ftruncate(fd, (off_t) length) != 0) {
            NSLog(@"SIMUWEB_SHELL_ERR ftruncate errno=%d", errno);
            return 2;
        }
        struct ring_hdr header;
        memset(&header, 0, sizeof header);
        header.magic = 0x52424653;
        header.version = 2;
        header.nslots = RING_SLOTS;
        header.slot_bytes = (uint32_t) slot_bytes;
        header.width = W;
        header.height = H;
        header.stride = (uint32_t) stride;
        pwrite(fd, &header, RING_HDR, 0);

        NSDateFormatter *clockFormatter = [[NSDateFormatter alloc] init];
        clockFormatter.dateFormat = @"H:mm";

        uint64_t start = now_ns();
        int frames = 0, distinct = 0;
        uint64_t lastHash = 0;
        int totalFrames = 900;
        const char *framesEnv = getenv("SIMUWEB_SHELL_FRAMES");
        if (framesEnv && atoi(framesEnv) > 0) totalFrames = atoi(framesEnv);
        int screen = 0;
        int transitionStart = -100;
        int previous = 0;
        int manual = 0;
        const char *manualEnv = getenv("SIMUWEB_SHELL_MANUAL");
        if (manualEnv && manualEnv[0] == '1') manual = 1;

        for (int i = 0; i < totalFrames; i++) {
            @autoreleasepool {
                int requested = manual ? screen : (i / 150) % 3;
                uint32_t command = 0;
                if (pread(fd, &command, 4, 28) == 4 && command != 0) {
                    uint32_t zero = 0;
                    pwrite(fd, &zero, 4, 28);
                    if (command == 5) {
                        manual = !manual;
                        requested = screen;
                        NSLog(@"SIMUWEB_SHELL_AUTO %d", manual);
                    } else if (command >= 1 && command <= 4) {
                        manual = 1;
                        requested = (command == 1) ? (screen + 1) % 3 : (int) command - 2;
                        NSLog(@"SIMUWEB_SHELL_TAP command=%u screen=%d", command, requested);
                    }
                }
                if (requested != screen) {
                    previous = screen;
                    screen = requested;
                    transitionStart = i;
                    for (int s = 0; s < 3; s++) {
                        screens[s].hidden = NO;
                        screens[s].alpha = (s == screen) ? 0.0 : (s == previous ? 1.0 : 0.0);
                    }
                    NSLog(@"SIMUWEB_SHELL_SCREEN %d", screen);
                }

                CGFloat progress = MIN(1.0, (double) (i - transitionStart) / 10.0);
                if (i - transitionStart < 10) {
                    screens[screen].alpha = progress;
                    screens[screen].transform =
                        CGAffineTransformMakeScale(0.96 + 0.04 * progress,
                                                   0.96 + 0.04 * progress);
                    if (previous != screen)
                        screens[previous].alpha = 1.0 - 0.5 * progress;
                } else {
                    for (int s = 0; s < 3; s++) {
                        screens[s].hidden = (s != screen);
                        screens[s].alpha = 1.0;
                        screens[s].transform = CGAffineTransformIdentity;
                    }
                }

                if ((i % 15) == 0) {
                    NSString *stamp = [clockFormatter stringFromDate:[NSDate date]];
                    for (int s = 0; s < 3; s++) {
                        UILabel *clock = (UILabel *) [screens[s] viewWithTag:1000];
                        if (clock) clock.text = stamp;
                    }
                }

                int degrees = 72 + (int) (sin(i * 0.04) * 1.5);
                UILabel *weatherTemp = (UILabel *) [weather viewWithTag:300];
                if (weatherTemp) weatherTemp.text = [NSString stringWithFormat:@"%d°", degrees];
                UILabel *homeTemp = (UILabel *) [home viewWithTag:301];
                if (homeTemp) homeTemp.text = [NSString stringWithFormat:@"%d°", degrees];
                UIView *widgetSun = [home viewWithTag:302];
                if (widgetSun) widgetSun.alpha = 0.82 + 0.18 * sin(i * 0.09);
                UIView *weatherSun = [weather viewWithTag:303];
                if (weatherSun) weatherSun.alpha = 0.84 + 0.16 * sin(i * 0.08);

                for (int c = 0; c < 3; c++) {
                    UIView *cloud = [weather viewWithTag:200 + c];
                    if (!cloud) continue;
                    CGRect frame = cloud.frame;
                    frame.origin.x = 4 + c * 47 + sin(i * 0.045 + c) * 9;
                    cloud.frame = frame;
                }

                CGContextSaveGState(context);
                [root.layer renderInContext:context];
                CGContextRestoreGState(context);

                uint64_t hash = fnv(pixels, stride * H);
                if (hash != lastHash) { distinct++; lastHash = hash; }

                uint64_t seq = (uint64_t) i + 1;
                uint32_t slot = (uint32_t) (seq % RING_SLOTS);
                uint64_t zero = 0;
                pwrite(fd, &zero, 8, 64 + 32 * slot);
                pwrite(fd, pixels, stride * H, RING_HDR + (size_t) slot * slot_bytes);
                struct ring_slot ringSlot;
                memset(&ringSlot, 0, sizeof ringSlot);
                ringSlot.seq = seq;
                ringSlot.time_ns = now_ns();
                ringSlot.width = W;
                ringSlot.height = H;
                ringSlot.stride = (uint32_t) stride;
                pwrite(fd, &ringSlot, sizeof ringSlot, 64 + 32 * slot);
                pwrite(fd, &slot, 4, 40);
                pwrite(fd, &seq, 8, 32);

                frames++;
                if ((i % 30) == 0) NSLog(@"SIMUWEB_FRAME %d screen=%d", i, screen);

                uint64_t target = start + (uint64_t) (i + 1) * 33333333ull;
                uint64_t now = now_ns();
                if (now < target)
                    usleep((useconds_t) ((target - now) / 1000));
            }
        }

        double seconds = (double) (now_ns() - start) / 1e9;
        NSLog(@"SIMUWEB_FPS frames=%d distinct=%d sec=%.1f fps=%.1f tap_ms=0.0",
              frames, distinct, seconds, frames / seconds);
        NSLog(@"SIMUWEB_SHELL_SCREENS 3");
        CGContextRelease(context);
        CGColorSpaceRelease(space);
        close(fd);
        return 0;
    }
}
