#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <stdbool.h>
#import <stdint.h>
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
