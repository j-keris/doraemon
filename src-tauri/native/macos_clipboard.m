#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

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
        if (!data) return NULL;
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return dup_nsstring_utf8(json);
    }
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
        NSURL *appUrl = [[NSWorkspace sharedWorkspace] URLForApplicationWithBundleIdentifier:bid];
        if (!appUrl || !appUrl.path) return NULL;

        NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:appUrl.path];
        if (!icon) return NULL;

        const NSInteger px = 64;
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
        if (!bitmap) return NULL;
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

        NSData *pngData = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!pngData || pngData.length == 0) return NULL;

        uint8_t *buf = (uint8_t *)malloc(pngData.length);
        if (!buf) return NULL;
        memcpy(buf, pngData.bytes, pngData.length);
        *out_len = pngData.length;
        return buf;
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
    @autoreleasepool {
        NSArray<NSScreen *> *screens = [NSScreen screens];
        if (!screens || screens.count == 0) return false;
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
        *out_x = (double)vf.origin.x;
        *out_y = (double)(primaryH - (vf.origin.y + vf.size.height));
        *out_w = (double)vf.size.width;
        *out_h = (double)vf.size.height;
        return vf.size.width > 0 && vf.size.height > 0;
    }
}

void doraemon_cb_free(void *ptr) {
    if (ptr) free(ptr);
}
