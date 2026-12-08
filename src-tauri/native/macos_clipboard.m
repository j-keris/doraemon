#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ImageIO/ImageIO.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import <math.h>

static char *dup_nsstring_utf8(NSString *str) {
    if (!str) return NULL;
    const char *utf8 = [str UTF8String];
    if (!utf8) return NULL;
    size_t len = strlen(utf8);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return NULL;
    memcpy(copy, utf8, len + 1);
    return copy;
}

static void cb_run_on_main_sync(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

int32_t doraemon_cb_frontmost_pid(void) {
    @autoreleasepool {
        NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
        if (!app || app.isTerminated) return 0;
        return (int32_t)app.processIdentifier;
    }
}

bool doraemon_cb_activate_pid(int32_t pid) {
    if (pid <= 0) return false;
    @autoreleasepool {
        NSRunningApplication *app =
            [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
        if (!app || app.isTerminated) return false;
        if (app.isActive) return true;
        if (@available(macOS 14.0, *)) {
            // macOS 14 cooperative activation expects the currently active app to yield first.
            if ([NSThread isMainThread]) {
                if (NSApp.isActive) {
                    [NSApp yieldActivationToApplication:app];
                }
            } else {
                dispatch_sync(dispatch_get_main_queue(), ^{
                    if (NSApp.isActive) {
                        [NSApp yieldActivationToApplication:app];
                    }
                });
            }
            return [app activateWithOptions:0] ? true : false;
        } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            return [app activateWithOptions:NSApplicationActivateIgnoringOtherApps] ? true : false;
#pragma clang diagnostic pop
        }
    }
}

bool doraemon_cb_can_post_events(bool prompt) {
    if (@available(macOS 10.15, *)) {
        return (prompt ? CGRequestPostEventAccess() : CGPreflightPostEventAccess()) ? true : false;
    }
    @autoreleasepool {
        NSDictionary *opts = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt : @(prompt)};
        return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? true : false;
    }
}

bool doraemon_cb_post_cmd_v(int32_t pid) {
    // Prefer private event source so transient modifier keys from the trigger hotkey do not leak.
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!src) {
        src = CGEventSourceCreate(kCGEventSourceStateCombinedSessionState);
    }
    if (!src) return false;

    // Virtual key 9 = ANSI 'V'
    const CGKeyCode kAnsiV = (CGKeyCode)9;
    CGEventRef keyDown = CGEventCreateKeyboardEvent(src, kAnsiV, true);
    CGEventRef keyUp = CGEventCreateKeyboardEvent(src, kAnsiV, false);
    if (!keyDown || !keyUp) {
        if (keyDown) CFRelease(keyDown);
        if (keyUp) CFRelease(keyUp);
        CFRelease(src);
        return false;
    }

    CGEventSetFlags(keyDown, kCGEventFlagMaskCommand);
    CGEventSetFlags(keyUp, kCGEventFlagMaskCommand);

    if (pid > 0) {
        CGEventPostToPid((pid_t)pid, keyDown);
        CGEventPostToPid((pid_t)pid, keyUp);
    } else {
        CGEventPost(kCGHIDEventTap, keyDown);
        CGEventPost(kCGHIDEventTap, keyUp);
    }

    CFRelease(keyDown);
    CFRelease(keyUp);
    CFRelease(src);
    return true;
}

char *doraemon_cb_pasteboard_meta_json(void) {
    __block char *result = NULL;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
            NSString *name = (app && app.localizedName) ? app.localizedName : @"";
            NSString *bundleId = (app && app.bundleIdentifier) ? app.bundleIdentifier : @"";
            int32_t pid = app ? (int32_t)app.processIdentifier : 0;

            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            NSArray<NSPasteboardType> *pbTypes = pb.types ?: @[];
            NSMutableArray<NSString *> *types = [NSMutableArray arrayWithCapacity:pbTypes.count];
            for (NSPasteboardType t in pbTypes) {
                if ([t isKindOfClass:[NSString class]]) {
                    [types addObject:t];
                }
            }

            NSDictionary *payload = @{
                @"name" : name,
                @"bundleId" : bundleId,
                @"pid" : @(pid),
                @"types" : types,
            };
            NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
            if (!data) return;
            NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            result = dup_nsstring_utf8(json);
        }
    });
    return result;
}

@interface DoraemonPngPasteboardProvider : NSObject <NSPasteboardItemDataProvider>
@property (nonatomic, strong) NSData *pngData;
@end

static DoraemonPngPasteboardProvider *g_pngProvider = nil;

@implementation DoraemonPngPasteboardProvider

- (void)pasteboard:(NSPasteboard *)pasteboard
              item:(NSPasteboardItem *)item
provideDataForType:(NSPasteboardType)type {
    (void)pasteboard;
    @autoreleasepool {
        if ([type isEqualToString:NSPasteboardTypeTIFF] && self.pngData.length > 0) {
            NSImage *img = [[NSImage alloc] initWithData:self.pngData];
            NSData *tiff = [img TIFFRepresentation];
            if (tiff && tiff.length > 0) {
                [item setData:tiff forType:NSPasteboardTypeTIFF];
            }
        }
    }
}

- (void)pasteboardFinishedWithDataProvider:(NSPasteboard *)pasteboard {
    (void)pasteboard;
    self.pngData = nil;
    if (g_pngProvider == self) {
        g_pngProvider = nil;
    }
}

@end

bool doraemon_cb_write_png_image(
    const uint8_t *bytes,
    size_t len,
    intptr_t *out_change_count
) {
    if (out_change_count) *out_change_count = -1;
    if (!bytes || len == 0) return false;
    NSData *pngData = [NSData dataWithBytes:bytes length:len];
    if (!pngData || pngData.length == 0) return false;

    __block bool ok = false;
    __block NSInteger changeCount = -1;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            if (!pb) return;
            DoraemonPngPasteboardProvider *provider = [[DoraemonPngPasteboardProvider alloc] init];
            provider.pngData = pngData;
            NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
            if (!item) return;
            if (![item setData:pngData forType:NSPasteboardTypePNG]) {
                return;
            }
            [item setDataProvider:provider forTypes:@[NSPasteboardTypeTIFF]];
            [pb clearContents];
            if ([pb writeObjects:@[item]]) {
                g_pngProvider = provider;
                changeCount = pb.changeCount;
                ok = true;
            }
        }
    });
    if (out_change_count) *out_change_count = (intptr_t)changeCount;
    return ok;
}

uint8_t *doraemon_cb_read_png_image(size_t *out_len) {
    if (out_len) *out_len = 0;
    if (!out_len) return NULL;
    __block uint8_t *buf = NULL;
    __block size_t len = 0;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            if (!pb) return;
            NSData *pngData = [pb dataForType:NSPasteboardTypePNG];
            if (!pngData || pngData.length == 0) return;
            uint8_t *copy = (uint8_t *)malloc(pngData.length);
            if (!copy) return;
            memcpy(copy, pngData.bytes, pngData.length);
            buf = copy;
            len = pngData.length;
        }
    });
    *out_len = len;
    return buf;
}

bool doraemon_cb_write_concealed_text(const char *utf8) {
    if (!utf8) return false;
    @autoreleasepool {
        NSString *str = [NSString stringWithUTF8String:utf8];
        if (!str) return false;
        NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
        if (!item) return false;
        if (![item setString:str forType:NSPasteboardTypeString]) {
            return false;
        }
        NSData *empty = [NSData data];
        if (![item setData:empty forType:@"org.nspasteboard.ConcealedType"] ||
            ![item setData:empty forType:@"org.nspasteboard.TransientType"] ||
            ![item setData:empty forType:@"org.nspasteboard.AutoGeneratedType"]) {
            return false;
        }
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        if (!pb) return false;
        (void)[pb prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
        return [pb writeObjects:@[item]] ? true : false;
    }
}

uint8_t *doraemon_cb_app_icon_png(const char *bundle_id, size_t *out_len) {
    if (out_len) *out_len = 0;
    if (!bundle_id || bundle_id[0] == '\0' || !out_len) return NULL;

    @autoreleasepool {
        NSString *bid = [NSString stringWithUTF8String:bundle_id];
        if (bid.length == 0) return NULL;

        static const size_t kIconPx = 64;
        __block CGImageRef iconCg = NULL;

        // Only query NSWorkspace / NSImage on the main thread; move scaling & PNG compression off-main.
        cb_run_on_main_sync(^{
            @autoreleasepool {
                NSURL *appUrl = [[NSWorkspace sharedWorkspace] URLForApplicationWithBundleIdentifier:bid];
                if (!appUrl || !appUrl.path) return;

                NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:appUrl.path];
                if (!icon) return;

                NSRect proposedRect = NSMakeRect(0, 0, (CGFloat)kIconPx, (CGFloat)kIconPx);
                CGImageRef cg = [icon CGImageForProposedRect:&proposedRect context:nil hints:nil];
                if (cg) {
                    iconCg = CGImageRetain(cg);
                    return;
                }

                // Fallback for unusual NSImage reps that cannot vend a CGImage directly.
                NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
                    initWithBitmapDataPlanes:NULL
                                  pixelsWide:(NSInteger)kIconPx
                                  pixelsHigh:(NSInteger)kIconPx
                               bitsPerSample:8
                             samplesPerPixel:4
                                    hasAlpha:YES
                                    isPlanar:NO
                              colorSpaceName:NSDeviceRGBColorSpace
                                 bytesPerRow:0
                                bitsPerPixel:0];
                if (!bitmap) return;
                bitmap.size = NSMakeSize((CGFloat)kIconPx, (CGFloat)kIconPx);

                [NSGraphicsContext saveGraphicsState];
                NSGraphicsContext *ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
                if (ctx) {
                    [NSGraphicsContext setCurrentContext:ctx];
                    ctx.imageInterpolation = NSImageInterpolationHigh;
                    [icon drawInRect:NSMakeRect(0, 0, (CGFloat)kIconPx, (CGFloat)kIconPx)
                            fromRect:NSZeroRect
                           operation:NSCompositingOperationCopy
                            fraction:1.0];
                }
                [NSGraphicsContext restoreGraphicsState];

                CGImageRef fallbackCg = bitmap.CGImage;
                if (fallbackCg) {
                    iconCg = CGImageRetain(fallbackCg);
                }
            }
        });

        if (!iconCg) return NULL;

        CGImageRef encodeCg = NULL;
        if (CGImageGetWidth(iconCg) == kIconPx && CGImageGetHeight(iconCg) == kIconPx) {
            encodeCg = CGImageRetain(iconCg);
        } else {
            CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
            CGContextRef ctx = CGBitmapContextCreate(
                NULL,
                kIconPx,
                kIconPx,
                8,
                kIconPx * 4,
                cs,
                (CGBitmapInfo)(kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big)
            );
            CGColorSpaceRelease(cs);
            if (ctx) {
                CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
                CGContextClearRect(ctx, CGRectMake(0, 0, (CGFloat)kIconPx, (CGFloat)kIconPx));
                CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)kIconPx, (CGFloat)kIconPx), iconCg);
                encodeCg = CGBitmapContextCreateImage(ctx);
                CGContextRelease(ctx);
            }
        }
        CGImageRelease(iconCg);
        iconCg = NULL;
        if (!encodeCg) return NULL;

        NSMutableData *pngData = [NSMutableData data];
        CGImageDestinationRef dest = CGImageDestinationCreateWithData(
            (__bridge CFMutableDataRef)pngData,
            CFSTR("public.png"),
            1,
            NULL
        );
        bool finalized = false;
        if (dest) {
            CGImageDestinationAddImage(dest, encodeCg, NULL);
            finalized = CGImageDestinationFinalize(dest);
            CFRelease(dest);
        }
        CGImageRelease(encodeCg);

        if (!finalized || pngData.length == 0) return NULL;

        uint8_t *copy = (uint8_t *)malloc(pngData.length);
        if (!copy) return NULL;
        memcpy(copy, pngData.bytes, pngData.length);
        *out_len = pngData.length;
        return copy;
    }
}

bool doraemon_cb_display_work_area(
    double cx,
    double cy,
    double *out_x,
    double *out_y,
    double *out_w,
    double *out_h
) {
    if (!out_x || !out_y || !out_w || !out_h) return false;
    __block bool hasPicked = false;
    __block bool ok = false;
    __block double rx = 0.0, ry = 0.0, rw = 0.0, rh = 0.0;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSArray<NSScreen *> *screens = [NSScreen screens];
            if (!screens || screens.count == 0) return;
            CGFloat primaryH = screens[0].frame.size.height;
            NSScreen *picked = screens[0];
            for (NSScreen *sc in screens) {
                NSRect f = sc.frame;
                double topY = (double)(primaryH - (f.origin.y + f.size.height));
                if (cx >= f.origin.x && cx < f.origin.x + f.size.width &&
                    cy >= topY && cy < topY + f.size.height) {
                    picked = sc;
                    break;
                }
            }
            NSRect vf = picked.visibleFrame;
            rx = (double)vf.origin.x;
            ry = (double)(primaryH - (vf.origin.y + vf.size.height));
            rw = (double)vf.size.width;
            rh = (double)vf.size.height;
            hasPicked = true;
            ok = (vf.size.width > 0 && vf.size.height > 0);
        }
    });
    if (hasPicked) {
        *out_x = rx;
        *out_y = ry;
        *out_w = rw;
        *out_h = rh;
    }
    return ok;
}

static NSView *cb_find_wkwebview(NSView *root) {
    if (!root) return nil;
    Class wkClass = NSClassFromString(@"WKWebView");
    if (wkClass && [root isKindOfClass:wkClass]) {
        return root;
    }
    for (NSView *sub in root.subviews) {
        NSView *found = cb_find_wkwebview(sub);
        if (found) return found;
    }
    return nil;
}

static NSRect cb_cg_rect_to_cocoa(double x, double y, double w, double h) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    double primaryH = (screens && screens.count > 0)
        ? (double)screens[0].frame.size.height
        : (double)CGDisplayBounds(CGMainDisplayID()).size.height;
    double cocoaY = primaryH - (y + h);
    return NSMakeRect((CGFloat)x, (CGFloat)cocoaY, (CGFloat)w, (CGFloat)h);
}

static bool cb_rect_differs(NSRect a, NSRect b) {
    return fabs(a.origin.x - b.origin.x) > 0.5 ||
           fabs(a.origin.y - b.origin.y) > 0.5 ||
           fabs(a.size.width - b.size.width) > 0.5 ||
           fabs(a.size.height - b.size.height) > 0.5;
}

static void win_apply_transparent_attrs(
    NSWindow *win,
    intptr_t level,
    uintptr_t collection_behavior,
    double x,
    double y,
    double w,
    double h
) {
    if (!win) return;
    [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
    [win setOpaque:NO];
    [win setBackgroundColor:[NSColor clearColor]];
    if (level > 0) {
        [win setLevel:(NSWindowLevel)level];
    }
    if (collection_behavior != 0) {
        [win setCollectionBehavior:(NSWindowCollectionBehavior)collection_behavior];
    }
    [win setHasShadow:NO];
    [win setAcceptsMouseMovedEvents:YES];
    [win setAllowsToolTipsWhenApplicationIsInactive:YES];

    if (isfinite(x) && isfinite(y) && isfinite(w) && isfinite(h) && w > 0.0 && h > 0.0) {
        NSRect targetFrame = cb_cg_rect_to_cocoa(x, y, w, h);
        if (cb_rect_differs(win.frame, targetFrame)) {
            [win setFrame:targetFrame display:NO animate:NO];
        }
    }
}

void doraemon_win_configure_transparent(
    void *ns_win_ptr,
    intptr_t level,
    uintptr_t collection_behavior,
    double x,
    double y,
    double w,
    double h
) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        win_apply_transparent_attrs(win, level, collection_behavior, x, y, w, h);
    }
}

void doraemon_win_show_transparent(
    void *ns_win_ptr,
    intptr_t level,
    uintptr_t collection_behavior,
    double x,
    double y,
    double w,
    double h,
    bool activate
) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        win_apply_transparent_attrs(win, level, collection_behavior, x, y, w, h);
        if (!activate) {
            [win orderFrontRegardless];
            return;
        }
        [win makeKeyAndOrderFront:nil];
        [win orderFrontRegardless];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
        if (@available(macOS 14.0, *)) {
            [NSApp activate];
        }
        [win makeKeyAndOrderFront:nil];
        NSView *webView = cb_find_wkwebview(win.contentView);
        if (webView) {
            [win makeFirstResponder:webView];
        }
    }
}

void doraemon_cb_free(void *ptr) {
    if (ptr) free(ptr);
}
