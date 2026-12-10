#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <os/lock.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import <math.h>

typedef void (*doraemon_capture_cursor_cb_t)(double global_x, double global_y);

static NSHashTable<NSWindow *> *gCaptureWindows = nil;
static id gCaptureLocalMouseMonitor = nil;
static id gCaptureGlobalMouseMonitor = nil;
static doraemon_capture_cursor_cb_t gCaptureCursorCallback = NULL;
static CFTimeInterval gLastGlobalCursorEmit = 0.0;
static uint64_t gCaptureShowEpoch = 0;

static NSView *capture_find_wkwebview(NSView *root) {
    if (!root) return nil;
    Class wkClass = NSClassFromString(@"WKWebView");
    if (wkClass && [root isKindOfClass:wkClass]) {
        return root;
    }
    for (NSView *sub in root.subviews) {
        NSView *found = capture_find_wkwebview(sub);
        if (found) return found;
    }
    return nil;
}

static NSHashTable<NSWindow *> *capture_windows_table(void) {
    if (!gCaptureWindows) {
        gCaptureWindows = [NSHashTable weakObjectsHashTable];
    }
    return gCaptureWindows;
}

static NSRect capture_cg_rect_to_cocoa(double x, double y, double w, double h) {
    CGRect mainBounds = CGDisplayBounds(CGMainDisplayID());
    double mainHeight = mainBounds.size.height;
    double cocoaY = mainHeight - (y + h);
    return NSMakeRect((CGFloat)x, (CGFloat)cocoaY, (CGFloat)w, (CGFloat)h);
}

static bool capture_rect_differs(NSRect a, NSRect b) {
    return fabs(a.origin.x - b.origin.x) > 0.5 ||
           fabs(a.origin.y - b.origin.y) > 0.5 ||
           fabs(a.size.width - b.size.width) > 0.5 ||
           fabs(a.size.height - b.size.height) > 0.5;
}

extern void doraemon_win_force_accessory_override(bool *out_policy_changed);

static void capture_apply_base_window_attrs(NSWindow *win, double x, double y, double w, double h) {
    if (!win) return;
    [capture_windows_table() addObject:win];

    [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
    [win setHidesOnDeactivate:NO];
    [win setLevel:NSScreenSaverWindowLevel];
    NSWindowCollectionBehavior behavior =
        (NSWindowCollectionBehaviorCanJoinAllSpaces |
         NSWindowCollectionBehaviorStationary |
         NSWindowCollectionBehaviorIgnoresCycle |
         NSWindowCollectionBehaviorFullScreenAuxiliary);
    if (@available(macOS 13.0, *)) {
        behavior |= NSWindowCollectionBehaviorCanJoinAllApplications;
    }
    [win setCollectionBehavior:behavior];
    [win setHasShadow:NO];
    [win setOpaque:NO];
    [win setBackgroundColor:[NSColor clearColor]];
    [win setAcceptsMouseMovedEvents:YES];
    [win setIgnoresMouseEvents:NO];
    [win setAllowsToolTipsWhenApplicationIsInactive:YES];

    if (isfinite(x) && isfinite(y) && isfinite(w) && isfinite(h) && w > 0.0 && h > 0.0) {
        NSRect targetFrame = capture_cg_rect_to_cocoa(x, y, w, h);
        if (capture_rect_differs(win.frame, targetFrame)) {
            [win setFrame:targetFrame display:NO animate:NO];
        }
    }
}

static bool capture_responder_in_webview(NSWindow *win, NSView *webView) {
    if (!win || !webView) return false;
    NSResponder *fr = win.firstResponder;
    if (!fr) return false;
    if (fr == webView) return true;
    if ([fr isKindOfClass:[NSView class]]) {
        return [(NSView *)fr isDescendantOf:webView] ? true : false;
    }
    return false;
}

static void capture_focus_webview_if_needed(NSWindow *win) {
    if (!win || !win.isVisible) return;
    NSView *webView = capture_find_wkwebview(win.contentView);
    if (webView && !capture_responder_in_webview(win, webView)) {
        [win makeFirstResponder:webView];
    }
}

static void capture_make_key_and_focus_webview(NSWindow *win) {
    if (!win || !win.isVisible) return;
    [win makeKeyAndOrderFront:nil];
    capture_focus_webview_if_needed(win);
}

static NSWindow *capture_visible_window_at_cocoa_point(NSPoint pt) {
    if (!gCaptureWindows) return nil;
    for (NSWindow *win in gCaptureWindows) {
        if (win && win.isVisible && NSPointInRect(pt, win.frame)) {
            return win;
        }
    }
    return nil;
}

static bool capture_has_any_visible_window(void) {
    if (!gCaptureWindows) return false;
    for (NSWindow *win in gCaptureWindows) {
        if (win && win.isVisible) {
            return true;
        }
    }
    return false;
}

void doraemon_capture_configure_window(void *ns_win_ptr, double x, double y, double w, double h) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        capture_apply_base_window_attrs(win, x, y, w, h);
    }
}

void doraemon_capture_show_window(
    void *ns_win_ptr,
    double x,
    double y,
    double w,
    double h,
    bool make_key
) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        capture_apply_base_window_attrs(win, x, y, w, h);

        if (!make_key) {
            // Non-focus display overlays must never steal key status from the cursor's display.
            uint64_t showEpoch = gCaptureShowEpoch;
            [win orderFrontRegardless];
            // Reactive zero-IPC Space tag re-registration for BOTH Regular policy and reused
            // overlays that retained stale Space tags after an off-main Accessory switch.
            bool reordered = false;
            if (!win.isOnActiveSpace) {
                if ([NSApp activationPolicy] != NSApplicationActivationPolicyAccessory) {
                    doraemon_win_force_accessory_override(NULL);
                }
                [win orderOut:nil];
                [win setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                capture_apply_base_window_attrs(win, 0.0, 0.0, 0.0, 0.0);
                [win orderFrontRegardless];
                reordered = true;
            }
            if (reordered || !win.isOnActiveSpace) {
                __weak NSWindow *weakWin = win;
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSWindow *strongWin = weakWin;
                    if (!strongWin || !strongWin.isVisible || gCaptureShowEpoch != showEpoch) return;
                    if (!strongWin.isOnActiveSpace) {
                        [strongWin orderOut:nil];
                        [strongWin setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                        capture_apply_base_window_attrs(strongWin, 0.0, 0.0, 0.0, 0.0);
                        [strongWin orderFrontRegardless];
                    }
                });
            }
            return;
        }

        uint64_t epoch = ++gCaptureShowEpoch;
        [win orderFrontRegardless];
        if (!win.isOnActiveSpace) {
            if ([NSApp activationPolicy] != NSApplicationActivationPolicyAccessory) {
                doraemon_win_force_accessory_override(NULL);
            }
            [win orderOut:nil];
            [win setCollectionBehavior:NSWindowCollectionBehaviorDefault];
            capture_apply_base_window_attrs(win, 0.0, 0.0, 0.0, 0.0);
            [win orderFrontRegardless];
        }

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
        if (@available(macOS 14.0, *)) {
            [NSApp activate];
        }

        capture_make_key_and_focus_webview(win);

        // macOS 14+ cooperative activation may complete on a subsequent runloop turn;
        // reinforce key window + WKWebView firstResponder so mouseMoved and Esc work immediately.
        __weak NSWindow *weakWin = win;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSWindow *strongWin = weakWin;
            if (!strongWin || !strongWin.isVisible || gCaptureShowEpoch != epoch) return;
            NSPoint loc = [NSEvent mouseLocation];
            NSWindow *underCursor = capture_visible_window_at_cocoa_point(loc);
            NSWindow *target = underCursor ? underCursor : strongWin;
            if (!target.isOnActiveSpace) {
                [target orderOut:nil];
                [target setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                capture_apply_base_window_attrs(target, 0.0, 0.0, 0.0, 0.0);
                [target orderFrontRegardless];
            }
            capture_make_key_and_focus_webview(target);
        });

        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(35 * NSEC_PER_MSEC)),
            dispatch_get_main_queue(),
            ^{
                NSWindow *strongWin = weakWin;
                if (!strongWin || !strongWin.isVisible || gCaptureShowEpoch != epoch) return;
                NSPoint loc = [NSEvent mouseLocation];
                NSWindow *underCursor = capture_visible_window_at_cocoa_point(loc);
                NSWindow *target = underCursor ? underCursor : strongWin;
                if (!target.isOnActiveSpace) {
                    [target orderOut:nil];
                    [target setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                    capture_apply_base_window_attrs(target, 0.0, 0.0, 0.0, 0.0);
                    [target orderFrontRegardless];
                }
                if (!target.isKeyWindow) {
                    capture_make_key_and_focus_webview(target);
                } else {
                    capture_focus_webview_if_needed(target);
                }
            }
        );
    }
}

void doraemon_capture_hide_window(void *ns_win_ptr) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
        [win orderOut:nil];
    }
}

void doraemon_capture_start_cursor_monitor(doraemon_capture_cursor_cb_t cb) {
    @autoreleasepool {
        gCaptureCursorCallback = cb;
        gLastGlobalCursorEmit = 0.0;

        if (!gCaptureLocalMouseMonitor) {
            gCaptureLocalMouseMonitor = [NSEvent
                addLocalMonitorForEventsMatchingMask:(NSEventMaskMouseMoved | NSEventMaskScrollWheel)
                                             handler:^NSEvent * _Nullable(NSEvent *event) {
                if (!capture_has_any_visible_window()) return event;
                NSPoint loc = [NSEvent mouseLocation];
                NSWindow *target = capture_visible_window_at_cocoa_point(loc);
                if (target) {
                    if (!target.isKeyWindow) {
                        [target makeKeyWindow];
                    }
                    capture_focus_webview_if_needed(target);
                }
                return event;
            }];
        }

        if (!gCaptureGlobalMouseMonitor) {
            gCaptureGlobalMouseMonitor = [NSEvent
                addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved
                                              handler:^(NSEvent * _Nonnull event) {
                (void)event;
                if (!gCaptureCursorCallback || !capture_has_any_visible_window()) return;
                NSPoint loc = [NSEvent mouseLocation];
                NSWindow *target = capture_visible_window_at_cocoa_point(loc);
                if (!target) return;

                CFTimeInterval now = CFAbsoluteTimeGetCurrent();
                if (now - gLastGlobalCursorEmit < 0.014) {
                    return;
                }
                gLastGlobalCursorEmit = now;

                CGRect mainBounds = CGDisplayBounds(CGMainDisplayID());
                double cgX = (double)loc.x;
                double cgY = (double)mainBounds.size.height - (double)loc.y;
                gCaptureCursorCallback(cgX, cgY);
            }];
        }
    }
}

void doraemon_capture_stop_cursor_monitor(void) {
    @autoreleasepool {
        gCaptureShowEpoch++;
        gCaptureCursorCallback = NULL;
        gLastGlobalCursorEmit = 0.0;
        if (gCaptureLocalMouseMonitor) {
            [NSEvent removeMonitor:gCaptureLocalMouseMonitor];
            gCaptureLocalMouseMonitor = nil;
        }
        if (gCaptureGlobalMouseMonitor) {
            [NSEvent removeMonitor:gCaptureGlobalMouseMonitor];
            gCaptureGlobalMouseMonitor = nil;
        }
    }
}

// ---------------------------------------------------------------------------
// App Nap suppression during active capture launch
// ---------------------------------------------------------------------------

void *doraemon_capture_begin_activity(void) {
    @autoreleasepool {
        NSActivityOptions opts =
            NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical;
        id<NSObject> token = [[NSProcessInfo processInfo]
            beginActivityWithOptions:opts
                              reason:@"Doraemon capture overlay launch"];
        if (!token) return NULL;
        return (__bridge_retained void *)token;
    }
}

void doraemon_capture_end_activity(void *token_ptr) {
    if (!token_ptr) return;
    @autoreleasepool {
        id<NSObject> token = (__bridge_transfer id<NSObject>)token_ptr;
        [[NSProcessInfo processInfo] endActivity:token];
    }
}

// ---------------------------------------------------------------------------
// macOS 14+ in-process parallel ScreenCaptureKit display capture -> 32-bit BMP
// ---------------------------------------------------------------------------

typedef struct {
    uint32_t display_id;
    double x;
    double y;
    double width;
    double height;
    uint32_t pixel_width;
    uint32_t pixel_height;
    uint8_t *bmp_bytes;
    size_t bmp_len;
} DoraemonSckFrameOut;

#define DORAEMON_SCK_MAX_DISPLAYS 32
#define DORAEMON_SCK_TOTAL_TIMEOUT_SEC 2.0
#define DORAEMON_SCK_DIM_TOLERANCE_PX 2

typedef struct {
    CGDirectDisplayID display_id;
    CGRect bounds;
} DoraemonActiveDisplayInfo;

static bool capture_rect_matches_approx(CGRect a, CGRect b) {
    return fabs((double)a.origin.x - (double)b.origin.x) <= 1.0 &&
           fabs((double)a.origin.y - (double)b.origin.y) <= 1.0 &&
           fabs((double)a.size.width - (double)b.size.width) <= 1.0 &&
           fabs((double)a.size.height - (double)b.size.height) <= 1.0;
}

static size_t capture_enum_active_displays(DoraemonActiveDisplayInfo *out, size_t max_count) {
    uint32_t count = 0;
    if (CGGetActiveDisplayList(0, NULL, &count) != kCGErrorSuccess || count == 0) {
        return 0;
    }
    uint32_t cap = count < (uint32_t)max_count ? count : (uint32_t)max_count;
    CGDirectDisplayID ids[DORAEMON_SCK_MAX_DISPLAYS];
    if (cap > DORAEMON_SCK_MAX_DISPLAYS) cap = DORAEMON_SCK_MAX_DISPLAYS;
    uint32_t actual = 0;
    if (CGGetActiveDisplayList(cap, ids, &actual) != kCGErrorSuccess || actual == 0) {
        return 0;
    }
    if (actual > cap) actual = cap;

    size_t written = 0;
    for (uint32_t i = 0; i < actual; i++) {
        CGDirectDisplayID did = ids[i];
        // Skip secondary mirrored displays so capture-0..N map 1-to-1 to distinct logical screens.
        if (CGDisplayMirrorsDisplay(did) != kCGNullDirectDisplay) {
            continue;
        }
        CGRect bounds = CGDisplayBounds(did);
        if (!isfinite(bounds.origin.x) || !isfinite(bounds.origin.y) ||
            !isfinite(bounds.size.width) || !isfinite(bounds.size.height) ||
            bounds.size.width <= 0.0 || bounds.size.height <= 0.0) {
            continue;
        }
        out[written].display_id = did;
        out[written].bounds = bounds;
        written++;
    }
    return written;
}

static void capture_write_bmp32_header(uint8_t *buf, uint32_t w, uint32_t h, uint32_t totalBytes) {
    memset(buf, 0, 54);
    buf[0] = 'B';
    buf[1] = 'M';
    uint32_t dataOff = 54;
    uint32_t hdrSize = 40;
    int32_t bw = (int32_t)w;
    int32_t bh = -(int32_t)h; // top-down DIB: matches CGImage row order without vertical flip
    uint16_t planes = 1;
    uint16_t bpp = 32;
    uint32_t imageSize = totalBytes - 54;
    memcpy(buf + 2, &totalBytes, 4);
    memcpy(buf + 10, &dataOff, 4);
    memcpy(buf + 14, &hdrSize, 4);
    memcpy(buf + 18, &bw, 4);
    memcpy(buf + 22, &bh, 4);
    memcpy(buf + 26, &planes, 2);
    memcpy(buf + 28, &bpp, 2);
    memcpy(buf + 34, &imageSize, 4);
}

static bool capture_encode_cgimage_to_srgb_bmp_buf(
    CGImageRef img,
    uint8_t **out_buf,
    size_t *out_len
) {
    *out_buf = NULL;
    *out_len = 0;
    if (!img) return false;
    size_t w = CGImageGetWidth(img);
    size_t h = CGImageGetHeight(img);
    if (w == 0 || h == 0 || w > 32768 || h > 32768) return false;

    uint64_t rowBytes64 = (uint64_t)w * 4ULL;
    uint64_t pixelBytes64 = rowBytes64 * (uint64_t)h;
    uint64_t totalBytes64 = 54ULL + pixelBytes64;
    if (totalBytes64 > (uint64_t)UINT32_MAX) return false;

    size_t rowBytes = (size_t)rowBytes64;
    size_t totalBytes = (size_t)totalBytes64;

    // Fast path: verify exact 8-bpc 32-bpp little-endian BGRA/BGRX layout + sRGB color space.
    size_t bpc = CGImageGetBitsPerComponent(img);
    size_t bpp = CGImageGetBitsPerPixel(img);
    CGBitmapInfo bitmapInfo = CGImageGetBitmapInfo(img);
    CGImageAlphaInfo alphaInfo = CGImageGetAlphaInfo(img);
    CGColorSpaceRef imgCs = CGImageGetColorSpace(img);
    CFStringRef csName = imgCs ? CGColorSpaceGetName(imgCs) : NULL;

    bool isFastBgraSrgb =
        (bpc == 8) &&
        (bpp == 32) &&
        ((bitmapInfo & kCGBitmapFloatComponents) == 0) &&
        ((bitmapInfo & kCGBitmapByteOrderMask) == kCGBitmapByteOrder32Little) &&
        (alphaInfo == kCGImageAlphaNoneSkipFirst ||
         alphaInfo == kCGImageAlphaPremultipliedFirst ||
         alphaInfo == kCGImageAlphaFirst) &&
        (csName != NULL && CFEqual(csName, kCGColorSpaceSRGB));

    if (isFastBgraSrgb) {
        size_t srcBpr = CGImageGetBytesPerRow(img);
        CGDataProviderRef prov = CGImageGetDataProvider(img);
        CFDataRef raw = prov ? CGDataProviderCopyData(prov) : NULL;
        if (raw) {
            CFIndex rawLen = CFDataGetLength(raw);
            uint64_t minNeeded = (uint64_t)(h - 1) * (uint64_t)srcBpr + (uint64_t)rowBytes;
            if (srcBpr >= rowBytes && rawLen > 0 && (uint64_t)rawLen >= minNeeded) {
                uint8_t *buf = (uint8_t *)malloc(totalBytes);
                if (buf) {
                    capture_write_bmp32_header(buf, (uint32_t)w, (uint32_t)h, (uint32_t)totalBytes);
                    const uint8_t *src = CFDataGetBytePtr(raw);
                    uint8_t *dst = buf + 54;
                    for (size_t y = 0; y < h; y++) {
                        uint8_t *drow = dst + y * rowBytes;
                        memcpy(drow, src + y * srcBpr, rowBytes);
                        // Force opaque alpha byte (0xFF) via byte writes (buf + 54 is 2-byte aligned).
                        for (size_t off = 3; off < rowBytes; off += 4) {
                            drow[off] = 0xFF;
                        }
                    }
                    CFRelease(raw);
                    *out_buf = buf;
                    *out_len = totalBytes;
                    return true;
                }
            }
            CFRelease(raw);
        }
    }

    // Color-convert / repack fallback: render into an aligned CoreGraphics sRGB BGRA32 context
    // (row 0 in memory is already the top row — do NOT flip Y), then copy into the top-down BMP.
    CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (srgb) {
        CGContextRef ctx = CGBitmapContextCreate(
            NULL,
            w,
            h,
            8,
            0,
            srgb,
            (uint32_t)kCGImageAlphaNoneSkipFirst | (uint32_t)kCGBitmapByteOrder32Little
        );
        if (ctx) {
            CGContextSetBlendMode(ctx, kCGBlendModeCopy);
            CGContextDrawImage(ctx, CGRectMake(0.0, 0.0, (CGFloat)w, (CGFloat)h), img);
            const uint8_t *ctxData = (const uint8_t *)CGBitmapContextGetData(ctx);
            size_t ctxBpr = CGBitmapContextGetBytesPerRow(ctx);
            if (ctxData && ctxBpr >= rowBytes) {
                uint8_t *buf = (uint8_t *)malloc(totalBytes);
                if (buf) {
                    capture_write_bmp32_header(buf, (uint32_t)w, (uint32_t)h, (uint32_t)totalBytes);
                    uint8_t *dst = buf + 54;
                    for (size_t y = 0; y < h; y++) {
                        uint8_t *drow = dst + y * rowBytes;
                        memcpy(drow, ctxData + y * ctxBpr, rowBytes);
                        for (size_t off = 3; off < rowBytes; off += 4) {
                            drow[off] = 0xFF;
                        }
                    }
                    CGContextRelease(ctx);
                    CGColorSpaceRelease(srgb);
                    *out_buf = buf;
                    *out_len = totalBytes;
                    return true;
                }
            }
            CGContextRelease(ctx);
        }
        CGColorSpaceRelease(srgb);
    }

    // Final ImageIO fallback (strictly checks finalize return value).
    if (@available(macOS 11.0, *)) {
        NSMutableData *encoded = [NSMutableData data];
        CGImageDestinationRef dst = CGImageDestinationCreateWithData(
            (__bridge CFMutableDataRef)encoded,
            (__bridge CFStringRef)UTTypeBMP.identifier,
            1,
            NULL
        );
        if (dst) {
            CGImageDestinationAddImage(dst, img, NULL);
            BOOL ok = CGImageDestinationFinalize(dst);
            CFRelease(dst);
            if (ok && encoded.length > 54) {
                uint8_t *buf = (uint8_t *)malloc(encoded.length);
                if (buf) {
                    memcpy(buf, encoded.bytes, encoded.length);
                    *out_buf = buf;
                    *out_len = encoded.length;
                    return true;
                }
            }
        }
    }
    return false;
}

@interface DoraemonSckSlot : NSObject
@property (nonatomic, assign) uint32_t displayId;
@property (nonatomic, assign) CGRect bounds;
@property (nonatomic, assign) uint32_t pixelWidth;
@property (nonatomic, assign) uint32_t pixelHeight;
@property (nonatomic, assign) uint8_t *bmpBuf;
@property (nonatomic, assign) size_t bmpLen;
@property (nonatomic, assign) BOOL ok;
@end

@implementation DoraemonSckSlot
- (void)dealloc {
    if (_bmpBuf) {
        free(_bmpBuf);
        _bmpBuf = NULL;
    }
}
@end

@interface DoraemonSckBatchState : NSObject {
@public
    os_unfair_lock _lock;
}
@property (nonatomic, assign) BOOL cancelled;
@property (nonatomic, assign) BOOL failed;
@property (nonatomic, strong, nullable) SCShareableContent *fetchedContent;
@property (nonatomic, strong) NSMutableArray<DoraemonSckSlot *> *slots;
@end

@implementation DoraemonSckBatchState
- (instancetype)initWithCount:(NSUInteger)count {
    self = [super init];
    if (self) {
        _lock = OS_UNFAIR_LOCK_INIT;
        _cancelled = NO;
        _failed = NO;
        _slots = [NSMutableArray arrayWithCapacity:count];
        for (NSUInteger i = 0; i < count; i++) {
            [_slots addObject:[[DoraemonSckSlot alloc] init]];
        }
    }
    return self;
}
@end

static void capture_compute_target_pixels(
    CGDirectDisplayID displayID,
    CGRect bounds,
    CGRect filterRect,
    float filterScale,
    size_t *outW,
    size_t *outH
) {
    size_t tw = 0;
    size_t th = 0;
    if (isfinite(filterRect.size.width) && isfinite(filterRect.size.height) &&
        filterRect.size.width > 0.0 && filterRect.size.height > 0.0 &&
        isfinite(filterScale) && filterScale >= 0.5f && filterScale <= 8.0f) {
        tw = (size_t)llround((double)filterRect.size.width * (double)filterScale);
        th = (size_t)llround((double)filterRect.size.height * (double)filterScale);
    }
    if (tw == 0 || th == 0) {
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(displayID);
        if (mode) {
            tw = CGDisplayModeGetPixelWidth(mode);
            th = CGDisplayModeGetPixelHeight(mode);
            CGDisplayModeRelease(mode);
            // Align unrotated mode dimensions with logical bounds orientation (90°/270° rotated displays).
            bool boundsLandscape = bounds.size.width > bounds.size.height;
            bool boundsPortrait = bounds.size.height > bounds.size.width;
            if ((boundsLandscape && th > tw) || (boundsPortrait && tw > th)) {
                size_t tmp = tw;
                tw = th;
                th = tmp;
            }
        }
    }
    if (tw == 0 || th == 0) {
        tw = (size_t)llround((double)bounds.size.width);
        th = (size_t)llround((double)bounds.size.height);
    }
    *outW = tw;
    *outH = th;
}

bool doraemon_capture_all_displays_sck(DoraemonSckFrameOut **out_frames, size_t *out_count) {
    if (out_frames) *out_frames = NULL;
    if (out_count) *out_count = 0;
    if (!out_frames || !out_count) return false;

    @autoreleasepool {
        if (!CGPreflightScreenCaptureAccess()) {
            return false;
        }
        if (@available(macOS 14.0, *)) {
            if (![SCShareableContent class] || ![SCScreenshotManager class]) {
                return false;
            }

            DoraemonActiveDisplayInfo preDisplays[DORAEMON_SCK_MAX_DISPLAYS];
            size_t displayCount = capture_enum_active_displays(preDisplays, DORAEMON_SCK_MAX_DISPLAYS);
            if (displayCount == 0) {
                return false;
            }

            dispatch_time_t deadline = dispatch_time(
                DISPATCH_TIME_NOW,
                (int64_t)(DORAEMON_SCK_TOTAL_TIMEOUT_SEC * (double)NSEC_PER_SEC)
            );

            // Step 1: Enumerate SCDisplays under the unified monotonic deadline using heap-owned state.
            DoraemonSckBatchState *state = [[DoraemonSckBatchState alloc] initWithCount:displayCount];
            for (size_t i = 0; i < displayCount; i++) {
                state.slots[i].displayId = preDisplays[i].display_id;
                state.slots[i].bounds = preDisplays[i].bounds;
            }

            dispatch_semaphore_t contentSem = dispatch_semaphore_create(0);
            [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                       onScreenWindowsOnly:YES
                                                         completionHandler:^(SCShareableContent * _Nullable content,
                                                                             NSError * _Nullable error) {
                (void)error;
                os_unfair_lock_lock(&state->_lock);
                if (!state.cancelled && content) {
                    state.fetchedContent = content;
                }
                os_unfair_lock_unlock(&state->_lock);
                dispatch_semaphore_signal(contentSem);
            }];

            if (dispatch_semaphore_wait(contentSem, deadline) != 0) {
                os_unfair_lock_lock(&state->_lock);
                state.cancelled = YES;
                os_unfair_lock_unlock(&state->_lock);
                return false;
            }

            os_unfair_lock_lock(&state->_lock);
            SCShareableContent *content = state.fetchedContent;
            state.fetchedContent = nil;
            os_unfair_lock_unlock(&state->_lock);
            if (!content || content.displays.count == 0) {
                return false;
            }

            // Build strict 1-to-1 map from preDisplays[i].display_id -> SCDisplay (no missing/dup).
            NSMutableArray<SCDisplay *> *matchedDisplays = [NSMutableArray arrayWithCapacity:displayCount];
            for (size_t i = 0; i < displayCount; i++) {
                CGDirectDisplayID wantId = preDisplays[i].display_id;
                SCDisplay *found = nil;
                for (SCDisplay *cand in content.displays) {
                    if (cand.displayID == wantId) {
                        if (found != nil) {
                            // Duplicate SCDisplay for the same displayID -> abort to fallback.
                            return false;
                        }
                        found = cand;
                    }
                }
                if (!found) {
                    return false;
                }
                [matchedDisplays addObject:found];
            }

            // Step 2: Capture all displays in parallel using ScreenCaptureKit SCScreenshotManager.
            dispatch_group_t grp = dispatch_group_create();
            for (size_t i = 0; i < displayCount; i++) {
                SCDisplay *disp = matchedDisplays[i];
                CGRect bounds = preDisplays[i].bounds;
                SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:disp excludingWindows:@[]];
                if (!filter) {
                    os_unfair_lock_lock(&state->_lock);
                    state.cancelled = YES;
                    state.failed = YES;
                    os_unfair_lock_unlock(&state->_lock);
                    return false;
                }

                CGRect filterRect = filter.contentRect;
                float filterScale = filter.pointPixelScale;
                if (isfinite(filterRect.size.width) && isfinite(filterRect.size.height) &&
                    filterRect.size.width > 0.0 && filterRect.size.height > 0.0) {
                    if (fabs((double)filterRect.size.width - (double)bounds.size.width) > 2.0 ||
                        fabs((double)filterRect.size.height - (double)bounds.size.height) > 2.0) {
                        os_unfair_lock_lock(&state->_lock);
                        state.cancelled = YES;
                        state.failed = YES;
                        os_unfair_lock_unlock(&state->_lock);
                        return false;
                    }
                }

                size_t targetW = 0;
                size_t targetH = 0;
                capture_compute_target_pixels(disp.displayID, bounds, filterRect, filterScale, &targetW, &targetH);
                if (targetW == 0 || targetH == 0 || targetW > 32768 || targetH > 32768) {
                    os_unfair_lock_lock(&state->_lock);
                    state.cancelled = YES;
                    state.failed = YES;
                    os_unfair_lock_unlock(&state->_lock);
                    return false;
                }

                SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
                cfg.width = targetW;
                cfg.height = targetH;
                cfg.showsCursor = NO;
                cfg.scalesToFit = NO;
                cfg.pixelFormat = kCVPixelFormatType_32BGRA;
                cfg.colorSpaceName = kCGColorSpaceSRGB;

                dispatch_group_enter(grp);
                NSUInteger slotIdx = (NSUInteger)i;
                [SCScreenshotManager captureImageWithFilter:filter
                                              configuration:cfg
                                          completionHandler:^(CGImageRef _Nullable img,
                                                              NSError * _Nullable err) {
                    (void)err;
                    @autoreleasepool {
                        os_unfair_lock_lock(&state->_lock);
                        BOOL alreadyCancelled = state.cancelled;
                        os_unfair_lock_unlock(&state->_lock);
                        if (alreadyCancelled) {
                            dispatch_group_leave(grp);
                            return;
                        }

                        uint8_t *bmpBuf = NULL;
                        size_t bmpLen = 0;
                        uint32_t actualW = 0;
                        uint32_t actualH = 0;
                        BOOL valid = NO;

                        if (img) {
                            size_t iw = CGImageGetWidth(img);
                            size_t ih = CGImageGetHeight(img);
                            long dwDiff = labs((long)iw - (long)targetW);
                            long dhDiff = labs((long)ih - (long)targetH);
                            if (iw > 0 && ih > 0 &&
                                dwDiff <= DORAEMON_SCK_DIM_TOLERANCE_PX &&
                                dhDiff <= DORAEMON_SCK_DIM_TOLERANCE_PX) {
                                if (capture_encode_cgimage_to_srgb_bmp_buf(img, &bmpBuf, &bmpLen) &&
                                    bmpBuf != NULL && bmpLen > 54) {
                                    actualW = (uint32_t)iw;
                                    actualH = (uint32_t)ih;
                                    valid = YES;
                                }
                            }
                        }

                        os_unfair_lock_lock(&state->_lock);
                        if (!state.cancelled) {
                            if (valid) {
                                DoraemonSckSlot *slot = state.slots[slotIdx];
                                if (slot.bmpBuf) {
                                    free(slot.bmpBuf);
                                }
                                slot.pixelWidth = actualW;
                                slot.pixelHeight = actualH;
                                slot.bmpBuf = bmpBuf;
                                slot.bmpLen = bmpLen;
                                slot.ok = YES;
                                bmpBuf = NULL;
                            } else {
                                state.failed = YES;
                            }
                        }
                        os_unfair_lock_unlock(&state->_lock);
                        if (bmpBuf) {
                            free(bmpBuf);
                        }
                        dispatch_group_leave(grp);
                    }
                }];
            }

            if (dispatch_group_wait(grp, deadline) != 0) {
                os_unfair_lock_lock(&state->_lock);
                state.cancelled = YES;
                os_unfair_lock_unlock(&state->_lock);
                return false;
            }

            // Re-verify active display geometry did not change mid-capture (hot-plug / rotation).
            DoraemonActiveDisplayInfo postDisplays[DORAEMON_SCK_MAX_DISPLAYS];
            size_t postCount = capture_enum_active_displays(postDisplays, DORAEMON_SCK_MAX_DISPLAYS);
            if (postCount != displayCount) {
                os_unfair_lock_lock(&state->_lock);
                state.cancelled = YES;
                os_unfair_lock_unlock(&state->_lock);
                return false;
            }
            for (size_t i = 0; i < displayCount; i++) {
                if (postDisplays[i].display_id != preDisplays[i].display_id ||
                    !capture_rect_matches_approx(postDisplays[i].bounds, preDisplays[i].bounds)) {
                    os_unfair_lock_lock(&state->_lock);
                    state.cancelled = YES;
                    os_unfair_lock_unlock(&state->_lock);
                    return false;
                }
            }

            // Verify all slots succeeded, then transfer owned BMP buffers out to Rust (zero-copy).
            os_unfair_lock_lock(&state->_lock);
            BOOL batchOk = !state.cancelled && !state.failed;
            if (batchOk) {
                for (size_t i = 0; i < displayCount; i++) {
                    DoraemonSckSlot *slot = state.slots[i];
                    if (!slot.ok || !slot.bmpBuf || slot.bmpLen <= 54 ||
                        slot.pixelWidth == 0 || slot.pixelHeight == 0) {
                        batchOk = NO;
                        break;
                    }
                }
            }
            if (!batchOk) {
                state.cancelled = YES;
                os_unfair_lock_unlock(&state->_lock);
                return false;
            }

            DoraemonSckFrameOut *results =
                (DoraemonSckFrameOut *)calloc(displayCount, sizeof(DoraemonSckFrameOut));
            if (!results) {
                state.cancelled = YES;
                os_unfair_lock_unlock(&state->_lock);
                return false;
            }

            for (size_t i = 0; i < displayCount; i++) {
                DoraemonSckSlot *slot = state.slots[i];
                results[i].display_id = slot.displayId;
                results[i].x = (double)slot.bounds.origin.x;
                results[i].y = (double)slot.bounds.origin.y;
                results[i].width = (double)slot.bounds.size.width;
                results[i].height = (double)slot.bounds.size.height;
                results[i].pixel_width = slot.pixelWidth;
                results[i].pixel_height = slot.pixelHeight;
                results[i].bmp_bytes = slot.bmpBuf;
                results[i].bmp_len = slot.bmpLen;
                // Ownership transferred to results[i]; prevent DoraemonSckSlot dealloc from freeing.
                slot.bmpBuf = NULL;
                slot.bmpLen = 0;
            }
            os_unfair_lock_unlock(&state->_lock);

            *out_frames = results;
            *out_count = displayCount;
            return true;
        }
        return false;
    }
}

void doraemon_capture_sck_free(DoraemonSckFrameOut *frames, size_t count) {
    if (!frames) return;
    for (size_t i = 0; i < count; i++) {
        free(frames[i].bmp_bytes);
    }
    free(frames);
}
