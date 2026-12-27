// SimuWeb compatibility shims for the React Native Fabric renderer.
//
// 1) CoreAnimation image-contents limit
// The simulator's CoreAnimation drops frames when a layer's CGImage contents
// cross the 4 KiB image-data threshold (>= 1024 RGBA pixels): small border
// images work, while a 33x33 rounded-border image leaves the whole app scene
// frozen. React Native draws rounded borders into a resizable CGImage layer;
// with a large corner radius that image exceeds the limit.
//
// Force Fabric's native CoreAnimation border/background path while
// invalidateLayer runs (clipsToBounds makes RCTViewComponentView choose it),
// and shrink any remaining auxiliary CGImage layers (e.g. non-uniform border
// images) below the limit while preserving their displayed size.
//
// 2) iOS 26+ scroll edge effects
// UIScrollView automatically installs private ScrollEdgeEffect views backed
// by CABackdropLayer / LumaTracker layers. In this simulator those backdrop
// layers freeze app frame delivery, leaving any ScrollView-based screen blank
// (e.g. the workspace React Native app). Strip the overlay subviews after each
// UIScrollView layout pass.

#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#import <objc/message.h>

static void (*g_orig_invalidate_layer)(id, SEL);
static void (*g_orig_scrollview_layout)(id, SEL);

static void shrink_layer_contents(CALayer *layer)
{
  id contents = layer.contents;
  if (!contents) return;
  if (CFGetTypeID((__bridge CFTypeRef)contents) != CGImageGetTypeID()) return;
  CGImageRef image = (__bridge CGImageRef)contents;
  const size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image);
  if (!w || !h || w * h < 1024) return;

  const double scale = sqrt(900.0 / (double)(w * h));
  const size_t nw = MAX((size_t)1, (size_t)floor((double)w * scale));
  const size_t nh = MAX((size_t)1, (size_t)floor((double)h * scale));
  CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate(NULL, nw, nh, 8, 0, space,
                                           (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  if (!ctx) {
    CGColorSpaceRelease(space);
    return;
  }
  CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
  CGContextDrawImage(ctx, CGRectMake(0, 0, nw, nh), image);
  CGImageRef small = CGBitmapContextCreateImage(ctx);
  CGContextRelease(ctx);
  CGColorSpaceRelease(space);
  if (!small) return;

  const CGFloat oldScale = layer.contentsScale > 0 ? layer.contentsScale : 1.0;
  layer.contents = (__bridge id)small;
  layer.contentsScale = oldScale * (CGFloat)scale;
  CFRelease(small);
}

static void rn_fixed_invalidate_layer(id self, SEL _cmd)
{
  UIView *view = (UIView *)self;
  UIView *container = nil;
  SEL currentSel = sel_registerName("currentContainerView");
  if ([self respondsToSelector:currentSel]) {
    container = ((UIView *(*)(id, SEL))objc_msgSend)(self, currentSel);
  }
  if (![container isKindOfClass:[UIView class]]) container = view;

  const BOOL oldClips = container.clipsToBounds;
  CALayer *oldMask = container.layer.mask;
  container.clipsToBounds = YES;
  g_orig_invalidate_layer(self, _cmd);
  if (!oldClips) {
    container.clipsToBounds = NO;
    container.layer.mask = oldMask;
  }

  for (CALayer *sublayer in [view.layer.sublayers copy] ?: @[]) {
    if (sublayer.delegate == nil) shrink_layer_contents(sublayer);
  }
}

static void rn_strip_scroll_edge_views(UIView *view)
{
  for (UIView *sub in [view.subviews copy]) {
    rn_strip_scroll_edge_views(sub);
    NSString *cls = NSStringFromClass([sub class]);
    if ([cls containsString:@"ScrollEdgeEffect"] ||
        [cls containsString:@"BackdropView"] ||
        [cls containsString:@"LumaTracker"]) {
      sub.hidden = YES;
      sub.layer.hidden = YES;
      [sub removeFromSuperview];
    }
  }
}

static void rn_fixed_scrollview_layout(id self, SEL _cmd)
{
  g_orig_scrollview_layout(self, _cmd);
  rn_strip_scroll_edge_views((UIView *)self);
}

void simuweb_install_rn_fixes(void)
{
  static BOOL installed = NO;
  if (installed) return;
  Class cls = objc_getClass("RCTViewComponentView");
  if (!cls) {
    cls = NSClassFromString(@"RCTViewComponentView");
  }
  if (!cls) {
    NSLog(@"RN_FIXES missing RCTViewComponentView");
    return;
  }
  Method method = class_getInstanceMethod(cls, sel_registerName("invalidateLayer"));
  if (!method) {
    NSLog(@"RN_FIXES missing invalidateLayer");
    return;
  }
  g_orig_invalidate_layer = (void *)method_getImplementation(method);
  method_setImplementation(method, (IMP)rn_fixed_invalidate_layer);

  Method uvLayout = class_getInstanceMethod([UIScrollView class], sel_registerName("layoutSubviews"));
  if (uvLayout) {
    g_orig_scrollview_layout = (void *)method_getImplementation(uvLayout);
    method_setImplementation(uvLayout, (IMP)rn_fixed_scrollview_layout);
  }

  installed = YES;
  NSLog(@"RN_FIXES installed");
}
