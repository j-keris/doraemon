#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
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

static NSString *hb_png_data_url_from_cgimage(CGImageRef cgImg) {
    if (!cgImg) return nil;
    size_t w = CGImageGetWidth(cgImg);
    size_t h = CGImageGetHeight(cgImg);
    if (w == 0 || h == 0 || w > 1024 || h > 256) return nil;

    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImg];
    if (!rep) return nil;
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!png || png.length == 0 || png.length > 512 * 1024) return nil;
    NSString *b64 = [png base64EncodedStringWithOptions:0];
    return b64.length > 0 ? [@"data:image/png;base64," stringByAppendingString:b64] : nil;
}

static NSString *hb_app_icon_data_url_for_pid(pid_t pid) {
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

- (BOOL)isSeparatorSafelyLeftOfToggle {
    NSWindow *sepWin = self.separatorItem.button.window;
    NSWindow *togWin = self.toggleItem.button.window;
    if (!sepWin || !togWin) return YES;
    return sepWin.frame.origin.x <= togWin.frame.origin.x;
}

- (BOOL)isAlwaysSepSafelyLeftOfSeparator {
    if (!self.alwaysSeparatorItem) return NO;
    NSWindow *aWin = self.alwaysSeparatorItem.button.window;
    NSWindow *sepWin = self.separatorItem.button.window;
    if (!aWin || !sepWin) return YES;
    return aWin.frame.origin.x <= sepWin.frame.origin.x;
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
            CGFloat topY = screens[0].frame.origin.y + screens[0].frame.size.height;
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
    if (effectiveCollapsed && ![self isSeparatorSafelyLeftOfToggle]) {
        effectiveCollapsed = NO;
        self.collapsed = NO;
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

    if (notify) {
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
            ctrl.toggleItem.button.image = [ctrl makeTriggerImageCollapsed:!ctrl.subbarVisible style:ctrl.triggerStyle];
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

char *doraemon_hidden_bar_scan_items_json(bool capture_images, bool temporary_expand) {
    @autoreleasepool {
        __block BOOL wasCollapsed = NO;
        __block BOOL hadAlways = NO;
        __block BOOL wasAlwaysCollapsed = NO;
        __block BOOL enabled = NO;
        __block NSInteger toggleWinNum = -1;
        __block NSInteger sepWinNum = -1;
        __block NSInteger alwaysWinNum = -1;

        hb_run_on_main_sync(^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            enabled = ctrl.enabled;
            if (!enabled) return;
            [ctrl ensureItemsCreated];
            wasCollapsed = (ctrl.separatorItem.length > 500.0);
            hadAlways = (ctrl.alwaysSeparatorItem != nil);
            wasAlwaysCollapsed = (ctrl.alwaysSeparatorItem && ctrl.alwaysSeparatorItem.length > 500.0);
            if (temporary_expand) {
                if (wasCollapsed) {
                    ctrl.separatorItem.length = kDoraSeparatorExpandedLen;
                }
                if (wasAlwaysCollapsed) {
                    ctrl.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
                }
            }
            toggleWinNum = ctrl.toggleItem.button.window.windowNumber;
            sepWinNum = ctrl.separatorItem.button.window.windowNumber;
            alwaysWinNum = ctrl.alwaysSeparatorItem ? ctrl.alwaysSeparatorItem.button.window.windowNumber : -1;
        });

        if (temporary_expand && (wasCollapsed || wasAlwaysCollapsed)) {
            usleep(55 * 1000);
        }

        __block double sepX = 0.0;
        __block double toggleX = 0.0;
        __block double alwaysX = -1e9;
        __block BOOL hasSep = NO;
        __block BOOL hasAlwaysPos = NO;

        hb_run_on_main_sync(^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (ctrl.toggleItem.button.window) {
                toggleX = hb_cocoa_rect_to_top_left(ctrl.toggleItem.button.window.frame).origin.x;
            }
            if (ctrl.separatorItem.button.window) {
                sepX = hb_cocoa_rect_to_top_left(ctrl.separatorItem.button.window.frame).origin.x;
                hasSep = YES;
            }
            if (ctrl.alwaysSeparatorItem.button.window) {
                alwaysX = hb_cocoa_rect_to_top_left(ctrl.alwaysSeparatorItem.button.window.frame).origin.x;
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
        NSMutableArray<NSDictionary *> *items = [NSMutableArray array];
        NSMutableDictionary<NSNumber *, NSString *> *appIconCache = [NSMutableDictionary dictionary];

        if (rawList) {
            NSArray *winList = (__bridge_transfer NSArray *)rawList;
            for (NSDictionary *info in winList) {
                NSNumber *layerNum = info[(id)kCGWindowLayer];
                if (!layerNum || layerNum.integerValue != 25) continue;

                NSNumber *widNum = info[(id)kCGWindowNumber];
                if (!widNum) continue;
                NSInteger wid = widNum.integerValue;
                if (wid == toggleWinNum || wid == sepWinNum || wid == alwaysWinNum) continue;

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
                // Only collect menu bar row near top of screen (y around 0..44).
                if (bounds.origin.y < -8.0 || bounds.origin.y > 48.0) continue;

                NSString *title = info[(id)kCGWindowName] ?: @"";
                // Skip invisible system placeholder items like Control Center spacer.
                if ([ownerName isEqualToString:@"Control Center"] && [title isEqualToString:@"BentoBox"]) {
                    // keep or skip gracefully; skip if width > 80
                    if (bounds.size.width > 80.0) continue;
                }

                NSString *zone = @"visible";
                if (enabled && hasSep) {
                    double midX = bounds.origin.x + bounds.size.width * 0.5;
                    if (midX < sepX) {
                        if (hadAlways && hasAlwaysPos && midX < alwaysX) {
                            zone = @"always_hidden";
                        } else {
                            zone = @"hidden";
                        }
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
                if (!iconUrl && capture_images) {
                    NSString *cached = appIconCache[@(pid)];
                    if (!cached) {
                        cached = hb_app_icon_data_url_for_pid(pid) ?: @"";
                        appIconCache[@(pid)] = cached;
                    }
                    if (cached.length > 0) iconUrl = cached;
                }

                NSRunningApplication *runApp = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
                NSString *bundleId = runApp.bundleIdentifier ?: @"";

                [items addObject:@{
                    @"windowId" : @((uint32_t)wid),
                    @"pid" : @((int32_t)pid),
                    @"ownerName" : ownerName,
                    @"title" : title,
                    @"bundleId" : bundleId,
                    @"zone" : zone,
                    @"x" : @(bounds.origin.x),
                    @"y" : @(bounds.origin.y),
                    @"width" : @(bounds.size.width),
                    @"height" : @(bounds.size.height),
                    @"iconDataUrl" : iconUrl ?: @"",
                    @"isNativeIcon" : @(isNativeIcon),
                }];
            }
        }

        if (temporary_expand && (wasCollapsed || wasAlwaysCollapsed)) {
            hb_run_on_main_sync(^{
                DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
                if (ctrl.enabled) {
                    if (wasCollapsed && [ctrl isSeparatorSafelyLeftOfToggle]) {
                        ctrl.separatorItem.length = kDoraSeparatorCollapsedLen;
                    }
                    if (wasAlwaysCollapsed && ctrl.alwaysSeparatorItem && [ctrl isAlwaysSepSafelyLeftOfSeparator]) {
                        ctrl.alwaysSeparatorItem.length = kDoraSeparatorCollapsedLen;
                    }
                }
            });
        }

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
            @"accessibility" : @(CGPreflightPostEventAccess() ? YES : NO),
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

bool doraemon_hidden_bar_click_item(uint32_t window_id, bool right_click, int32_t recollapse_secs) {
    if (window_id == 0) return false;
    if (@available(macOS 10.15, *)) {
        if (!CGPreflightPostEventAccess()) return false;
    }

    @autoreleasepool {
        // Temporarily expand top menu bar so the real NSStatusItem is clickable and its native menu anchors properly.
        hb_run_on_main_sync(^{
            DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
            if (ctrl.enabled) {
                if (ctrl.separatorItem) {
                    ctrl.separatorItem.length = kDoraSeparatorExpandedLen;
                    ctrl.separatorItem.button.image = [ctrl makeSeparatorImageDouble:NO];
                    ctrl.separatorItem.button.alphaValue = 0.72;
                }
                if (ctrl.alwaysSeparatorItem) {
                    ctrl.alwaysSeparatorItem.length = kDoraAlwaysSepExpandedLen;
                    ctrl.alwaysSeparatorItem.button.image = [ctrl makeSeparatorImageDouble:YES];
                    ctrl.alwaysSeparatorItem.button.alphaValue = 0.65;
                }
            }
        });

        usleep(60 * 1000);

        CGRect targetBounds = CGRectZero;
        BOOL found = NO;
        CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)window_id);
        if (list) {
            NSArray *arr = (__bridge_transfer NSArray *)list;
            NSDictionary *info = arr.firstObject;
            NSDictionary *bd = info[(id)kCGWindowBounds];
            if (bd && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bd, &targetBounds)) {
                found = (targetBounds.size.width > 1.0 && targetBounds.size.height > 1.0);
            }
        }

        if (!found) {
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

        // Save previous cursor position (top-left global DIP coords).
        CGEventRef posEvt = CGEventCreate(NULL);
        CGPoint prevPt = posEvt ? CGEventGetLocation(posEvt) : clickPt;
        if (posEvt) CFRelease(posEvt);

        CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
        CGEventType downType = right_click ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
        CGEventType upType = right_click ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
        CGMouseButton btn = right_click ? kCGMouseButtonRight : kCGMouseButtonLeft;

        CGEventRef move = CGEventCreateMouseEvent(src, kCGEventMouseMoved, clickPt, btn);
        CGEventRef down = CGEventCreateMouseEvent(src, downType, clickPt, btn);
        CGEventRef up = CGEventCreateMouseEvent(src, upType, clickPt, btn);
        if (move) { CGEventPost(kCGHIDEventTap, move); CFRelease(move); }
        usleep(12 * 1000);
        if (down) { CGEventPost(kCGHIDEventTap, down); CFRelease(down); }
        usleep(18 * 1000);
        if (up) { CGEventPost(kCGHIDEventTap, up); CFRelease(up); }
        if (src) CFRelease(src);

        // Restore cursor shortly after triggering if we didn't need to keep hovering right on it.
        usleep(35 * 1000);
        CGWarpMouseCursorPosition(prevPt);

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
                if (c.subbarMode || c.autoCollapseSecs > 0) {
                    c.collapsed = YES;
                    c.revealAlwaysHidden = NO;
                    [c refreshAppearanceNotify:YES];
                }
            }];
        });

        return true;
    }
}
