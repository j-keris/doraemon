#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ImageIO/ImageIO.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import <math.h>
#include <unistd.h>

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

typedef void (*doraemon_fullscreen_policy_cb_t)(bool entered_accessory);
typedef void (*doraemon_workspace_change_cb_t)(bool is_wake_or_session);

static doraemon_fullscreen_policy_cb_t gFullscreenPolicyCallback = NULL;
static doraemon_workspace_change_cb_t gWorkspaceChangeCallback = NULL;
static id gActiveSpaceObserver = nil;
static id gActiveAppObserver = nil;
static id gDidWakeObserver = nil;
static id gScreensDidWakeObserver = nil;
static id gSessionDidBecomeActiveObserver = nil;
static NSMapTable<NSWindow *, NSNumber *> *gWinShowEpochs = nil;
static uint64_t gWinShowEpochCounter = 0;

static uint64_t win_bump_show_epoch(NSWindow *win) {
    if (!win) return 0;
    if (!gWinShowEpochs) {
        gWinShowEpochs = [NSMapTable weakToStrongObjectsMapTable];
    }
    uint64_t next = ++gWinShowEpochCounter;
    [gWinShowEpochs setObject:@(next) forKey:win];
    return next;
}

static uint64_t win_current_show_epoch(NSWindow *win) {
    if (!win || !gWinShowEpochs) return 0;
    NSNumber *num = [gWinShowEpochs objectForKey:win];
    return num ? num.unsignedLongLongValue : 0;
}

void doraemon_win_set_fullscreen_policy_callback(doraemon_fullscreen_policy_cb_t cb) {
    gFullscreenPolicyCallback = cb;
}

void doraemon_win_install_workspace_observers(doraemon_workspace_change_cb_t cb) {
    cb_run_on_main_sync(^{
        @autoreleasepool {
            gWorkspaceChangeCallback = cb;
            NSNotificationCenter *wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];
            if (!gActiveSpaceObserver) {
                gActiveSpaceObserver = [wsCenter
                    addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification
                                object:nil
                                 queue:[NSOperationQueue mainQueue]
                            usingBlock:^(NSNotification * _Nonnull note) {
                    (void)note;
                    if (gWorkspaceChangeCallback) {
                        gWorkspaceChangeCallback(false);
                    }
                }];
            }
            if (!gActiveAppObserver) {
                gActiveAppObserver = [wsCenter
                    addObserverForName:NSWorkspaceDidActivateApplicationNotification
                                object:nil
                                 queue:[NSOperationQueue mainQueue]
                            usingBlock:^(NSNotification * _Nonnull note) {
                    (void)note;
                    if (gWorkspaceChangeCallback) {
                        gWorkspaceChangeCallback(false);
                    }
                }];
            }
            if (!gDidWakeObserver) {
                gDidWakeObserver = [wsCenter
                    addObserverForName:NSWorkspaceDidWakeNotification
                                object:nil
                                 queue:[NSOperationQueue mainQueue]
                            usingBlock:^(NSNotification * _Nonnull note) {
                    (void)note;
                    if (gWorkspaceChangeCallback) {
                        gWorkspaceChangeCallback(true);
                    }
                }];
            }
            if (!gScreensDidWakeObserver) {
                gScreensDidWakeObserver = [wsCenter
                    addObserverForName:NSWorkspaceScreensDidWakeNotification
                                object:nil
                                 queue:[NSOperationQueue mainQueue]
                            usingBlock:^(NSNotification * _Nonnull note) {
                    (void)note;
                    if (gWorkspaceChangeCallback) {
                        gWorkspaceChangeCallback(true);
                    }
                }];
            }
            if (!gSessionDidBecomeActiveObserver) {
                gSessionDidBecomeActiveObserver = [wsCenter
                    addObserverForName:NSWorkspaceSessionDidBecomeActiveNotification
                                object:nil
                                 queue:[NSOperationQueue mainQueue]
                            usingBlock:^(NSNotification * _Nonnull note) {
                    (void)note;
                    if (gWorkspaceChangeCallback) {
                        gWorkspaceChangeCallback(true);
                    }
                }];
            }
        }
    });
}

bool doraemon_is_main_thread(void) {
    return [NSThread isMainThread] ? true : false;
}

static NSWindowCollectionBehavior win_effective_collection_behavior(uintptr_t collection_behavior) {
    NSWindowCollectionBehavior behavior = (NSWindowCollectionBehavior)collection_behavior;
    if (@available(macOS 13.0, *)) {
        if ((behavior & NSWindowCollectionBehaviorFullScreenAuxiliary) != 0) {
            behavior |= NSWindowCollectionBehaviorCanJoinAllApplications;
        }
    }
    return behavior;
}

typedef struct {
    pid_t frontPid;
    bool screensHaveSeparateSpaces;
    CGRect targetDisp;
    CGRect primaryDisp;
    size_t screenCount;
    CGRect screens[16];
} WinDisplaySnapshot;

static CGRect win_screen_to_cg_rect(NSScreen *sc, double primaryH) {
    NSRect f = sc.frame;
    double topY = primaryH - (double)(f.origin.y + f.size.height);
    return CGRectMake((CGFloat)f.origin.x, (CGFloat)topY, f.size.width, f.size.height);
}

static CGRect win_pick_display_from_snapshot(const WinDisplaySnapshot *snap, double px, double py) {
    if (!snap || snap->screenCount == 0) {
        return CGDisplayBounds(CGMainDisplayID());
    }
    for (size_t i = 0; i < snap->screenCount; i++) {
        CGRect r = snap->screens[i];
        if (px >= r.origin.x && px < r.origin.x + r.size.width &&
            py >= r.origin.y && py < r.origin.y + r.size.height) {
            return r;
        }
    }
    return snap->screens[0];
}

static void win_capture_display_snapshot(
    bool has_point,
    double cx,
    double cy,
    WinDisplaySnapshot *out_snap
) {
    if (!out_snap) return;
    memset(out_snap, 0, sizeof(*out_snap));
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSRunningApplication *frontApp = [[NSWorkspace sharedWorkspace] frontmostApplication];
            out_snap->frontPid = (frontApp && !frontApp.isTerminated) ? frontApp.processIdentifier : 0;
            out_snap->screensHaveSeparateSpaces = [NSScreen screensHaveSeparateSpaces] ? true : false;

            NSArray<NSScreen *> *screens = [NSScreen screens];
            if (!screens || screens.count == 0) {
                CGRect mainBounds = CGDisplayBounds(CGMainDisplayID());
                out_snap->screenCount = 1;
                out_snap->screens[0] = mainBounds;
                out_snap->primaryDisp = mainBounds;
                out_snap->targetDisp = mainBounds;
                return;
            }
            double primaryH = (double)screens[0].frame.size.height;
            size_t count = (size_t)screens.count;
            if (count > 16) count = 16;
            out_snap->screenCount = count;
            for (size_t i = 0; i < count; i++) {
                out_snap->screens[i] = win_screen_to_cg_rect(screens[i], primaryH);
            }
            out_snap->primaryDisp = out_snap->screens[0];

            double px = cx;
            double py = cy;
            if (!has_point) {
                NSPoint loc = [NSEvent mouseLocation];
                px = (double)loc.x;
                py = primaryH - (double)loc.y;
            }
            out_snap->targetDisp = win_pick_display_from_snapshot(out_snap, px, py);
        }
    });
}

typedef struct {
    bool known;
    bool isFullscreen;
    bool hasRect;
    CGRect rect;
} WinAxFullscreenInfo;

// Thread-safe: AXUIElement IPC does not require the AppKit main thread.
static WinAxFullscreenInfo win_ax_query_fullscreen_info(pid_t pid, float timeout_sec) {
    WinAxFullscreenInfo info = {0};
    if (pid <= 0 || pid == getpid()) return info;
    if (!AXIsProcessTrusted()) return info;

    AXUIElementRef appEl = AXUIElementCreateApplication(pid);
    if (!appEl) return info;
    AXUIElementSetMessagingTimeout(appEl, timeout_sec);

    CFTypeRef winRef = NULL;
    AXError err = AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &winRef);
    if (err != kAXErrorSuccess || !winRef) {
        if (winRef) {
            CFRelease(winRef);
            winRef = NULL;
        }
        err = AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute, &winRef);
    }
    CFRelease(appEl);
    if (err != kAXErrorSuccess || !winRef) {
        if (winRef) CFRelease(winRef);
        return info;
    }

    if (CFGetTypeID(winRef) == AXUIElementGetTypeID()) {
        AXUIElementRef winEl = (AXUIElementRef)winRef;
        AXUIElementSetMessagingTimeout(winEl, timeout_sec);
        CFTypeRef fsVal = NULL;
        if (AXUIElementCopyAttributeValue(winEl, CFSTR("AXFullScreen"), &fsVal) == kAXErrorSuccess && fsVal) {
            if (CFGetTypeID(fsVal) == CFBooleanGetTypeID()) {
                info.known = true;
                info.isFullscreen = CFBooleanGetValue((CFBooleanRef)fsVal) ? true : false;
            }
            CFRelease(fsVal);
        }
        CFTypeRef posRef = NULL;
        CFTypeRef sizeRef = NULL;
        CGPoint pos = CGPointZero;
        CGSize sz = CGSizeZero;
        bool gotPos = AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute, &posRef) == kAXErrorSuccess
            && posRef && CFGetTypeID(posRef) == AXValueGetTypeID()
            && AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &pos);
        bool gotSz = AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess
            && sizeRef && CFGetTypeID(sizeRef) == AXValueGetTypeID()
            && AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &sz);
        if (posRef) CFRelease(posRef);
        if (sizeRef) CFRelease(sizeRef);
        if (gotPos && gotSz && sz.width > 0.0 && sz.height > 0.0) {
            info.hasRect = true;
            info.rect = CGRectMake(pos.x, pos.y, sz.width, sz.height);
        }
    }
    CFRelease(winRef);
    return info;
}

static bool win_rect_belongs_to_display(CGRect r, CGRect dispRect) {
    if (r.size.width <= 0.0 || r.size.height <= 0.0 ||
        dispRect.size.width <= 0.0 || dispRect.size.height <= 0.0) {
        return false;
    }
    CGRect inter = CGRectIntersection(r, dispRect);
    if (CGRectIsEmpty(inter)) return false;
    double interArea = (double)(inter.size.width * inter.size.height);
    double winArea = (double)(r.size.width * r.size.height);
    double dispArea = (double)(dispRect.size.width * dispRect.size.height);
    return (interArea >= winArea * 0.5) || (interArea >= dispArea * 0.8);
}

static bool win_display_is_fullscreen_from_list(
    NSArray<NSDictionary *> *list,
    CGRect dispRect,
    bool isPrimaryDisplay,
    bool screensHaveSeparateSpaces,
    pid_t frontPid,
    WinAxFullscreenInfo axInfo,
    bool axAppliesToThisDisplay,
    bool checkFrontOnly
) {
    if (!list || dispRect.size.width <= 0.0 || dispRect.size.height <= 0.0) return false;

    // Authoritative AXFullScreen=true for a window on this display.
    if (axInfo.known && axInfo.isFullscreen && axAppliesToThisDisplay) {
        return true;
    }

    pid_t selfPid = getpid();
    int32_t menubarLevel = CGWindowLevelForKey(kCGMainMenuWindowLevelKey);
    int32_t desktopIconLevel = CGWindowLevelForKey(kCGDesktopIconWindowLevelKey);
    double dy = (double)dispRect.origin.y;
    double dw = (double)dispRect.size.width;
    double dh = (double)dispRect.size.height;

    bool hasDesktopIcons = false;
    bool hasVisibleMenubar = false;
    bool seenTopSubstantial = false;
    bool topCoversFullDisplay = false;
    pid_t topOwnerPid = 0;
    bool coversFullHeightBelowMenubar = false;

    // CGWindowListCopyWindowInfo returns on-screen windows in front-to-back Z-order.
    for (NSDictionary *d in list) {
        NSDictionary *boundsDict = d[(__bridge id)kCGWindowBounds];
        if (!boundsDict) continue;
        CGRect r = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &r)) {
            continue;
        }
        if (!win_rect_belongs_to_display(r, dispRect)) continue;
        CGRect inter = CGRectIntersection(r, dispRect);

        NSInteger layer = [d[(__bridge id)kCGWindowLayer] integerValue];
        if (layer == (NSInteger)desktopIconLevel &&
            inter.size.width >= dw * 0.8 && inter.size.height >= dh * 0.8) {
            hasDesktopIcons = true;
            continue;
        }
        if (layer == (NSInteger)menubarLevel) {
            NSString *owner = d[(__bridge id)kCGWindowOwnerName] ?: @"";
            if ([owner isEqualToString:@"Window Server"] &&
                r.origin.y >= dy - 2.0 && r.origin.y <= dy + 4.0 &&
                r.size.width >= dw * 0.5 && r.size.height >= 16.0) {
                hasVisibleMenubar = true;
            }
            continue;
        }

        double alpha = [d[(__bridge id)kCGWindowAlpha] doubleValue];
        if (alpha <= 0.01) continue;

        pid_t ownerPid = (pid_t)[d[(__bridge id)kCGWindowOwnerPID] intValue];
        if (ownerPid <= 0 || ownerPid == selfPid) continue;

        if (!seenTopSubstantial && layer >= 0 && layer < (NSInteger)menubarLevel &&
            inter.size.width >= 100.0 && inter.size.height >= 100.0) {
            seenTopSubstantial = true;
            topOwnerPid = ownerPid;
            if (inter.size.width >= dw - 2.0 && inter.size.height >= dh - 2.0) {
                topCoversFullDisplay = true;
            }
        }

        if (checkFrontOnly && frontPid > 0 && frontPid != selfPid && ownerPid != frontPid) continue;

        if (layer == 0 &&
            r.origin.y <= dy + 46.0 &&
            (r.origin.y + r.size.height) >= dy + dh - 2.0 &&
            inter.size.width >= dw * 0.30) {
            coversFullHeightBelowMenubar = true;
        }
    }

    // Desktop icon layer present confirms this display is a normal Desktop Space (not a native
    // fullscreen Space). Popups at level 101/25/1000 already render above normal & borderless
    // windows on a Desktop Space without switching Dock activation policy.
    if (hasDesktopIcons) {
        return false;
    }

    // Authoritative AXFullScreen == false on this display vetoes heuristics, except when the
    // focused window itself is the topmost window, covers the entire display, and no menu bar is
    // visible (e.g. a dedicated borderless fullscreen Space / game with desktop icons hidden).
    if (axInfo.known && !axInfo.isFullscreen && axAppliesToThisDisplay) {
        bool axRectCoversFull = false;
        if (axInfo.hasRect) {
            CGRect axInter = CGRectIntersection(axInfo.rect, dispRect);
            axRectCoversFull =
                !CGRectIsEmpty(axInter) &&
                axInter.size.width >= dw - 2.0 &&
                axInter.size.height >= dh - 2.0;
        }
        bool isFrontTopFull = topCoversFullDisplay &&
            (frontPid <= 0 || frontPid == selfPid || topOwnerPid == frontPid);
        if (isFrontTopFull && !hasVisibleMenubar && (!axInfo.hasRect || axRectCoversFull)) {
            return true;
        }
        return false;
    }

    bool topFullMatchesFilter = topCoversFullDisplay &&
        (!checkFrontOnly || frontPid <= 0 || frontPid == selfPid || topOwnerPid == frontPid);

    // Without separate Spaces per display, secondary displays never carry a desktop icon layer;
    // require a topmost full-display window without a visible menu bar rather than height heuristics.
    if (!screensHaveSeparateSpaces && !isPrimaryDisplay) {
        return topFullMatchesFilter && !hasVisibleMenubar;
    }

    // Fallback when AX is unavailable and desktop icons are absent (native fullscreen / Split View).
    return topFullMatchesFilter || coversFullHeightBelowMenubar;
}

static bool win_find_frontmost_window_display(
    NSArray<NSDictionary *> *list,
    const WinDisplaySnapshot *snap,
    CGRect *out_disp
) {
    if (!list || !snap || !out_disp) return false;
    pid_t selfPid = getpid();
    if (snap->frontPid <= 0 || snap->frontPid == selfPid) return false;
    int32_t menubarLevel = CGWindowLevelForKey(kCGMainMenuWindowLevelKey);
    for (NSDictionary *d in list) {
        pid_t ownerPid = (pid_t)[d[(__bridge id)kCGWindowOwnerPID] intValue];
        if (ownerPid != snap->frontPid) continue;
        NSInteger layer = [d[(__bridge id)kCGWindowLayer] integerValue];
        if (layer < 0 || layer >= (NSInteger)menubarLevel) continue;
        double alpha = [d[(__bridge id)kCGWindowAlpha] doubleValue];
        if (alpha <= 0.01) continue;
        CGRect r = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation(
                (__bridge CFDictionaryRef)d[(__bridge id)kCGWindowBounds], &r)) {
            continue;
        }
        if (r.size.width < 60.0 || r.size.height < 60.0) continue;
        double wcx = (double)(r.origin.x + r.size.width * 0.5);
        double wcy = (double)(r.origin.y + r.size.height * 0.5);
        *out_disp = win_pick_display_from_snapshot(snap, wcx, wcy);
        return true;
    }
    return false;
}

// Can be called from either a worker thread or the main thread.
// When called off-main, AX IPC and CGWindowList run completely off the AppKit main thread.
static bool win_is_fullscreen_space(
    bool has_point,
    double cx,
    double cy,
    bool check_all_displays,
    bool frontmost_only
) {
    WinDisplaySnapshot snap;
    win_capture_display_snapshot(has_point, cx, cy, &snap);

    CFArrayRef rawList = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
    NSArray<NSDictionary *> *list = rawList ? (__bridge_transfer NSArray<NSDictionary *> *)rawList : nil;
    if (!list) return false;

    bool onMain = [NSThread isMainThread] ? true : false;
    // Off main thread: query AX up front (zero main-thread stall).
    // On main thread: use a tight 15ms timeout so a stalled app cannot freeze UI events.
    WinAxFullscreenInfo axInfo = win_ax_query_fullscreen_info(
        snap.frontPid,
        onMain ? 0.015f : 0.03f
    );

    CGRect frontDisp = snap.targetDisp;
    bool hasFrontDisp = false;
    if (axInfo.hasRect) {
        double acx = (double)(axInfo.rect.origin.x + axInfo.rect.size.width * 0.5);
        double acy = (double)(axInfo.rect.origin.y + axInfo.rect.size.height * 0.5);
        frontDisp = win_pick_display_from_snapshot(&snap, acx, acy);
        hasFrontDisp = true;
    } else {
        hasFrontDisp = win_find_frontmost_window_display(list, &snap, &frontDisp);
    }

    if (check_all_displays) {
        for (size_t i = 0; i < snap.screenCount; i++) {
            CGRect dispRect = snap.screens[i];
            bool isPrimary = (i == 0);
            bool axApplies = axInfo.known &&
                (hasFrontDisp ? CGRectEqualToRect(dispRect, frontDisp) : axInfo.isFullscreen);
            if (win_display_is_fullscreen_from_list(
                    list,
                    dispRect,
                    isPrimary,
                    snap.screensHaveSeparateSpaces,
                    snap.frontPid,
                    axInfo,
                    axApplies,
                    false)) {
                return true;
            }
        }
        return false;
    }

    if (frontmost_only) {
        CGRect checkDisp = hasFrontDisp ? frontDisp : snap.targetDisp;
        bool isPrimary = CGRectEqualToRect(checkDisp, snap.primaryDisp);
        bool axApplies = axInfo.known;
        return win_display_is_fullscreen_from_list(
            list,
            checkDisp,
            isPrimary,
            snap.screensHaveSeparateSpaces,
            snap.frontPid,
            axInfo,
            axApplies,
            true
        );
    }

    // For a single-display popup, only check the display where the popup will actually open.
    CGRect targetDisp = snap.targetDisp;
    bool isPrimary = CGRectEqualToRect(targetDisp, snap.primaryDisp);
    bool axApplies = axInfo.known &&
        (hasFrontDisp ? CGRectEqualToRect(targetDisp, frontDisp)
                      : (snap.screenCount <= 1 || axInfo.isFullscreen));
    return win_display_is_fullscreen_from_list(
        list,
        targetDisp,
        isPrimary,
        snap.screensHaveSeparateSpaces,
        snap.frontPid,
        axInfo,
        axApplies,
        false
    );
}

static bool win_promote_accessory_on_main(bool *out_policy_changed) {
    if (out_policy_changed) *out_policy_changed = false;
    if ([NSApp activationPolicy] != NSApplicationActivationPolicyAccessory) {
        BOOL ok = [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        if (out_policy_changed) *out_policy_changed = (ok ? true : false);
        if (ok && gFullscreenPolicyCallback) {
            gFullscreenPolicyCallback(true);
        }
        return ok ? true : false;
    }
    if (gFullscreenPolicyCallback) {
        gFullscreenPolicyCallback(true);
    }
    return true;
}

bool doraemon_win_is_frontmost_fullscreen(void) {
    @autoreleasepool {
        return win_is_fullscreen_space(false, 0.0, 0.0, false, true);
    }
}

bool doraemon_win_detect_fullscreen_space(
    bool has_point,
    double x,
    double y,
    bool check_all_displays
) {
    @autoreleasepool {
        return win_is_fullscreen_space(has_point, x, y, check_all_displays, false);
    }
}

bool doraemon_win_ensure_accessory_for_fullscreen(
    bool has_point,
    double x,
    double y,
    bool check_all_displays,
    bool *out_policy_changed
) {
    @autoreleasepool {
        bool isFs = win_is_fullscreen_space(has_point, x, y, check_all_displays, false);
        __block bool changed = false;
        if (isFs) {
            cb_run_on_main_sync(^{
                @autoreleasepool {
                    win_promote_accessory_on_main(&changed);
                }
            });
        }
        if (out_policy_changed) *out_policy_changed = changed;
        return isFs;
    }
}

void doraemon_win_force_accessory_override(bool *out_policy_changed) {
    __block bool changed = false;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            win_promote_accessory_on_main(&changed);
        }
    });
    if (out_policy_changed) *out_policy_changed = changed;
}

bool doraemon_win_is_on_active_space(void *ns_win_ptr) {
    if (!ns_win_ptr) return true;
    __block bool onActive = true;
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
            onActive = win.isOnActiveSpace ? true : false;
        }
    });
    return onActive;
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
    [win setHidesOnDeactivate:NO];
    [win setOpaque:NO];
    [win setBackgroundColor:[NSColor clearColor]];
    if (level > 0) {
        [win setLevel:(NSWindowLevel)level];
    }
    if (collection_behavior != 0) {
        [win setCollectionBehavior:win_effective_collection_behavior(collection_behavior)];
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

void doraemon_win_hide_transparent(void *ns_win_ptr) {
    if (!ns_win_ptr) return;
    // Execute synchronously on the main thread (matching Tauri's win.hide() semantics)
    // so callers can safely reactivate target apps, snapshot screens, or toggle immediately after.
    cb_run_on_main_sync(^{
        @autoreleasepool {
            NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
            win_bump_show_epoch(win);
            [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
            [win orderOut:nil];
        }
    });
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
        bool wantsFullscreenAux =
            ((collection_behavior & (uintptr_t)NSWindowCollectionBehaviorFullScreenAuxiliary) != 0);

        win_apply_transparent_attrs(win, level, collection_behavior, x, y, w, h);

        uint64_t epoch = win_bump_show_epoch(win);

        // Order front on the active Space before app activation so macOS does not swoosh Spaces.
        [win orderFrontRegardless];

        // Reactive fallback (zero IPC on main thread): if macOS kept a fullscreen-auxiliary window
        // off the active Space (either because NSApp is still Regular or because a reused NSWindow
        // retained stale Regular-policy Space tags), ensure Accessory policy and force WindowServer
        // to re-register Space tags immediately without touching bounds.
        bool reorderedForActiveSpace = false;
        if (wantsFullscreenAux && !win.isOnActiveSpace) {
            if ([NSApp activationPolicy] != NSApplicationActivationPolicyAccessory) {
                bool promoted = false;
                win_promote_accessory_on_main(&promoted);
            }
            [win orderOut:nil];
            if (collection_behavior != 0) {
                [win setCollectionBehavior:NSWindowCollectionBehaviorDefault];
            }
            win_apply_transparent_attrs(win, level, collection_behavior, 0.0, 0.0, 0.0, 0.0);
            [win orderFrontRegardless];
            reorderedForActiveSpace = true;
        }

        if (!activate) {
            if (wantsFullscreenAux && (reorderedForActiveSpace || !win.isOnActiveSpace)) {
                __weak NSWindow *weakWin = win;
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSWindow *strongWin = weakWin;
                    if (!strongWin || !strongWin.isVisible || win_current_show_epoch(strongWin) != epoch) {
                        return;
                    }
                    if (!strongWin.isOnActiveSpace) {
                        [strongWin orderOut:nil];
                        if (collection_behavior != 0) {
                            [strongWin setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                        }
                        win_apply_transparent_attrs(strongWin, level, collection_behavior, 0.0, 0.0, 0.0, 0.0);
                        [strongWin orderFrontRegardless];
                    }
                });
            }
            return;
        }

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

        // Reinforce on the next runloop turn and 35ms later (epoch-guarded) for macOS 14+
        // cooperative activation and post-policy-switch WindowServer synchronization.
        // Pass (0,0,0,0) bounds so any user resize/expand within 35ms is never clobbered.
        __weak NSWindow *weakWin = win;
        void (^reinforce)(void) = ^{
            NSWindow *strongWin = weakWin;
            if (!strongWin || !strongWin.isVisible || win_current_show_epoch(strongWin) != epoch) {
                return;
            }
            if (wantsFullscreenAux && !strongWin.isOnActiveSpace) {
                [strongWin orderOut:nil];
                [strongWin setCollectionBehavior:NSWindowCollectionBehaviorDefault];
                win_apply_transparent_attrs(strongWin, level, collection_behavior, 0.0, 0.0, 0.0, 0.0);
                [strongWin orderFrontRegardless];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
                if (@available(macOS 14.0, *)) {
                    [NSApp activate];
                }
            }
            if (!strongWin.isKeyWindow) {
                [strongWin makeKeyAndOrderFront:nil];
            }
            NSView *wv = cb_find_wkwebview(strongWin.contentView);
            if (wv) {
                NSResponder *fr = strongWin.firstResponder;
                BOOL inWv = (fr == wv) ||
                    ([fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:wv]);
                if (!inWv) {
                    [strongWin makeFirstResponder:wv];
                }
            }
        };
        dispatch_async(dispatch_get_main_queue(), reinforce);
        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(35 * NSEC_PER_MSEC)),
            dispatch_get_main_queue(),
            reinforce
        );
    }
}

void doraemon_cb_free(void *ptr) {
    if (ptr) free(ptr);
}
