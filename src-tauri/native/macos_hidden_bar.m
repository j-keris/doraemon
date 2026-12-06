#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ImageIO/ImageIO.h>
#import <dispatch/dispatch.h>
#include <dlfcn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// event_kind:
//   1 = toggle clicked
//   2 = toggle hovered (after debounce)
//   3 = collapsed state changed (auto-collapse or safety rollback)
//   4 = subbar outside click / dismiss requested
typedef void (*DoraHiddenBarEventCallback)(
    int32_t event_kind,
    bool collapsed,
    bool option_held,
    double ax,
    double ay,
    double aw,
    double ah
);

typedef CGImageRef (*DoraCGWindowListCreateImageFn)(
    CGRect screenBounds,
    CGWindowListOption listOption,
    CGWindowID windowID,
    CGWindowImageOption imageOption
);

static const CGFloat kDoraSeparatorExpandedLen = 14.0;
static const CGFloat kDoraAlwaysSepExpandedLen = 16.0;
static const CGFloat kDoraSeparatorCollapsedLen = 10000.0;
static const CGFloat kDoraToggleLen = 22.0;

static char *hb_dup_nsstring_utf8(NSString *str) {
    if (!str) return NULL;
    const char *utf8 = [str UTF8String];
    if (!utf8) return NULL;
    size_t len = strlen(utf8);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return NULL;
    memcpy(copy, utf8, len + 1);
    return copy;
}

static void hb_run_on_main_sync(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

static CGRect hb_cocoa_rect_to_top_left(NSRect r) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    CGFloat primaryH = (screens && screens.count > 0) ? screens[0].frame.size.height : 0.0;
    return CGRectMake(r.origin.x, primaryH - (r.origin.y + r.size.height), r.size.width, r.size.height);
}

static DoraCGWindowListCreateImageFn hb_resolve_window_image_fn(void) {
    static DoraCGWindowListCreateImageFn fn = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        fn = (DoraCGWindowListCreateImageFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    });
    return fn;
}

static BOOL hb_cgimage_has_visible_pixels(CGImageRef cgImg) {
    size_t w = CGImageGetWidth(cgImg);
    size_t h = CGImageGetHeight(cgImg);
    if (w == 0 || h == 0) return NO;
    // Sample down to at most 64x32 to check alpha cheaply.
    size_t sw = w > 64 ? 64 : w;
    size_t sh = h > 32 ? 32 : h;
    size_t bytesPerRow = sw * 4;
    uint8_t *buf = (uint8_t *)calloc(sh, bytesPerRow);
    if (!buf) return YES;
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(
        buf, sw, sh, 8, bytesPerRow, cs,
        (CGBitmapInfo)(kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big)
    );
    CGColorSpaceRelease(cs);
    if (!ctx) {
        free(buf);
        return YES;
    }
    CGContextDrawImage(ctx, CGRectMake(0, 0, sw, sh), cgImg);
    CGContextRelease(ctx);
    BOOL visible = NO;
    size_t total = sw * sh;
    for (size_t i = 0; i < total; i++) {
        if (buf[i * 4 + 3] > 12) {
            visible = YES;
            break;
        }
    }
    free(buf);
    return visible;
}

static NSString *hb_png_data_url_from_cgimage(CGImageRef cgImg) {
    if (!cgImg) return nil;
    size_t w = CGImageGetWidth(cgImg);
    size_t h = CGImageGetHeight(cgImg);
    if (w == 0 || h == 0 || w > 1024 || h > 256) return nil;
    if (!hb_cgimage_has_visible_pixels(cgImg)) return nil;

    // Encode via ImageIO so PNG serialization stays thread-safe off the main thread.
    NSMutableData *png = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)png,
        CFSTR("public.png"),
        1,
        NULL
    );
    if (!dest) return nil;
    CGImageDestinationAddImage(dest, cgImg, NULL);
    bool finalized = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    if (!finalized || png.length == 0 || png.length > 512 * 1024) return nil;
    NSString *b64 = [png base64EncodedStringWithOptions:0];
    return b64.length > 0 ? [@"data:image/png;base64," stringByAppendingString:b64] : nil;
}

static NSString *hb_app_icon_data_url_for_pid_on_main(pid_t pid) {
    if (pid <= 0) return nil;
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    NSURL *url = app.bundleURL ?: app.executableURL;
    if (!url || !url.path) return nil;
    NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:url.path];
    if (!icon) return nil;

    const NSInteger px = 44;
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
        initWithBitmapDataPlanes:NULL
                      pixelsWide:px
                      pixelsHigh:px
                   bitsPerSample:8
                 samplesPerPixel:4
                        hasAlpha:YES
                        isPlanar:NO
                  colorSpaceName:NSDeviceRGBColorSpace
                     bytesPerRow:0
                    bitsPerPixel:0];
    if (!bitmap) return nil;
    bitmap.size = NSMakeSize(px, px);

    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext *ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
    if (ctx) {
        [NSGraphicsContext setCurrentContext:ctx];
        ctx.imageInterpolation = NSImageInterpolationHigh;
        [icon drawInRect:NSMakeRect(0, 0, px, px)
                fromRect:NSZeroRect
               operation:NSCompositingOperationCopy
                fraction:1.0];
    }
    [NSGraphicsContext restoreGraphicsState];

    NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!png || png.length == 0) return nil;
    NSString *b64 = [png base64EncodedStringWithOptions:0];
    return b64.length > 0 ? [@"data:image/png;base64," stringByAppendingString:b64] : nil;
}

@class DoraHiddenBarController;

@interface DoraHoverTrackerView : NSView
@property (nonatomic, weak, nullable) id target;
@property (nonatomic, nullable) SEL enterAction;
@property (nonatomic, nullable) SEL exitAction;
@end

@implementation DoraHoverTrackerView

- (NSView *)hitTest:(NSPoint)point {
    (void)point;
    // Let clicks pass straight through to NSStatusBarButton.
    return nil;
}

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in [self.trackingAreas copy]) {
        [self removeTrackingArea:area];
    }
    NSTrackingAreaOptions opts =
        NSTrackingMouseEnteredAndExited |
        NSTrackingActiveAlways |
        NSTrackingInVisibleRect;
    NSTrackingArea *area = [[NSTrackingArea alloc] initWithRect:self.bounds
                                                        options:opts
                                                          owner:self
                                                       userInfo:nil];
    [self addTrackingArea:area];
}

- (void)mouseEntered:(NSEvent *)event {
    (void)event;
    if (self.target && self.enterAction) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [self.target performSelector:self.enterAction];
#pragma clang diagnostic pop
    }
}

- (void)mouseExited:(NSEvent *)event {
    (void)event;
    if (self.target && self.exitAction) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [self.target performSelector:self.exitAction];
#pragma clang diagnostic pop
    }
}

@end

@interface DoraHiddenBarController : NSObject
@property (nonatomic, strong, nullable) NSStatusItem *toggleItem;
@property (nonatomic, strong, nullable) NSStatusItem *separatorItem;
@property (nonatomic, strong, nullable) NSStatusItem *alwaysSeparatorItem;
@property (nonatomic, strong, nullable) DoraHoverTrackerView *hoverView;
@property (nonatomic, strong, nullable) NSTimer *hoverTimer;
@property (nonatomic, strong, nullable) NSTimer *autoCollapseTimer;
@property (nonatomic, strong, nullable) id dismissMonitor;

@property (nonatomic) BOOL enabled;
@property (nonatomic) BOOL collapsed;
@property (nonatomic) BOOL alwaysHiddenEnabled;
@property (nonatomic) BOOL revealAlwaysHidden;
@property (nonatomic, copy) NSString *triggerStyle;
@property (nonatomic) BOOL hoverExpand;
@property (nonatomic) int32_t autoCollapseSecs;
@property (nonatomic) BOOL subbarMode;

@property (nonatomic) BOOL subbarVisible;
@property (nonatomic) BOOL subbarPinned;
@property (nonatomic) CGRect subbarFrame;

@property (nonatomic) DoraHiddenBarEventCallback callback;
@end

@implementation DoraHiddenBarController

+ (instancetype)shared {
    static DoraHiddenBarController *inst = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        inst = [[DoraHiddenBarController alloc] init];
        inst.triggerStyle = @"chevron";
    });
    return inst;
}

- (NSImage *)makeSeparatorImageDouble:(BOOL)isDouble {
    NSSize sz = NSMakeSize(isDouble ? 12 : 10, 18);
    NSImage *img = [NSImage imageWithSize:sz flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
        (void)dstRect;
        [[NSColor blackColor] setFill];
        if (isDouble) {
            [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(3.2, 4.0, 1.4, 10.0) xRadius:0.7 yRadius:0.7] fill];
            [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(7.4, 4.0, 1.4, 10.0) xRadius:0.7 yRadius:0.7] fill];
        } else {
            [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(4.25, 3.5, 1.5, 11.0) xRadius:0.75 yRadius:0.75] fill];
        }
        return YES;
    }];
    [img setTemplate:YES];
    return img;
}

- (NSImage *)makeTriggerImageCollapsed:(BOOL)collapsed style:(NSString *)style {
    NSString *s = style ?: @"chevron";
    if ([s isEqualToString:@"dots"]) {
        NSSize sz = NSMakeSize(16, 18);
        NSImage *img = [NSImage imageWithSize:sz flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
            (void)dstRect;
            [[NSColor blackColor] setFill];
            CGFloat r = collapsed ? 1.45 : 1.2;
            CGFloat cy = 9.0;
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(2.5 - r, cy - r, r * 2, r * 2)] fill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(8.0 - r, cy - r, r * 2, r * 2)] fill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(13.5 - r, cy - r, r * 2, r * 2)] fill];
            return YES;
        }];
        [img setTemplate:YES];
        return img;
    }

    if ([s isEqualToString:@"slash"]) {
        NSSize sz = NSMakeSize(14, 18);
        NSImage *img = [NSImage imageWithSize:sz flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
            (void)dstRect;
            [[NSColor blackColor] setStroke];
            NSBezierPath *p = [NSBezierPath bezierPath];
            [p setLineWidth:1.5];
            [p setLineCapStyle:NSLineCapStyleRound];
            [p moveToPoint:NSMakePoint(3.0, 4.5)];
            [p lineToPoint:NSMakePoint(6.8, 13.5)];
            if (collapsed) {
                [p moveToPoint:NSMakePoint(7.2, 4.5)];
                [p lineToPoint:NSMakePoint(11.0, 13.5)];
            }
            [p stroke];
            return YES;
        }];
        [img setTemplate:YES];
        return img;
    }

    if ([s isEqualToString:@"caret"]) {
        if (@available(macOS 11.0, *)) {
            NSString *sym = collapsed ? @"chevron.down" : @"chevron.up";
            NSImage *img = [NSImage imageWithSystemSymbolName:sym accessibilityDescription:@"Toggle hidden menu bar icons"];
            if (img) {
                NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:10.5 weight:NSFontWeightSemibold];
                NSImage *styled = [img imageWithSymbolConfiguration:cfg] ?: img;
                [styled setTemplate:YES];
                return styled;
            }
        }
    }

    // Default: chevron ‹ / ›
    if (@available(macOS 11.0, *)) {
        NSString *sym = collapsed ? @"chevron.compact.left" : @"chevron.compact.right";
        NSImage *img = [NSImage imageWithSystemSymbolName:sym accessibilityDescription:@"Toggle hidden menu bar icons"];
        if (img) {
            NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:12.5 weight:NSFontWeightMedium];
            NSImage *styled = [img imageWithSymbolConfiguration:cfg] ?: img;
            [styled setTemplate:YES];
            return styled;
        }
    }

    NSSize sz = NSMakeSize(12, 18);
    NSImage *fallback = [NSImage imageWithSize:sz flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
        (void)dstRect;
        NSBezierPath *p = [NSBezierPath bezierPath];
        [p setLineWidth:1.6];
        [p setLineCapStyle:NSLineCapStyleRound];
        [p setLineJoinStyle:NSLineJoinStyleRound];
        if (collapsed) {
            [p moveToPoint:NSMakePoint(7.5, 5.0)];
            [p lineToPoint:NSMakePoint(4.0, 9.0)];
            [p lineToPoint:NSMakePoint(7.5, 13.0)];
        } else {
            [p moveToPoint:NSMakePoint(4.5, 5.0)];
            [p lineToPoint:NSMakePoint(8.0, 9.0)];
            [p lineToPoint:NSMakePoint(4.5, 13.0)];
        }
        [[NSColor blackColor] setStroke];
        [p stroke];
        return YES;
    }];
    [fallback setTemplate:YES];
    return fallback;
}

- (CGRect)toggleTopLeftRect {
    NSWindow *w = self.toggleItem.button.window;
    if (!w) return CGRectZero;
    return hb_cocoa_rect_to_top_left(w.frame);
}

- (void)emitEvent:(int32_t)kind optionHeld:(BOOL)optionHeld {
    if (!self.callback) return;
    CGRect r = [self toggleTopLeftRect];
    self.callback(kind, self.collapsed ? true : false, optionHeld ? true : false, r.origin.x, r.origin.y, r.size.width, r.size.height);
}

- (void)ensureItemsCreated {
    NSStatusBar *bar = [NSStatusBar systemStatusBar];
    if (!self.toggleItem) {
        NSStatusItem *t = [bar statusItemWithLength:kDoraToggleLen];
        t.autosaveName = @"com.doraemon.toolbox.hiddenbar.toggle";
        t.button.target = self;
        t.button.action = @selector(handleToggleClick:);
        t.button.imagePosition = NSImageOnly;
        [t.button sendActionOn:(NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp)];

        DoraHoverTrackerView *hv = [[DoraHoverTrackerView alloc] initWithFrame:t.button.bounds];
        hv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        hv.target = self;
        hv.enterAction = @selector(handleHoverEntered);
        hv.exitAction = @selector(handleHoverExited);
        [t.button addSubview:hv];
        self.hoverView = hv;
        self.toggleItem = t;
    }
    if (!self.separatorItem) {
        NSStatusItem *s = [bar statusItemWithLength:kDoraSeparatorExpandedLen];
        s.autosaveName = @"com.doraemon.toolbox.hiddenbar.separator";
        s.button.imagePosition = NSImageOnly;
        s.button.toolTip = @"按住 ⌘ 将要折叠隐藏的菜单栏图标拖到此分隔线左侧";
        self.separatorItem = s;
    }
    if (self.alwaysHiddenEnabled) {
        if (!self.alwaysSeparatorItem) {
            NSStatusItem *a = [bar statusItemWithLength:kDoraAlwaysSepExpandedLen];
            a.autosaveName = @"com.doraemon.toolbox.hiddenbar.always";
            a.button.imagePosition = NSImageOnly;
            a.button.toolTip = @"按住 ⌘ 将要永久隐藏的图标拖到此双线左侧（按住 ⌥ 点击触发器可临时查看）";
            self.alwaysSeparatorItem = a;
        }
    } else if (self.alwaysSeparatorItem) {
        self.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
        [bar removeStatusItem:self.alwaysSeparatorItem];
        self.alwaysSeparatorItem = nil;
    }
}

- (void)cancelTimers {
    if (self.hoverTimer) {
        [self.hoverTimer invalidate];
        self.hoverTimer = nil;
    }
    if (self.autoCollapseTimer) {
        [self.autoCollapseTimer invalidate];
        self.autoCollapseTimer = nil;
    }
}

- (void)removeDismissMonitor {
    if (self.dismissMonitor) {
        [NSEvent removeMonitor:self.dismissMonitor];
        self.dismissMonitor = nil;
    }
}

- (void)syncDismissMonitor {
    if (!self.subbarVisible) {
        [self removeDismissMonitor];
        return;
    }
    if (self.dismissMonitor) return;
    __weak typeof(self) weakSelf = self;
    NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskKeyDown;
    self.dismissMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent *event) {
        __strong typeof(weakSelf) self = weakSelf;
        if (!self || !self.subbarVisible || self.subbarPinned) return;
        if (event.type == NSEventTypeKeyDown) {
            if (event.keyCode == 53) { // Escape
                [self emitEvent:4 optionHeld:NO];
            }
            return;
        }
        CGEventRef cg = [event CGEvent];
        CGPoint pt = cg ? CGEventGetLocation(cg) : CGPointZero;
        if (!cg) {
            NSPoint loc = [NSEvent mouseLocation];
            NSArray<NSScreen *> *screens = [NSScreen screens];
            CGFloat primaryH = screens.count > 0 ? screens[0].frame.size.height : 0.0;
            pt = CGPointMake(loc.x, primaryH - loc.y);
        }
        CGRect toggleRect = [self toggleTopLeftRect];
        if (CGRectContainsPoint(CGRectInset(self.subbarFrame, -6.0, -6.0), pt)) return;
        if (CGRectContainsPoint(CGRectInset(toggleRect, -4.0, -4.0), pt)) return;
        [self emitEvent:4 optionHeld:NO];
    }];
}

- (void)destroyItems {
    [self cancelTimers];
    [self removeDismissMonitor];
    NSStatusBar *bar = [NSStatusBar systemStatusBar];
    if (self.alwaysSeparatorItem) {
        self.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
        [bar removeStatusItem:self.alwaysSeparatorItem];
        self.alwaysSeparatorItem = nil;
    }
    if (self.separatorItem) {
        self.separatorItem.length = kDoraSeparatorExpandedLen;
        [bar removeStatusItem:self.separatorItem];
        self.separatorItem = nil;
    }
    if (self.toggleItem) {
        [self.hoverView removeFromSuperview];
        self.hoverView = nil;
        [bar removeStatusItem:self.toggleItem];
        self.toggleItem = nil;
    }
}

static BOOL hb_is_item_left_of_atomic(NSStatusItem *leftItem, NSStatusItem *rightItem) {
    NSWindow *leftWin = leftItem.button.window;
    NSWindow *rightWin = rightItem.button.window;
    if (!leftWin || !rightWin) return YES;
    NSInteger leftWid = leftWin.windowNumber;
    NSInteger rightWid = rightWin.windowNumber;
    if (leftWid > 0 && rightWid > 0) {
        CFArrayRef raw = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
        if (raw) {
            NSArray *list = (__bridge_transfer NSArray *)raw;
            BOOL gotL = NO, gotR = NO;
            double lx = 0.0, rx = 0.0;
            for (NSDictionary *info in list) {
                NSInteger wid = [info[(id)kCGWindowNumber] integerValue];
                if (wid != leftWid && wid != rightWid) continue;
                NSDictionary *bd = info[(id)kCGWindowBounds];
                CGRect r = CGRectZero;
                if (!bd || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &r)) continue;
                if (wid == leftWid) { lx = r.origin.x; gotL = YES; }
                else { rx = r.origin.x; gotR = YES; }
                if (gotL && gotR) return lx <= rx;
            }
        }
    }
    return leftWin.frame.origin.x <= rightWin.frame.origin.x;
}

- (BOOL)isSeparatorSafelyLeftOfToggle {
    return hb_is_item_left_of_atomic(self.separatorItem, self.toggleItem);
}

- (BOOL)isAlwaysSepSafelyLeftOfSeparator {
    if (!self.alwaysSeparatorItem) return NO;
    return hb_is_item_left_of_atomic(self.alwaysSeparatorItem, self.separatorItem);
}

- (void)scheduleAutoCollapseIfNeeded {
    if (self.autoCollapseTimer) {
        [self.autoCollapseTimer invalidate];
        self.autoCollapseTimer = nil;
    }
    if (!self.enabled || self.collapsed || self.subbarMode || self.autoCollapseSecs <= 0) {
        return;
    }
    NSTimeInterval delay = (NSTimeInterval)self.autoCollapseSecs;
    __weak typeof(self) weakSelf = self;
    self.autoCollapseTimer = [NSTimer scheduledTimerWithTimeInterval:delay repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        __strong typeof(weakSelf) self = weakSelf;
        if (!self || !self.enabled || self.collapsed) return;
        // Delay collapse briefly if user is hovering inside top menu bar.
        NSPoint loc = [NSEvent mouseLocation];
        NSArray<NSScreen *> *screens = [NSScreen screens];
        if (screens.count > 0) {
            NSScreen *active = nil;
            for (NSScreen *scr in screens) {
                if (NSPointInRect(loc, scr.frame)) {
                    active = scr;
                    break;
                }
            }
            if (!active) {
                for (NSScreen *scr in screens) {
                    if (loc.x >= NSMinX(scr.frame) && loc.x <= NSMaxX(scr.frame) &&
                        loc.y >= NSMinY(scr.frame) && loc.y <= NSMaxY(scr.frame)) {
                        active = scr;
                        break;
                    }
                }
            }
            if (!active) active = screens[0];
            CGFloat topY = NSMaxY(active.frame);
            if (loc.y >= topY - 34.0) {
                [self scheduleAutoCollapseIfNeeded];
                return;
            }
        }
        self.collapsed = YES;
        self.revealAlwaysHidden = NO;
        [self refreshAppearanceNotify:YES];
    }];
}

- (void)refreshAppearanceNotify:(BOOL)notify {
    if (!self.enabled) {
        [self destroyItems];
        return;
    }
    [self ensureItemsCreated];

    BOOL effectiveCollapsed = self.collapsed;
    BOOL rolledBack = NO;
    if (effectiveCollapsed && ![self isSeparatorSafelyLeftOfToggle]) {
        effectiveCollapsed = NO;
        self.collapsed = NO;
        rolledBack = YES;
    }

    if (effectiveCollapsed) {
        self.separatorItem.button.image = nil;
        self.separatorItem.button.alphaValue = 0.0;
        self.separatorItem.length = kDoraSeparatorCollapsedLen;
    } else {
        self.separatorItem.length = kDoraSeparatorExpandedLen;
        self.separatorItem.button.image = [self makeSeparatorImageDouble:NO];
        self.separatorItem.button.alphaValue = 0.72;
    }

    if (self.alwaysSeparatorItem) {
        BOOL collapseAlways = !self.revealAlwaysHidden && [self isAlwaysSepSafelyLeftOfSeparator];
        if (collapseAlways && !effectiveCollapsed) {
            self.alwaysSeparatorItem.button.image = nil;
            self.alwaysSeparatorItem.button.alphaValue = 0.0;
            self.alwaysSeparatorItem.length = kDoraSeparatorCollapsedLen;
        } else if (effectiveCollapsed) {
            // Already pushed off-screen by separatorItem; keep compact so uncollapsing is clean.
            self.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
            self.alwaysSeparatorItem.button.image = [self makeSeparatorImageDouble:YES];
            self.alwaysSeparatorItem.button.alphaValue = 0.0;
        } else {
            self.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
            self.alwaysSeparatorItem.button.image = [self makeSeparatorImageDouble:YES];
            self.alwaysSeparatorItem.button.alphaValue = 0.65;
        }
        self.alwaysSeparatorItem.visible = YES;
    }

    BOOL showAsCollapsedIcon = self.subbarMode
        ? (effectiveCollapsed && !self.subbarVisible)
        : effectiveCollapsed;
    self.toggleItem.button.image = [self makeTriggerImageCollapsed:showAsCollapsedIcon style:self.triggerStyle];
    self.toggleItem.button.toolTip = self.subbarMode
        ? (self.subbarVisible
            ? @"收起 iBar 悬浮副栏（按住 ⌥ 点击可原位展开排序）"
            : @"展开 iBar 悬浮副栏（按住 ⌥ 点击可原位展开排序）")
        : (effectiveCollapsed
            ? @"展开已隐藏的菜单栏图标（按住 ⌥ 显示永久隐藏区）"
            : @"收起分隔线左侧的菜单栏图标");

    self.toggleItem.visible = YES;
    self.separatorItem.visible = YES;
    [self scheduleAutoCollapseIfNeeded];

    if (notify || rolledBack) {
        [self emitEvent:3 optionHeld:NO];
    }
}

- (void)handleToggleClick:(id)sender {
    (void)sender;
    if (!self.enabled) return;
    if (self.hoverTimer) {
        [self.hoverTimer invalidate];
        self.hoverTimer = nil;
    }
    NSEvent *cur = [NSApp currentEvent];
    BOOL optionHeld = (cur && (cur.modifierFlags & NSEventModifierFlagOption) != 0);

    if (self.subbarMode && !optionHeld) {
        // Delegate to Rust to open/close floating second-row bar without disturbing top notch.
        [self emitEvent:1 optionHeld:NO];
        return;
    }

    if (optionHeld) {
        if (self.collapsed || !self.revealAlwaysHidden) {
            self.collapsed = NO;
            self.revealAlwaysHidden = YES;
        } else {
            self.collapsed = YES;
            self.revealAlwaysHidden = NO;
        }
    } else {
        self.collapsed = !self.collapsed;
        if (self.collapsed) self.revealAlwaysHidden = NO;
    }
    [self refreshAppearanceNotify:YES];
}

- (void)handleHoverEntered {
    if (!self.enabled || !self.hoverExpand) return;
    if (self.subbarMode && self.subbarVisible) return;
    if (!self.subbarMode && !self.collapsed) return;
    if (self.hoverTimer) [self.hoverTimer invalidate];
    __weak typeof(self) weakSelf = self;
    self.hoverTimer = [NSTimer scheduledTimerWithTimeInterval:0.18 repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        __strong typeof(weakSelf) self = weakSelf;
        if (!self || !self.enabled || !self.hoverExpand) return;
        if (self.subbarMode) {
            if (!self.subbarVisible) {
                [self emitEvent:2 optionHeld:NO];
            }
        } else if (self.collapsed) {
            self.collapsed = NO;
            self.revealAlwaysHidden = NO;
            [self refreshAppearanceNotify:YES];
        }
    }];
}

- (void)handleHoverExited {
    if (self.hoverTimer) {
        [self.hoverTimer invalidate];
        self.hoverTimer = nil;
    }
}

@end

// ---------------------------------------------------------------------------
// Public C FFI
// ---------------------------------------------------------------------------

void doraemon_hidden_bar_free_str(char *ptr) {
    if (ptr) free(ptr);
}

void doraemon_hidden_bar_set_event_callback(DoraHiddenBarEventCallback cb) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [DoraHiddenBarController shared].callback = cb;
    });
}

void doraemon_hidden_bar_configure(
    bool enabled,
    bool collapsed,
    bool always_hidden_enabled,
    bool reveal_always_hidden,
    const char *trigger_style,
    bool hover_expand,
    int32_t auto_collapse_secs,
    bool subbar_mode
) {
    @autoreleasepool {
        NSString *styleStr = trigger_style ? [NSString stringWithUTF8String:trigger_style] : @"chevron";
        dispatch_async(dispatch_get_main_queue(), ^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            ctrl.enabled = enabled ? YES : NO;
            ctrl.collapsed = (enabled && collapsed) ? YES : NO;
            ctrl.alwaysHiddenEnabled = always_hidden_enabled ? YES : NO;
            ctrl.revealAlwaysHidden = reveal_always_hidden ? YES : NO;
            ctrl.triggerStyle = styleStr.length > 0 ? styleStr : @"chevron";
            ctrl.hoverExpand = hover_expand ? YES : NO;
            ctrl.autoCollapseSecs = auto_collapse_secs;
            ctrl.subbarMode = subbar_mode ? YES : NO;
            [ctrl refreshAppearanceNotify:NO];
        });
    }
}

void doraemon_hidden_bar_set_subbar_state(
    double x,
    double y,
    double w,
    double h,
    bool visible,
    bool pinned
) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
        ctrl.subbarVisible = visible ? YES : NO;
        ctrl.subbarPinned = pinned ? YES : NO;
        ctrl.subbarFrame = CGRectMake(x, y, w, h);
        [ctrl syncDismissMonitor];
        if (ctrl.enabled && ctrl.subbarMode && ctrl.toggleItem) {
            ctrl.toggleItem.button.image = [ctrl makeTriggerImageCollapsed:(ctrl.collapsed && !ctrl.subbarVisible) style:ctrl.triggerStyle];
        }
    });
}

bool doraemon_hidden_bar_toggle_rect(double *out_x, double *out_y, double *out_w, double *out_h) {
    __block CGRect r = CGRectZero;
    hb_run_on_main_sync(^{
        r = [[DoraHiddenBarController shared] toggleTopLeftRect];
    });
    if (r.size.width <= 0 || r.size.height <= 0) return false;
    if (out_x) *out_x = r.origin.x;
    if (out_y) *out_y = r.origin.y;
    if (out_w) *out_w = r.size.width;
    if (out_h) *out_h = r.size.height;
    return true;
}

void doraemon_hidden_bar_toggle_inline(bool reveal_always_hidden) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
        if (!ctrl.enabled) return;
        ctrl.collapsed = !ctrl.collapsed;
        ctrl.revealAlwaysHidden = (!ctrl.collapsed && reveal_always_hidden) ? YES : NO;
        [ctrl refreshAppearanceNotify:YES];
    });
}

void doraemon_hidden_bar_expand_for_reorder(int32_t seconds) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
        if (!ctrl.enabled) return;
        ctrl.collapsed = NO;
        ctrl.revealAlwaysHidden = ctrl.alwaysHiddenEnabled;
        [ctrl refreshAppearanceNotify:YES];
        if (seconds > 0) {
            if (ctrl.autoCollapseTimer) [ctrl.autoCollapseTimer invalidate];
            __weak typeof(ctrl) weakCtrl = ctrl;
            ctrl.autoCollapseTimer = [NSTimer scheduledTimerWithTimeInterval:(NSTimeInterval)seconds repeats:NO block:^(NSTimer *timer) {
                (void)timer;
                __strong typeof(weakCtrl) c = weakCtrl;
                if (!c || !c.enabled) return;
                c.collapsed = YES;
                c.revealAlwaysHidden = NO;
                [c refreshAppearanceNotify:YES];
            }];
        }
    });
}

static BOOL hb_query_window_info(uint32_t window_id, CGRect *out_bounds, BOOL *out_onscreen);

static NSSet<NSNumber *> *hb_collect_pushed_left_wids(
    double minScreenX,
    NSInteger skip1,
    NSInteger skip2,
    NSInteger skip3
) {
    NSMutableSet<NSNumber *> *set = [NSMutableSet set];
    CFArrayRef raw = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
    if (!raw) return set;
    NSArray *list = (__bridge_transfer NSArray *)raw;
    for (NSDictionary *info in list) {
        if ([info[(id)kCGWindowLayer] integerValue] != 25) continue;
        NSInteger wid = [info[(id)kCGWindowNumber] integerValue];
        if (wid <= 0 || wid == skip1 || wid == skip2 || wid == skip3) continue;
        NSDictionary *bd = info[(id)kCGWindowBounds];
        CGRect r = CGRectZero;
        if (!bd || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &r)) continue;
        if (r.size.width < 6.0 || r.size.width > 240.0 || r.size.height < 14.0 || r.size.height > 48.0) continue;
        if (r.origin.x < minScreenX) {
            [set addObject:@((uint32_t)wid)];
        }
    }
    return set;
}

static void hb_wait_for_separator_expand(
    NSInteger sepWinNum,
    NSInteger alwaysWinNum,
    BOOL waitAlways,
    NSSet<NSNumber *> *expectedWids,
    double minScreenX
) {
    for (int i = 0; i < 15; i++) {
        BOOL ready = YES;
        BOOL sepOnScreen = NO;
        if (sepWinNum > 0) {
            CGRect sr = CGRectZero;
            if (hb_query_window_info((uint32_t)sepWinNum, &sr, &sepOnScreen) && sr.size.width > 100.0) {
                ready = NO;
            }
        }
        if (ready && waitAlways && alwaysWinNum > 0) {
            CGRect ar = CGRectZero;
            if (hb_query_window_info((uint32_t)alwaysWinNum, &ar, NULL) && ar.size.width > 100.0) {
                ready = NO;
            }
        }
        if (ready && expectedWids.count > 0) {
            for (NSNumber *widNum in expectedWids) {
                CGRect tr = CGRectZero;
                BOOL on = NO;
                if (hb_query_window_info(widNum.unsignedIntValue, &tr, &on)) {
                    if (tr.origin.x < minScreenX - 2.0 || (sepOnScreen && !on)) {
                        ready = NO;
                        break;
                    }
                }
            }
        }
        if (ready) break;
        usleep(20 * 1000);
    }
}

char *doraemon_hidden_bar_scan_items_json(bool capture_images, bool temporary_expand) {
    @autoreleasepool {
        __block BOOL wasCollapsed = NO;
        __block BOOL hadAlways = NO;
        __block BOOL wasAlwaysCollapsed = NO;
        __block BOOL enabled = NO;
        __block NSInteger toggleWinNum = -1;
        __block NSInteger sepWinNum = -1;
        __block NSInteger alwaysWinNum = -1;
        __block double minScreenX = 0.0;
        __block NSMutableArray<NSNumber *> *screenTopYs = [NSMutableArray array];

        hb_run_on_main_sync(^{
            NSArray<NSScreen *> *screens = [NSScreen screens];
            CGFloat primaryH = (screens && screens.count > 0) ? screens[0].frame.size.height : 0.0;
            BOOL initMinX = NO;
            for (NSScreen *scr in screens) {
                if (!initMinX || scr.frame.origin.x < minScreenX) {
                    minScreenX = scr.frame.origin.x;
                    initMinX = YES;
                }
                double topY = primaryH - (scr.frame.origin.y + scr.frame.size.height);
                [screenTopYs addObject:@(topY)];
            }
            if (screenTopYs.count == 0) {
                [screenTopYs addObject:@(0.0)];
            }
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            enabled = ctrl.enabled;
            if (!enabled) return;
            [ctrl ensureItemsCreated];
            wasCollapsed = (ctrl.separatorItem.length > 500.0);
            hadAlways = (ctrl.alwaysSeparatorItem != nil);
            wasAlwaysCollapsed = (ctrl.alwaysSeparatorItem && ctrl.alwaysSeparatorItem.length > 500.0);
            toggleWinNum = ctrl.toggleItem.button.window.windowNumber;
            sepWinNum = ctrl.separatorItem.button.window.windowNumber;
            alwaysWinNum = ctrl.alwaysSeparatorItem ? ctrl.alwaysSeparatorItem.button.window.windowNumber : -1;
        });

        NSSet<NSNumber *> *prePushedWids = nil;
        if (enabled && temporary_expand && (wasCollapsed || wasAlwaysCollapsed)) {
            prePushedWids = hb_collect_pushed_left_wids(minScreenX, toggleWinNum, sepWinNum, alwaysWinNum);
            hb_run_on_main_sync(^{
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (!ctrl.enabled) return;
                if (wasCollapsed) {
                    ctrl.separatorItem.length = kDoraSeparatorExpandedLen;
                }
                if (wasAlwaysCollapsed && ctrl.alwaysSeparatorItem) {
                    ctrl.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
                }
            });
            hb_wait_for_separator_expand(sepWinNum, alwaysWinNum, wasAlwaysCollapsed, prePushedWids, minScreenX);
        }

        __block double sepX = 0.0;
        __block double sepRight = 0.0;
        __block double sepY = 0.0;
        __block double toggleX = 0.0;
        __block double toggleY = 0.0;
        __block double alwaysRight = -1e9;
        __block BOOL hasToggle = NO;
        __block BOOL hasSep = NO;
        __block BOOL hasAlwaysPos = NO;

        hb_run_on_main_sync(^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (ctrl.toggleItem.button.window) {
                CGRect tr = hb_cocoa_rect_to_top_left(ctrl.toggleItem.button.window.frame);
                toggleX = tr.origin.x;
                toggleY = tr.origin.y;
                hasToggle = YES;
            }
            if (ctrl.separatorItem.button.window) {
                CGRect sr = hb_cocoa_rect_to_top_left(ctrl.separatorItem.button.window.frame);
                sepX = sr.origin.x;
                sepRight = CGRectGetMaxX(sr);
                sepY = sr.origin.y;
                hasSep = YES;
            }
            if (ctrl.alwaysSeparatorItem.button.window) {
                CGRect ar = hb_cocoa_rect_to_top_left(ctrl.alwaysSeparatorItem.button.window.frame);
                alwaysRight = CGRectGetMaxX(ar);
                hasAlwaysPos = YES;
            }
        });

        bool hasScreenRec = false;
        if (@available(macOS 10.15, *)) {
            hasScreenRec = CGPreflightScreenCaptureAccess() ? true : false;
        }
        DoraCGWindowListCreateImageFn captureFn = (capture_images && hasScreenRec)
            ? hb_resolve_window_image_fn()
            : NULL;

        CFArrayRef rawList = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
        NSMutableArray<NSDictionary *> *candidates = [NSMutableArray array];
        BOOL hasAnyOnScreen = NO;
        CGRect cgToggleRect = CGRectZero, cgSepRect = CGRectZero, cgAlwaysRect = CGRectZero;
        BOOL hasCgToggle = NO, hasCgSep = NO, hasCgAlways = NO;

        if (rawList) {
            NSArray *winList = (__bridge_transfer NSArray *)rawList;
            for (NSDictionary *info in winList) {
                NSNumber *layerNum = info[(id)kCGWindowLayer];
                if (!layerNum || layerNum.integerValue != 25) continue;

                NSNumber *widNum = info[(id)kCGWindowNumber];
                if (!widNum) continue;
                NSInteger wid = widNum.integerValue;
                if (wid == toggleWinNum || wid == sepWinNum || wid == alwaysWinNum) {
                    // Capture control rects from the same atomic WindowServer snapshot (AppKit reports unclamped length=10000).
                    NSDictionary *cbd = info[(id)kCGWindowBounds];
                    CGRect cr = CGRectZero;
                    if (cbd && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)cbd, &cr)) {
                        if (wid == toggleWinNum) { cgToggleRect = cr; hasCgToggle = YES; }
                        else if (wid == sepWinNum) { cgSepRect = cr; hasCgSep = YES; }
                        else if (wid == alwaysWinNum) { cgAlwaysRect = cr; hasCgAlways = YES; }
                    }
                    continue;
                }

                NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
                pid_t pid = pidNum ? (pid_t)pidNum.intValue : 0;
                if (pid <= 0) continue;

                NSString *ownerName = info[(id)kCGWindowOwnerName] ?: @"";
                if ([ownerName isEqualToString:@"Window Server"] || ownerName.length == 0) continue;

                NSNumber *alphaNum = info[(id)kCGWindowAlpha];
                if (alphaNum && alphaNum.doubleValue <= 0.01) continue;

                NSDictionary *boundsDict = info[(id)kCGWindowBounds];
                CGRect bounds = CGRectZero;
                if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) {
                    continue;
                }
                if (bounds.size.width < 6.0 || bounds.size.width > 240.0) continue;
                if (bounds.size.height < 14.0 || bounds.size.height > 48.0) continue;

                // Match any screen's menu bar band, including slid-up auto-hide / fullscreen space (e.g. y = -68).
                BOOL inMenuBand = (hasToggle && fabs(bounds.origin.y - toggleY) <= 12.0) ||
                                  (hasSep && fabs(bounds.origin.y - sepY) <= 12.0);
                if (!inMenuBand) {
                    for (NSNumber *topNum in screenTopYs) {
                        double topY = topNum.doubleValue;
                        if (bounds.origin.y >= topY - 140.0 && bounds.origin.y <= topY + 48.0) {
                            inMenuBand = YES;
                            break;
                        }
                    }
                }
                if (!inMenuBand) continue;

                NSString *title = info[(id)kCGWindowName] ?: @"";
                if ([ownerName isEqualToString:@"Control Center"] && [title isEqualToString:@"BentoBox"]) {
                    if (bounds.size.width > 80.0) continue;
                }

                BOOL onScreen = [info[(id)kCGWindowIsOnscreen] boolValue];
                if (onScreen) hasAnyOnScreen = YES;

                [candidates addObject:@{
                    @"wid" : @((uint32_t)wid),
                    @"pid" : @((int32_t)pid),
                    @"ownerName" : ownerName,
                    @"title" : title,
                    @"onScreen" : @(onScreen),
                    @"x" : @(bounds.origin.x),
                    @"y" : @(bounds.origin.y),
                    @"width" : @(bounds.size.width),
                    @"height" : @(bounds.size.height),
                }];
            }
        }

        if (hasCgToggle) {
            toggleX = cgToggleRect.origin.x;
            toggleY = cgToggleRect.origin.y;
            hasToggle = YES;
        }
        if (hasCgSep) {
            sepX = cgSepRect.origin.x;
            sepRight = CGRectGetMaxX(cgSepRect);
            sepY = cgSepRect.origin.y;
            hasSep = YES;
        }
        if (hasCgAlways) {
            alwaysRight = CGRectGetMaxX(cgAlwaysRect);
            hasAlwaysPos = YES;
        }

        // When menu bar is slid off-top (auto-hide / fullscreen), pick the active bar row y so dead y=0 slots are ignored.
        double activeSlidY = 0.0;
        BOOL filterBySlidY = NO;
        if (!hasAnyOnScreen && candidates.count > 0) {
            if (hasToggle) {
                activeSlidY = toggleY;
                filterBySlidY = YES;
            } else if (hasSep) {
                activeSlidY = sepY;
                filterBySlidY = YES;
            } else {
                NSMutableDictionary<NSNumber *, NSNumber *> *yBuckets = [NSMutableDictionary dictionary];
                NSInteger bestBucket = 0;
                NSInteger bestCount = 0;
                for (NSDictionary *c in candidates) {
                    NSInteger bucket = (NSInteger)llround([c[@"y"] doubleValue] / 4.0) * 4;
                    NSInteger next = yBuckets[@(bucket)].integerValue + 1;
                    yBuckets[@(bucket)] = @(next);
                    if (next > bestCount) {
                        bestCount = next;
                        bestBucket = bucket;
                    }
                }
                activeSlidY = (double)bestBucket;
                filterBySlidY = YES;
            }
        }

        NSMutableArray<NSMutableDictionary *> *items = [NSMutableArray array];

        for (NSDictionary *c in candidates) {
            uint32_t wid = [c[@"wid"] unsignedIntValue];
            pid_t pid = (pid_t)[c[@"pid"] intValue];
            NSString *ownerName = c[@"ownerName"];
            NSString *title = c[@"title"];
            BOOL onScreen = [c[@"onScreen"] boolValue];
            CGRect bounds = CGRectMake(
                [c[@"x"] doubleValue],
                [c[@"y"] doubleValue],
                [c[@"width"] doubleValue],
                [c[@"height"] doubleValue]
            );
            double midX = bounds.origin.x + bounds.size.width * 0.5;
            // Drop off-screen ghost slots (e.g. IME/Control Center placeholders parked at (0,0) with onScreen=NO).
            if (!onScreen && bounds.origin.x == 0.0 && bounds.origin.y == 0.0) continue;
            BOOL pushedLeft = bounds.origin.x < minScreenX;
            BOOL wasPushedBeforeExpand = (prePushedWids != nil && [prePushedWids containsObject:@(wid)]);

            if (hasAnyOnScreen) {
                if (!onScreen && !pushedLeft && !wasPushedBeforeExpand) continue;
            } else if (filterBySlidY) {
                if (fabs(bounds.origin.y - activeSlidY) > 8.0) continue;
            }

            // Compare against separator's right edge so zone classification is invariant to collapsed width clamping.
            NSString *zone = @"visible";
            if (enabled && hasSep && midX < sepRight) {
                if (hadAlways && hasAlwaysPos && midX < alwaysRight) {
                    zone = @"always_hidden";
                } else {
                    zone = @"hidden";
                }
            }

            NSString *iconUrl = nil;
            BOOL isNativeIcon = NO;
            if (captureFn) {
                CGImageRef shot = captureFn(
                    bounds,
                    kCGWindowListOptionIncludingWindow,
                    (CGWindowID)wid,
                    kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution
                );
                if (shot) {
                    iconUrl = hb_png_data_url_from_cgimage(shot);
                    CGImageRelease(shot);
                    if (iconUrl.length > 0) isNativeIcon = YES;
                }
            }

            [items addObject:[@{
                @"windowId" : @(wid),
                @"pid" : @((int32_t)pid),
                @"ownerName" : ownerName,
                @"title" : title,
                @"bundleId" : @"",
                @"zone" : zone,
                @"x" : @(bounds.origin.x),
                @"y" : @(bounds.origin.y),
                @"width" : @(bounds.size.width),
                @"height" : @(bounds.size.height),
                @"iconDataUrl" : iconUrl ?: @"",
                @"isNativeIcon" : @(isNativeIcon),
            } mutableCopy]];
        }

        // Re-collapse before batched main-thread AppKit lookups/drawing to minimize bar flash time.
        hb_run_on_main_sync(^{
            if (temporary_expand) {
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (ctrl.enabled) {
                    if (ctrl.collapsed && [ctrl isSeparatorSafelyLeftOfToggle]) {
                        ctrl.separatorItem.button.image = nil;
                        ctrl.separatorItem.button.alphaValue = 0.0;
                        ctrl.separatorItem.length = kDoraSeparatorCollapsedLen;
                    } else if (!ctrl.collapsed && !ctrl.revealAlwaysHidden && wasAlwaysCollapsed &&
                               ctrl.alwaysSeparatorItem && [ctrl isAlwaysSepSafelyLeftOfSeparator]) {
                        ctrl.alwaysSeparatorItem.length = kDoraSeparatorCollapsedLen;
                    }
                }
            }
            NSMutableDictionary<NSNumber *, NSString *> *appIconCache = [NSMutableDictionary dictionary];
            NSMutableDictionary<NSNumber *, NSString *> *bundleIdCache = [NSMutableDictionary dictionary];
            for (NSMutableDictionary *entry in items) {
                NSNumber *pidKey = entry[@"pid"];
                pid_t pid = (pid_t)pidKey.intValue;
                NSString *bundleId = bundleIdCache[pidKey];
                if (!bundleId) {
                    NSRunningApplication *runApp = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
                    bundleId = runApp.bundleIdentifier ?: @"";
                    bundleIdCache[pidKey] = bundleId;
                }
                entry[@"bundleId"] = bundleId;

                NSString *existingIcon = entry[@"iconDataUrl"];
                if (capture_images && existingIcon.length == 0) {
                    NSString *cached = appIconCache[pidKey];
                    if (!cached) {
                        cached = hb_app_icon_data_url_for_pid_on_main(pid) ?: @"";
                        appIconCache[pidKey] = cached;
                    }
                    if (cached.length > 0) {
                        entry[@"iconDataUrl"] = cached;
                    }
                }
            }
        });

        [items sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
            double ax = [a[@"x"] doubleValue];
            double bx = [b[@"x"] doubleValue];
            if (ax < bx) return NSOrderedAscending;
            if (ax > bx) return NSOrderedDescending;
            return NSOrderedSame;
        }];

        NSDictionary *payload = @{
            @"enabled" : @(enabled),
            @"screenRecording" : @(hasScreenRec),
            // Avoid @(cond ? YES : NO) integer promotion to int (0/1) on x86_64 where BOOL is signed char.
            @"accessibility" : CGPreflightPostEventAccess() ? @YES : @NO,
            @"separatorX" : @(sepX),
            @"toggleX" : @(toggleX),
            @"alwaysHiddenEnabled" : @(hadAlways),
            @"items" : items,
        };
        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
        if (!jsonData) return NULL;
        NSString *jsonStr = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
        return hb_dup_nsstring_utf8(jsonStr);
    }
}

static NSDictionary *hb_lookup_window_info(uint32_t window_id) {
    if (window_id == 0) return nil;
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)window_id);
    if (list) {
        NSArray *arr = (__bridge_transfer NSArray *)list;
        if (arr.firstObject) return arr.firstObject;
    }
    // On macOS 14+, OptionIncludingWindow returns empty for off-screen / collapsed / slid-up windows.
    CFArrayRef all = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
    if (all) {
        NSArray *arr = (__bridge_transfer NSArray *)all;
        for (NSDictionary *entry in arr) {
            if ([entry[(id)kCGWindowNumber] unsignedIntValue] == window_id) {
                return entry;
            }
        }
    }
    return nil;
}

static BOOL hb_query_window_info(uint32_t window_id, CGRect *out_bounds, BOOL *out_onscreen) {
    NSDictionary *info = hb_lookup_window_info(window_id);
    if (!info) return NO;
    NSDictionary *bd = info[(id)kCGWindowBounds];
    CGRect r = CGRectZero;
    BOOL ok = (bd && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &r) &&
               r.size.width > 1.0 && r.size.height > 1.0);
    if (ok) {
        if (out_bounds) *out_bounds = r;
        if (out_onscreen) *out_onscreen = [info[(id)kCGWindowIsOnscreen] boolValue];
    }
    return ok;
}

static BOOL hb_query_status_item_info(
    uint32_t window_id,
    int32_t expected_pid,
    CGRect *out_bounds,
    BOOL *out_onscreen
) {
    NSDictionary *info = hb_lookup_window_info(window_id);
    if (!info) return NO;
    NSNumber *layerNum = info[(id)kCGWindowLayer];
    if (!layerNum || layerNum.integerValue != 25) return NO;
    int32_t ownerPid = [info[(id)kCGWindowOwnerPID] intValue];
    if (ownerPid <= 0) return NO;
    if (expected_pid > 0 && ownerPid != expected_pid) return NO;
    NSDictionary *bd = info[(id)kCGWindowBounds];
    CGRect r = CGRectZero;
    if (!bd || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &r)) {
        return NO;
    }
    if (r.size.width < 6.0 || r.size.width > 240.0 ||
        r.size.height < 14.0 || r.size.height > 48.0) {
        return NO;
    }
    if (out_bounds) *out_bounds = r;
    if (out_onscreen) *out_onscreen = [info[(id)kCGWindowIsOnscreen] boolValue];
    return YES;
}

static uint32_t hb_resolve_unique_pid_status_window(
    int32_t pid,
    NSInteger skip1,
    NSInteger skip2,
    NSInteger skip3
) {
    if (pid <= 0) return 0;
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
    if (!list) return 0;
    uint32_t found = 0;
    NSArray *arr = (__bridge_transfer NSArray *)list;
    for (NSDictionary *info in arr) {
        if ([info[(id)kCGWindowLayer] integerValue] != 25) continue;
        if ([info[(id)kCGWindowOwnerPID] intValue] != pid) continue;
        NSInteger wid = [info[(id)kCGWindowNumber] integerValue];
        if (wid <= 0 || wid == skip1 || wid == skip2 || wid == skip3) continue;
        NSDictionary *bd = info[(id)kCGWindowBounds];
        CGRect r = CGRectZero;
        if (!bd || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &r)) continue;
        if (r.size.width < 6.0 || r.size.width > 240.0 || r.size.height < 14.0 || r.size.height > 48.0) continue;
        BOOL onScreen = [info[(id)kCGWindowIsOnscreen] boolValue];
        if (!onScreen && r.origin.x == 0.0 && r.origin.y == 0.0) continue;
        if (found != 0) return 0; // Ambiguous: app owns multiple status items.
        found = (uint32_t)wid;
    }
    return found;
}

typedef struct {
    CGDirectDisplayID display;
    BOOL locked;
    BOOL hidden;
} HBCursorGuard;

static void hb_cursor_begin(HBCursorGuard *g) {
    if (!g || g->locked) return;
    g->display = CGMainDisplayID();
    CGAssociateMouseAndMouseCursorPosition(false);
    g->locked = YES;
    g->hidden = (CGDisplayHideCursor(g->display) == kCGErrorSuccess);
}

static void hb_cursor_end(HBCursorGuard *g, BOOL restorePos, CGPoint prevPt) {
    if (restorePos) {
        CGWarpMouseCursorPosition(prevPt);
    }
    if (!g || !g->locked) return;
    CGAssociateMouseAndMouseCursorPosition(true);
    if (g->hidden) {
        CGDisplayShowCursor(g->display);
        g->hidden = NO;
    }
    g->locked = NO;
}

bool doraemon_hidden_bar_click_item(uint32_t window_id, bool right_click, int32_t recollapse_secs) {
    if (window_id == 0) return false;
    if (@available(macOS 10.15, *)) {
        if (!CGPreflightPostEventAccess()) return false;
    }

    @autoreleasepool {
        // Temporarily expand top menu bar so the real NSStatusItem is clickable and its native menu anchors properly.
        __block NSInteger sepWinNum = -1;
        __block NSInteger alwaysWinNum = -1;
        __block BOOL isControlItem = NO;
        __block BOOL waitAlways = NO;
        __block double minScreenX = 0.0;
        __block NSMutableArray<NSValue *> *screenFrames = [NSMutableArray array];
        hb_run_on_main_sync(^{
            BOOL initMinX = NO;
            NSArray<NSScreen *> *screens = [NSScreen screens];
            for (NSScreen *scr in screens) {
                if (!initMinX || scr.frame.origin.x < minScreenX) {
                    minScreenX = scr.frame.origin.x;
                    initMinX = YES;
                }
                CGRect topLeft = hb_cocoa_rect_to_top_left(scr.frame);
                [screenFrames addObject:[NSValue valueWithRect:NSRectFromCGRect(topLeft)]];
            }
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (ctrl.enabled) {
                NSInteger toggleWinNum = ctrl.toggleItem.button.window.windowNumber;
                NSInteger curSepWinNum = ctrl.separatorItem.button.window.windowNumber;
                NSInteger curAlwaysWinNum = ctrl.alwaysSeparatorItem ? ctrl.alwaysSeparatorItem.button.window.windowNumber : -1;
                NSInteger targetWid = (NSInteger)window_id;
                if (targetWid == toggleWinNum || targetWid == curSepWinNum || (curAlwaysWinNum > 0 && targetWid == curAlwaysWinNum)) {
                    isControlItem = YES;
                    return;
                }
                if (ctrl.separatorItem) {
                    sepWinNum = curSepWinNum;
                    ctrl.separatorItem.length = kDoraSeparatorExpandedLen;
                    ctrl.separatorItem.button.image = [ctrl makeSeparatorImageDouble:NO];
                    ctrl.separatorItem.button.alphaValue = 0.72;
                }
                if (ctrl.alwaysSeparatorItem) {
                    waitAlways = (ctrl.alwaysSeparatorItem.length > 500.0);
                    alwaysWinNum = curAlwaysWinNum;
                    ctrl.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
                    ctrl.alwaysSeparatorItem.button.image = [ctrl makeSeparatorImageDouble:YES];
                    ctrl.alwaysSeparatorItem.button.alphaValue = 0.65;
                }
            }
        });
        if (isControlItem) return false;

        hb_wait_for_separator_expand(sepWinNum, alwaysWinNum, waitAlways, [NSSet setWithObject:@(window_id)], minScreenX);

        CGRect targetBounds = CGRectZero;
        BOOL targetOnScreen = NO;
        BOOL found = hb_query_status_item_info(window_id, 0, &targetBounds, &targetOnScreen);
        BOOL inScreenBounds = NO;
        if (found && targetOnScreen) {
            for (NSValue *val in screenFrames) {
                CGRect sf = NSRectToCGRect(val.rectValue);
                if (targetBounds.origin.x >= sf.origin.x - 2.0 &&
                    CGRectGetMaxX(targetBounds) <= CGRectGetMaxX(sf) + 2.0 &&
                    targetBounds.origin.y >= sf.origin.y - 2.0 &&
                    CGRectGetMaxY(targetBounds) <= CGRectGetMaxY(sf) + 2.0) {
                    inScreenBounds = YES;
                    break;
                }
            }
        }

        if (!found || !targetOnScreen || !inScreenBounds) {
            dispatch_async(dispatch_get_main_queue(), ^{
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (ctrl.enabled) [ctrl refreshAppearanceNotify:NO];
            });
            return false;
        }

        CGPoint clickPt = CGPointMake(
            targetBounds.origin.x + targetBounds.size.width * 0.5,
            targetBounds.origin.y + targetBounds.size.height * 0.5
        );

        // Save previous cursor position (top-left global DIP coords) and hide cursor during synthetic click.
        CGEventRef posEvt = CGEventCreate(NULL);
        BOOL hasPrevPt = (posEvt != NULL);
        CGPoint prevPt = hasPrevPt ? CGEventGetLocation(posEvt) : clickPt;
        if (posEvt) CFRelease(posEvt);

        HBCursorGuard cursorGuard = {0};
        hb_cursor_begin(&cursorGuard);

        CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
        CGEventType downType = right_click ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
        CGEventType upType = right_click ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
        CGMouseButton btn = right_click ? kCGMouseButtonRight : kCGMouseButtonLeft;

        CGEventRef move = CGEventCreateMouseEvent(src, kCGEventMouseMoved, clickPt, btn);
        CGEventRef down = CGEventCreateMouseEvent(src, downType, clickPt, btn);
        CGEventRef up = CGEventCreateMouseEvent(src, upType, clickPt, btn);
        if (move) { CGEventPost(kCGHIDEventTap, move); CFRelease(move); }
        usleep(10 * 1000);
        if (down) { CGEventPost(kCGHIDEventTap, down); CFRelease(down); }
        usleep(14 * 1000);
        if (up) { CGEventPost(kCGHIDEventTap, up); CFRelease(up); }
        if (src) CFRelease(src);

        usleep(25 * 1000);
        hb_cursor_end(&cursorGuard, hasPrevPt, prevPt);

        // Schedule gentle re-collapse so the third-party app's dropdown menu stays alive while user interacts with it.
        int32_t delaySecs = recollapse_secs > 0 ? recollapse_secs : 8;
        dispatch_async(dispatch_get_main_queue(), ^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (!ctrl.enabled) return;
            if (ctrl.autoCollapseTimer) [ctrl.autoCollapseTimer invalidate];
            __weak typeof(ctrl) weakCtrl = ctrl;
            ctrl.autoCollapseTimer = [NSTimer scheduledTimerWithTimeInterval:(NSTimeInterval)delaySecs repeats:NO block:^(NSTimer *timer) {
                (void)timer;
                __strong typeof(weakCtrl) c = weakCtrl;
                if (!c || !c.enabled) return;
                if (c.subbarMode || (c.autoCollapseSecs > 0 && recollapse_secs != 0)) {
                    c.collapsed = YES;
                    c.revealAlwaysHidden = NO;
                    [c refreshAppearanceNotify:YES];
                } else if (c.collapsed) {
                    c.collapsed = NO;
                    [c refreshAppearanceNotify:YES];
                }
            }];
        });

        return true;
    }
}

// Move a third-party NSStatusItem across '|' via synthetic Cmd-drag.
// On success (0), optionally captures a fresh scan JSON before re-collapsing so callers avoid a second expand flash.
// Return codes: 0=ok, 1=no accessibility, 2=ibar disabled/no separator,
//               3=window not found, 4=menu bar hidden or off-screen, 5=item did not move across separator.
int32_t doraemon_hidden_bar_set_item_visible(
    uint32_t window_id,
    int32_t expected_pid,
    bool visible,
    char **out_scan_json
) {
    if (out_scan_json) *out_scan_json = NULL;
    if (window_id == 0 && expected_pid <= 0) return 3;
    if (!CGPreflightPostEventAccess()) return 1;

    @autoreleasepool {
        __block BOOL ready = NO;
        __block BOOL isControlItem = NO;
        __block NSInteger toggleWinNum = -1;
        __block NSInteger sepWinNum = -1;
        __block NSInteger alwaysWinNum = -1;
        hb_run_on_main_sync(^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (!ctrl.enabled) return;
            [ctrl ensureItemsCreated];
            if (!ctrl.separatorItem) return;
            toggleWinNum = ctrl.toggleItem.button.window.windowNumber;
            sepWinNum = ctrl.separatorItem.button.window.windowNumber;
            alwaysWinNum = ctrl.alwaysSeparatorItem ? ctrl.alwaysSeparatorItem.button.window.windowNumber : -1;
            NSInteger wid = (NSInteger)window_id;
            if (wid == toggleWinNum || wid == sepWinNum || (alwaysWinNum > 0 && wid == alwaysWinNum)) {
                isControlItem = YES;
                return;
            }
            // Keep separators invisible during programmatic drag when bar is collapsed to minimize flicker.
            ctrl.separatorItem.length = kDoraSeparatorExpandedLen;
            if (ctrl.collapsed) {
                ctrl.separatorItem.button.image = nil;
                ctrl.separatorItem.button.alphaValue = 0.0;
            }
            if (ctrl.alwaysSeparatorItem) {
                ctrl.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
                if (ctrl.collapsed) {
                    ctrl.alwaysSeparatorItem.button.image = nil;
                    ctrl.alwaysSeparatorItem.button.alphaValue = 0.0;
                }
            }
            ready = YES;
        });
        if (isControlItem) return 5;
        if (!ready) return 2;

        void (^restoreBar)(void) = ^{
            hb_run_on_main_sync(^{
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (ctrl.enabled) [ctrl refreshAppearanceNotify:NO];
            });
        };

        void (^readControlRects)(CGRect *, BOOL *, CGRect *, BOOL *, CGRect *, BOOL *) = ^(
            CGRect *sOut, BOOL *hasS, CGRect *tOut, BOOL *hasT, CGRect *aOut, BOOL *hasA
        ) {
            __block CGRect sr = CGRectZero, tr = CGRectZero, ar = CGRectZero;
            __block BOOL hs = NO, ht = NO, ha = NO;
            hb_run_on_main_sync(^{
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (ctrl.separatorItem.button.window) {
                    sr = hb_cocoa_rect_to_top_left(ctrl.separatorItem.button.window.frame);
                    hs = YES;
                }
                if (ctrl.toggleItem.button.window) {
                    tr = hb_cocoa_rect_to_top_left(ctrl.toggleItem.button.window.frame);
                    ht = YES;
                }
                if (ctrl.alwaysSeparatorItem.button.window) {
                    ar = hb_cocoa_rect_to_top_left(ctrl.alwaysSeparatorItem.button.window.frame);
                    ha = YES;
                }
            });
            if (sepWinNum > 0 && hb_query_window_info((uint32_t)sepWinNum, &sr, NULL)) hs = YES;
            if (toggleWinNum > 0 && hb_query_window_info((uint32_t)toggleWinNum, &tr, NULL)) ht = YES;
            if (alwaysWinNum > 0 && hb_query_window_info((uint32_t)alwaysWinNum, &ar, NULL)) ha = YES;
            *sOut = sr; *hasS = hs;
            *tOut = tr; *hasT = ht;
            *aOut = ar; *hasA = ha;
        };

        usleep(25 * 1000);

        CGRect targetBounds = CGRectZero;
        BOOL targetOnScreen = NO;
        if (window_id == 0 || !hb_query_status_item_info(window_id, expected_pid, &targetBounds, &targetOnScreen)) {
            uint32_t fallbackWid = hb_resolve_unique_pid_status_window(
                expected_pid, toggleWinNum, sepWinNum, alwaysWinNum
            );
            if (fallbackWid == 0 || !hb_query_status_item_info(fallbackWid, expected_pid, &targetBounds, &targetOnScreen)) {
                restoreBar();
                return 3;
            }
            window_id = fallbackWid;
        }

        CGEventRef posEvt = CGEventCreate(NULL);
        BOOL hasPrevPt = (posEvt != NULL);
        CGPoint prevPt = hasPrevPt ? CGEventGetLocation(posEvt) : CGPointZero;
        if (posEvt) CFRelease(posEvt);

        CGRect sepRect = CGRectZero, toggleRect = CGRectZero, alwaysRect = CGRectZero;
        BOOL hasSep = NO, hasToggle = NO, hasAlways = NO;
        readControlRects(&sepRect, &hasSep, &toggleRect, &hasToggle, &alwaysRect, &hasAlways);

        __block double screenMinX = 0.0;
        __block double screenMaxX = 1440.0;
        __block double screenTopY = 0.0;
        double probeX = hasToggle
            ? (toggleRect.origin.x + toggleRect.size.width * 0.5)
            : (targetBounds.origin.x + targetBounds.size.width * 0.5);
        double probeY = hasToggle
            ? (toggleRect.origin.y + toggleRect.size.height * 0.5)
            : (targetBounds.origin.y + targetBounds.size.height * 0.5);
        hb_run_on_main_sync(^{
            NSArray<NSScreen *> *screens = [NSScreen screens];
            if (!screens || screens.count == 0) return;
            CGFloat primaryH = screens[0].frame.size.height;
            NSScreen *chosen = nil;
            NSScreen *closestX = nil;
            double bestXDist = 0.0;
            NSScreen *closestAny = screens[0];
            double bestAnyDist = 0.0;
            BOOL initAny = NO;
            for (NSScreen *scr in screens) {
                double sx = scr.frame.origin.x;
                double sMaxX = NSMaxX(scr.frame);
                double sTopY = primaryH - (scr.frame.origin.y + scr.frame.size.height);
                double sBotY = sTopY + scr.frame.size.height;
                BOOL inX = (probeX >= sx && probeX <= sMaxX);
                if (inX && probeY >= sTopY && probeY <= sBotY) {
                    chosen = scr;
                    break;
                }
                double dist = fabs(probeY - sTopY);
                if (inX && (!closestX || dist < bestXDist)) {
                    bestXDist = dist;
                    closestX = scr;
                }
                if (!initAny || dist < bestAnyDist) {
                    initAny = YES;
                    bestAnyDist = dist;
                    closestAny = scr;
                }
            }
            if (!chosen) chosen = closestX ?: closestAny;
            screenMinX = chosen.frame.origin.x;
            screenMaxX = NSMaxX(chosen.frame);
            screenTopY = primaryH - (chosen.frame.origin.y + chosen.frame.size.height);
        });

        CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
        HBCursorGuard cursorGuard = {0};
        BOOL cursorMoved = NO;

        // Only poke screen top when the menu bar itself is slid off-top (auto-hide / fullscreen), not merely collapsing left.
        BOOL needsReveal = (targetBounds.origin.y < screenTopY - 2.0) ||
                           (hasToggle && toggleRect.origin.y < screenTopY - 2.0);
        if (needsReveal) {
            hb_cursor_begin(&cursorGuard);
            double anchorX = hasToggle ? (toggleRect.origin.x + toggleRect.size.width * 0.5) : (screenMaxX - 180.0);
            double revealX = fmin(fmax(anchorX, screenMinX + 120.0), screenMaxX - 40.0);
            CGPoint topPt = CGPointMake(revealX, screenTopY);
            CGWarpMouseCursorPosition(topPt);
            cursorMoved = YES;
            CGEventRef mv = CGEventCreateMouseEvent(src, kCGEventMouseMoved, topPt, kCGMouseButtonLeft);
            if (mv) { CGEventPost(kCGHIDEventTap, mv); CFRelease(mv); }
        }

        for (int i = 0; i < 32; i++) {
            readControlRects(&sepRect, &hasSep, &toggleRect, &hasToggle, &alwaysRect, &hasAlways);
            BOOL got = hb_query_status_item_info(window_id, expected_pid, &targetBounds, &targetOnScreen);
            if (!got) targetOnScreen = NO;
            if (got && hasSep && sepRect.size.width <= 100.0 && targetOnScreen &&
                targetBounds.origin.y >= screenTopY - 2.0 &&
                targetBounds.origin.x >= screenMinX - 2.0 &&
                CGRectGetMaxX(targetBounds) <= screenMaxX + 2.0) {
                break;
            }
            usleep(25 * 1000);
        }
        if (needsReveal) {
            usleep(140 * 1000);
            readControlRects(&sepRect, &hasSep, &toggleRect, &hasToggle, &alwaysRect, &hasAlways);
            if (!hb_query_status_item_info(window_id, expected_pid, &targetBounds, &targetOnScreen)) {
                targetOnScreen = NO;
            }
        }

        if (!hasSep) {
            if (src) CFRelease(src);
            hb_cursor_end(&cursorGuard, hasPrevPt && cursorMoved, prevPt);
            restoreBar();
            return 2;
        }

        if (!targetOnScreen || sepRect.size.width > 100.0 ||
            targetBounds.origin.y < screenTopY - 2.0 ||
            targetBounds.origin.x < screenMinX - 2.0 ||
            CGRectGetMaxX(targetBounds) > screenMaxX + 2.0) {
            if (src) CFRelease(src);
            hb_cursor_end(&cursorGuard, hasPrevPt && cursorMoved, prevPt);
            restoreBar();
            return 4;
        }

        double startMidX = targetBounds.origin.x + targetBounds.size.width * 0.5;
        BOOL currentlyVisible = (startMidX >= CGRectGetMaxX(sepRect));
        if ((visible && currentlyVisible) || (!visible && !currentlyVisible)) {
            if (src) CFRelease(src);
            hb_cursor_end(&cursorGuard, hasPrevPt && cursorMoved, prevPt);
            if (out_scan_json) {
                *out_scan_json = doraemon_hidden_bar_scan_items_json(false, false);
            }
            restoreBar();
            return 0;
        }

        double barY = targetBounds.origin.y + targetBounds.size.height * 0.5;
        __block CGPoint startPt = CGPointMake(startMidX, barY);
        double destX = startMidX;
        if (visible) {
            destX = (hasToggle && toggleRect.origin.x >= sepRect.origin.x)
                ? CGRectGetMaxX(toggleRect) + 8.0
                : CGRectGetMaxX(sepRect) + 10.0;
            destX = fmin(destX, screenMaxX - 6.0);
        } else {
            // Keep right of '||' midpoint when third zone is enabled so item lands in hidden, not always_hidden.
            double minXForHidden = hasAlways
                ? (alwaysRect.origin.x + alwaysRect.size.width * 0.5 + 4.0)
                : (screenMinX + 4.0);
            destX = fmax(minXForHidden, sepRect.origin.x - 10.0);
        }
        CGPoint destPt = CGPointMake(destX, barY);

        BOOL (^checkMoved)(int, useconds_t) = ^(int maxChecks, useconds_t pollUs) {
            for (int i = 0; i < maxChecks; i++) {
                usleep(pollUs);
                CGRect afterBounds = CGRectZero;
                CGRect afterSep = sepRect;
                if (sepWinNum > 0) {
                    hb_query_window_info((uint32_t)sepWinNum, &afterSep, NULL);
                }
                double afterSepRight = CGRectGetMaxX(afterSep);
                if (hb_query_status_item_info(window_id, expected_pid, &afterBounds, NULL)) {
                    double afterMidX = afterBounds.origin.x + afterBounds.size.width * 0.5;
                    if (visible ? (afterMidX >= afterSepRight) : (afterMidX < afterSepRight)) {
                        return YES;
                    }
                }
            }
            return NO;
        };

        void (^postDragHop)(double, double, useconds_t) = ^(double curX, double prevX, useconds_t waitUs) {
            CGPoint pt = CGPointMake(curX, barY);
            CGEventRef drag = CGEventCreateMouseEvent(src, kCGEventLeftMouseDragged, pt, kCGMouseButtonLeft);
            if (drag) {
                CGEventSetFlags(drag, kCGEventFlagMaskCommand);
                CGEventSetIntegerValueField(drag, kCGMouseEventDeltaX, (int64_t)llround(curX - prevX));
                CGEventSetIntegerValueField(drag, kCGMouseEventDeltaY, 0);
                CGEventPost(kCGHIDEventTap, drag);
                CFRelease(drag);
            }
            if (waitUs > 0) usleep(waitUs);
        };

        void (^runCmdDrag)(int, useconds_t, useconds_t, useconds_t) = ^(
            int steps, useconds_t downUs, useconds_t stepUs, useconds_t preUpUs
        ) {
            CGEventRef moveStart = CGEventCreateMouseEvent(src, kCGEventMouseMoved, startPt, kCGMouseButtonLeft);
            if (moveStart) { CGEventPost(kCGHIDEventTap, moveStart); CFRelease(moveStart); }
            usleep(8 * 1000);

            CGEventRef cmdDown = CGEventCreateKeyboardEvent(src, (CGKeyCode)55, true);
            if (cmdDown) {
                CGEventSetFlags(cmdDown, kCGEventFlagMaskCommand);
                CGEventPost(kCGHIDEventTap, cmdDown);
                CFRelease(cmdDown);
            }
            usleep(10 * 1000);

            CGEventRef down = CGEventCreateMouseEvent(src, kCGEventLeftMouseDown, startPt, kCGMouseButtonLeft);
            if (down) {
                CGEventSetFlags(down, kCGEventFlagMaskCommand);
                CGEventSetIntegerValueField(down, kCGMouseEventClickState, 1);
                CGEventPost(kCGHIDEventTap, down);
                CFRelease(down);
            }
            usleep(downUs);

            if (steps <= 2) {
                double dist = destPt.x - startPt.x;
                double nudgeX = (fabs(dist) > 10.0)
                    ? (startPt.x + (dist > 0 ? 8.0 : -8.0))
                    : (startPt.x + dist * 0.5);
                postDragHop(nudgeX, startPt.x, stepUs);
                postDragHop(destPt.x, nudgeX, preUpUs);
            } else {
                double prevStepX = startPt.x;
                for (int s = 1; s <= steps; s++) {
                    double curX = startPt.x + (destPt.x - startPt.x) * ((double)s / (double)steps);
                    postDragHop(curX, prevStepX, stepUs);
                    prevStepX = curX;
                }
                if (preUpUs > 0) usleep(preUpUs);
            }

            CGEventRef up = CGEventCreateMouseEvent(src, kCGEventLeftMouseUp, destPt, kCGMouseButtonLeft);
            if (up) {
                CGEventSetFlags(up, kCGEventFlagMaskCommand);
                CGEventPost(kCGHIDEventTap, up);
                CFRelease(up);
            }
            usleep(10 * 1000);

            CGEventRef cmdUp = CGEventCreateKeyboardEvent(src, (CGKeyCode)55, false);
            if (cmdUp) {
                CGEventSetFlags(cmdUp, 0);
                CGEventPost(kCGHIDEventTap, cmdUp);
                CFRelease(cmdUp);
            }
        };

        // Hide & decouple the hardware cursor so synthetic Cmd-drag never visibly sweeps across the screen.
        hb_cursor_begin(&cursorGuard);
        cursorMoved = YES;

        // Pass 1: instant 2-hop jump (~0.1s). Pass 2: fallback multi-step drag (still hidden) if macOS ignored Pass 1.
        runCmdDrag(2, 25 * 1000, 10 * 1000, 25 * 1000);
        BOOL movedOk = checkMoved(5, 20 * 1000);
        if (!movedOk) {
            CGRect retryBounds = CGRectZero;
            BOOL retryOnScreen = NO;
            if (hb_query_status_item_info(window_id, expected_pid, &retryBounds, &retryOnScreen) && retryOnScreen) {
                startPt = CGPointMake(
                    retryBounds.origin.x + retryBounds.size.width * 0.5,
                    retryBounds.origin.y + retryBounds.size.height * 0.5
                );
                runCmdDrag(8, 50 * 1000, 10 * 1000, 45 * 1000);
                movedOk = checkMoved(6, 25 * 1000);
            }
        }

        if (src) CFRelease(src);
        // Restore cursor right away before PNG snapshot capture so the pointer stays seamless.
        hb_cursor_end(&cursorGuard, hasPrevPt, prevPt);

        if (movedOk && out_scan_json) {
            // Capture metadata-only snapshot (skip PNG encoding) so the expanded menu bar collapses ~200ms sooner.
            *out_scan_json = doraemon_hidden_bar_scan_items_json(false, false);
        }

        restoreBar();
        return movedOk ? 0 : 5;
    }
}
