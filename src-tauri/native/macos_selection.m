#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#import <math.h>
#import <stdbool.h>
#import <stdint.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef void (*DoraemonSelTriggerFn)(double x, double y, int32_t pid, int32_t click_count);
typedef void (*DoraemonSelDismissFn)(void);

static char *sel_dup_nsstring_utf8(NSString *str) {
    if (!str) return NULL;
    const char *utf8 = [str UTF8String];
    if (!utf8) return NULL;
    size_t len = strlen(utf8);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return NULL;
    memcpy(copy, utf8, len + 1);
    return copy;
}

static void sel_run_on_main_sync(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

void doraemon_sel_free_str(char *ptr) {
    if (ptr) free(ptr);
}

// ---------------------------------------------------------------------------
// macOS Keychain secret storage (Security.framework)
// ---------------------------------------------------------------------------

bool doraemon_keychain_set(const char *service, const char *account, const char *secret) {
    if (!service || !account || !secret) return false;
    @autoreleasepool {
        NSString *svc = [NSString stringWithUTF8String:service];
        NSString *acct = [NSString stringWithUTF8String:account];
        NSData *data = [[NSString stringWithUTF8String:secret] dataUsingEncoding:NSUTF8StringEncoding];
        if (!svc || !acct || !data) return false;

        NSDictionary *query = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : svc,
            (__bridge id)kSecAttrAccount : acct,
        };

        if (data.length == 0) {
            OSStatus delStatus = SecItemDelete((__bridge CFDictionaryRef)query);
            return delStatus == errSecSuccess || delStatus == errSecItemNotFound;
        }

        NSDictionary *update = @{
            (__bridge id)kSecValueData : data,
        };
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
        if (status == errSecItemNotFound) {
            NSMutableDictionary *addQuery = [query mutableCopy];
            addQuery[(__bridge id)kSecValueData] = data;
            addQuery[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlock;
            status = SecItemAdd((__bridge CFDictionaryRef)addQuery, NULL);
        }
        return status == errSecSuccess;
    }
}

int32_t doraemon_keychain_add_new(const char *service, const char *account, const char *secret) {
    if (!service || !account || !secret) return (int32_t)errSecParam;
    @autoreleasepool {
        NSString *svc = [NSString stringWithUTF8String:service];
        NSString *acct = [NSString stringWithUTF8String:account];
        NSString *sec = [NSString stringWithUTF8String:secret];
        NSData *data = sec ? [sec dataUsingEncoding:NSUTF8StringEncoding] : nil;
        if (!svc || !acct || !data || data.length == 0) return (int32_t)errSecParam;

        NSDictionary *addQuery = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : svc,
            (__bridge id)kSecAttrAccount : acct,
            (__bridge id)kSecValueData : data,
            (__bridge id)kSecAttrAccessible : (__bridge id)kSecAttrAccessibleAfterFirstUnlock,
        };
        return (int32_t)SecItemAdd((__bridge CFDictionaryRef)addQuery, NULL);
    }
}

char *doraemon_keychain_get_status(const char *service, const char *account, int32_t *out_status) {
    if (out_status) *out_status = (int32_t)errSecParam;
    if (!service || !account) return NULL;
    @autoreleasepool {
        NSString *svc = [NSString stringWithUTF8String:service];
        NSString *acct = [NSString stringWithUTF8String:account];
        if (!svc || !acct) return NULL;

        NSDictionary *query = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : svc,
            (__bridge id)kSecAttrAccount : acct,
            (__bridge id)kSecReturnData : @YES,
            (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitOne,
        };
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status != errSecSuccess) {
            if (result) CFRelease(result);
            if (out_status) *out_status = (int32_t)status;
            return NULL;
        }
        if (!result) {
            if (out_status) *out_status = (int32_t)errSecDecode;
            return NULL;
        }
        NSData *data = (__bridge_transfer NSData *)result;
        if (![data isKindOfClass:[NSData class]]) {
            if (out_status) *out_status = (int32_t)errSecDecode;
            return NULL;
        }
        NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (!str) {
            if (out_status) *out_status = (int32_t)errSecDecode;
            return NULL;
        }
        char *copy = sel_dup_nsstring_utf8(str);
        if (!copy) {
            if (out_status) *out_status = (int32_t)errSecAllocate;
            return NULL;
        }
        if (out_status) *out_status = (int32_t)errSecSuccess;
        return copy;
    }
}

char *doraemon_keychain_get(const char *service, const char *account) {
    return doraemon_keychain_get_status(service, account, NULL);
}

bool doraemon_keychain_delete(const char *service, const char *account) {
    if (!service || !account) return false;
    @autoreleasepool {
        NSString *svc = [NSString stringWithUTF8String:service];
        NSString *acct = [NSString stringWithUTF8String:account];
        if (!svc || !acct) return false;

        NSDictionary *query = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : svc,
            (__bridge id)kSecAttrAccount : acct,
        };
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
        return status == errSecSuccess || status == errSecItemNotFound;
    }
}

// ---------------------------------------------------------------------------
// App metadata & non-activating floating window reveal
// ---------------------------------------------------------------------------

char *doraemon_sel_app_info_json(int32_t pid) {
    @autoreleasepool {
        NSRunningApplication *app = pid > 0
            ? [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid]
            : [[NSWorkspace sharedWorkspace] frontmostApplication];
        NSString *name = (app && app.localizedName) ? app.localizedName : @"";
        NSString *bundleId = (app && app.bundleIdentifier) ? app.bundleIdentifier : @"";
        int32_t resolvedPid = app ? (int32_t)app.processIdentifier : 0;
        NSDictionary *dict = @{
            @"name" : name,
            @"bundleId" : bundleId,
            @"pid" : @(resolvedPid),
        };
        NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:nil];
        if (!data) return NULL;
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return sel_dup_nsstring_utf8(json);
    }
}

static void sel_scan_apps_dir(
    NSString *dirPath,
    int depth,
    NSMutableDictionary<NSString *, NSMutableDictionary *> *byKey
) {
    if (depth > 2 || !dirPath || dirPath.length == 0) return;
    NSFileManager *fm = [NSFileManager defaultManager];
    BOOL isDir = NO;
    if (![fm fileExistsAtPath:dirPath isDirectory:&isDir] || !isDir) return;
    NSArray<NSString *> *entries = [fm contentsOfDirectoryAtPath:dirPath error:nil];
    for (NSString *entry in entries) {
        if ([entry hasPrefix:@"."]) continue;
        NSString *full = [dirPath stringByAppendingPathComponent:entry];
        NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
        NSString *fileType = attrs[NSFileType];
        if ([fileType isEqualToString:NSFileTypeSymbolicLink]) continue;
        if (![fileType isEqualToString:NSFileTypeDirectory]) continue;

        if ([entry.lowercaseString hasSuffix:@".app"]) {
            NSBundle *bundle = [NSBundle bundleWithPath:full];
            NSString *bundleId = bundle.bundleIdentifier ?: @"";
            if ([bundleId isEqualToString:@"com.doraemon.toolbox"]) continue;
            NSDictionary *info = bundle.localizedInfoDictionary ?: bundle.infoDictionary;
            NSString *name = info[@"CFBundleDisplayName"]
                ?: info[@"CFBundleName"]
                ?: [entry stringByDeletingPathExtension];
            if (![name isKindOfClass:[NSString class]] || name.length == 0) {
                name = [entry stringByDeletingPathExtension];
            }
            NSString *key = bundleId.length > 0
                ? bundleId.lowercaseString
                : [@"name:" stringByAppendingString:name.lowercaseString];
            NSMutableDictionary *existing = byKey[key];
            if (!existing) {
                byKey[key] = [@{
                    @"name" : name,
                    @"bundleId" : bundleId,
                    @"running" : @NO,
                } mutableCopy];
            }
        } else if (depth < 2) {
            sel_scan_apps_dir(full, depth + 1, byKey);
        }
    }
}

/// Returns JSON array: [{"name":"...","bundleId":"...","running":true}]
char *doraemon_sel_list_apps_json(void) {
    @autoreleasepool {
        NSMutableDictionary<NSString *, NSMutableDictionary *> *byKey = [NSMutableDictionary dictionary];
        pid_t selfPid = getpid();

        // Collect running regular GUI apps on main thread for AppKit safety.
        sel_run_on_main_sync(^{
            NSArray<NSRunningApplication *> *running = [[NSWorkspace sharedWorkspace] runningApplications];
            for (NSRunningApplication *app in running) {
                if (app.terminated || app.processIdentifier == selfPid) continue;
                if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
                NSString *bundleId = app.bundleIdentifier ?: @"";
                if ([bundleId isEqualToString:@"com.doraemon.toolbox"]) continue;
                NSString *name = app.localizedName ?: @"";
                if (name.length == 0 && bundleId.length == 0) continue;
                if (name.length == 0) name = bundleId;
                NSString *key = bundleId.length > 0
                    ? bundleId.lowercaseString
                    : [@"name:" stringByAppendingString:name.lowercaseString];
                byKey[key] = [@{
                    @"name" : name,
                    @"bundleId" : bundleId,
                    @"running" : @YES,
                } mutableCopy];
            }
        });

        sel_scan_apps_dir(@"/Applications", 0, byKey);
        sel_scan_apps_dir(@"/System/Applications", 0, byKey);
        sel_scan_apps_dir([NSHomeDirectory() stringByAppendingPathComponent:@"Applications"], 0, byKey);

        NSMutableArray<NSDictionary *> *list = [[byKey allValues] mutableCopy];
        [list sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
            BOOL ra = [a[@"running"] boolValue];
            BOOL rb = [b[@"running"] boolValue];
            if (ra != rb) return ra ? NSOrderedAscending : NSOrderedDescending;
            return [(NSString *)a[@"name"] localizedCaseInsensitiveCompare:(NSString *)b[@"name"]];
        }];

        NSData *data = [NSJSONSerialization dataWithJSONObject:list options:0 error:nil];
        if (!data) return NULL;
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return sel_dup_nsstring_utf8(json);
    }
}

void doraemon_sel_order_front_inactive(void *ns_win_ptr) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        [win setLevel:101]; // NSPopUpMenuWindowLevel
        [win setCollectionBehavior:
            (NSWindowCollectionBehaviorCanJoinAllSpaces |
             NSWindowCollectionBehaviorStationary |
             NSWindowCollectionBehaviorFullScreenAuxiliary)];
        [win setHasShadow:NO];
        [win orderFrontRegardless];
    }
}

// ---------------------------------------------------------------------------
// Accessibility (AX) selected text inspection + secure field & chrome guard
// ---------------------------------------------------------------------------

static bool sel_is_non_text_chrome_role(NSString *role) {
    if (!role || role.length == 0) return false;
    static NSSet<NSString *> *blocked = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        blocked = [NSSet setWithArray:@[
            @"AXButton",
            @"AXCheckBox",
            @"AXRadioButton",
            @"AXPopUpButton",
            @"AXMenuButton",
            @"AXMenuItem",
            @"AXMenuBarItem",
            @"AXMenu",
            @"AXToolbar",
            @"AXScrollBar",
            @"AXSlider",
            @"AXSplitter",
            @"AXSplitGroup",
            @"AXTabGroup",
            @"AXDisclosureTriangle",
            @"AXIncrementor",
            @"AXColorWell",
            @"AXDockItem",
            @"AXBusyIndicator",
            @"AXProgressIndicator",
            @"AXTitleBar",
        ]];
    });
    return [blocked containsObject:role];
}

static bool sel_copy_ax_string(AXUIElementRef el, CFStringRef attr, NSString **out) {
    CFTypeRef ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(el, attr, &ref);
    if (err != kAXErrorSuccess || !ref) {
        if (ref) CFRelease(ref);
        return false;
    }
    if (CFGetTypeID(ref) == CFStringGetTypeID()) {
        *out = (__bridge_transfer NSString *)ref;
        return true;
    }
    CFRelease(ref);
    return false;
}

static const float kSelAxTimeoutSec = 0.08f;

static void sel_apply_ax_timeout(AXUIElementRef el) {
    if (el) {
        AXUIElementSetMessagingTimeout(el, kSelAxTimeoutSec);
    }
}

static dispatch_queue_t sel_ax_queue(void) {
    static dispatch_queue_t queue = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_SERIAL,
            QOS_CLASS_USER_INITIATED,
            0
        );
        queue = dispatch_queue_create("com.doraemon.selection.ax", attr);
    });
    return queue;
}

static AXUIElementRef sel_copy_focused_element(int32_t pid) {
    AXUIElementRef focused = NULL;
    if (pid > 0) {
        AXUIElementRef appEl = AXUIElementCreateApplication((pid_t)pid);
        if (appEl) {
            sel_apply_ax_timeout(appEl);
            CFTypeRef ref = NULL;
            if (AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute, &ref) == kAXErrorSuccess && ref) {
                if (CFGetTypeID(ref) == AXUIElementGetTypeID()) {
                    focused = (AXUIElementRef)ref;
                } else {
                    CFRelease(ref);
                }
            }
            CFRelease(appEl);
        }
    }
    if (!focused) {
        AXUIElementRef sysWide = AXUIElementCreateSystemWide();
        if (sysWide) {
            sel_apply_ax_timeout(sysWide);
            CFTypeRef ref = NULL;
            if (AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute, &ref) == kAXErrorSuccess && ref) {
                if (CFGetTypeID(ref) == AXUIElementGetTypeID()) {
                    AXUIElementRef cand = (AXUIElementRef)ref;
                    pid_t focusedPid = 0;
                    if (pid <= 0 || (AXUIElementGetPid(cand, &focusedPid) == kAXErrorSuccess && focusedPid == (pid_t)pid)) {
                        focused = cand;
                    } else {
                        CFRelease(cand);
                    }
                } else {
                    CFRelease(ref);
                }
            }
            CFRelease(sysWide);
        }
    }
    if (focused) {
        sel_apply_ax_timeout(focused);
    }
    return focused;
}

/// Returns JSON: {"text":"...","blocked":false,"skipCmdC":false,"role":"..."}
char *doraemon_sel_inspect_ax_json(int32_t pid) {
    @autoreleasepool {
        if (!AXIsProcessTrusted()) {
            return sel_dup_nsstring_utf8(@"{\"text\":\"\",\"blocked\":false,\"skipCmdC\":false,\"trusted\":false}");
        }

        AXUIElementRef focused = sel_copy_focused_element(pid);
        NSString *role = @"";
        NSString *subrole = @"";
        NSString *selectedText = @"";
        bool blocked = false;
        bool skipCmdC = false;

        if (focused) {
            NSString *tmp = nil;
            if (sel_copy_ax_string(focused, kAXRoleAttribute, &tmp) && tmp) role = tmp;
            tmp = nil;
            if (sel_copy_ax_string(focused, kAXSubroleAttribute, &tmp) && tmp) subrole = tmp;

            if ([subrole isEqualToString:@"AXSecureTextField"] ||
                [role isEqualToString:@"AXSecureTextField"]) {
                blocked = true;
                skipCmdC = true;
            } else {
                tmp = nil;
                if (sel_copy_ax_string(focused, kAXSelectedTextAttribute, &tmp) && tmp) {
                    selectedText = tmp;
                }
                if (selectedText.length == 0 && sel_is_non_text_chrome_role(role)) {
                    skipCmdC = true;
                }
            }
            CFRelease(focused);
        }

        // Also guard against password fields via IsSecureEventInputEnabled isn't reliable across browsers,
        // but we avoid reading when AX explicitly reports secure subrole.
        NSDictionary *dict = @{
            @"text" : selectedText ?: @"",
            @"role" : role ?: @"",
            @"blocked" : @(blocked),
            @"skipCmdC" : @(skipCmdC),
            @"trusted" : @YES,
        };
        NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:nil];
        if (!data) return NULL;
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return sel_dup_nsstring_utf8(json);
    }
}

// ---------------------------------------------------------------------------
// Silent Cmd+C fallback with full NSPasteboard snapshot & restore
// ---------------------------------------------------------------------------

static bool sel_pb_has_concealed_marker(NSPasteboard *pb) {
    NSArray<NSPasteboardType> *types = pb.types ?: @[];
    for (NSPasteboardType t in types) {
        NSString *lower = [t lowercaseString];
        if ([t isEqualToString:@"org.nspasteboard.ConcealedType"] ||
            [t isEqualToString:@"org.nspasteboard.TransientType"] ||
            [t isEqualToString:@"org.nspasteboard.AutoGeneratedType"] ||
            [t isEqualToString:@"com.agilebits.onepassword"] ||
            [lower containsString:@"concealed"] ||
            [lower containsString:@"onepassword"] ||
            [lower containsString:@"bitwarden"]) {
            return true;
        }
    }
    return false;
}

static bool sel_post_cmd_c(int32_t pid) {
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!src) {
        src = CGEventSourceCreate(kCGEventSourceStateCombinedSessionState);
    }
    if (!src) return false;

    const CGKeyCode kAnsiC = (CGKeyCode)8;
    CGEventRef keyDown = CGEventCreateKeyboardEvent(src, kAnsiC, true);
    CGEventRef keyUp = CGEventCreateKeyboardEvent(src, kAnsiC, false);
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

/// Captures selection via Cmd+C and restores previous NSPasteboard contents.
/// Writes the resulting post-restore changeCount to *out_final_change_count.
char *doraemon_sel_capture_cmd_c(
    int32_t target_pid,
    int32_t timeout_ms,
    intptr_t *out_final_change_count
) {
    @autoreleasepool {
        if (timeout_ms < 40) timeout_ms = 40;
        if (timeout_ms > 600) timeout_ms = 600;

        static const NSUInteger kSelMaxFlavorBytes = 16 * 1024 * 1024;
        static const NSUInteger kSelMaxTotalBytes = 32 * 1024 * 1024;

        __block NSInteger beforeCount = 0;
        __block bool hadConcealed = false;
        __block bool snapshotTooLarge = false;
        __block NSMutableArray<NSDictionary<NSPasteboardType, NSData *> *> *snapshot = nil;

        sel_run_on_main_sync(^{
            @autoreleasepool {
                NSPasteboard *pb = [NSPasteboard generalPasteboard];
                beforeCount = pb.changeCount;
                hadConcealed = sel_pb_has_concealed_marker(pb);
                NSArray<NSPasteboardItem *> *items = pb.pasteboardItems ?: @[];
                snapshot = [NSMutableArray arrayWithCapacity:items.count];
                NSUInteger totalBytes = 0;
                for (NSPasteboardItem *item in items) {
                    NSMutableDictionary<NSPasteboardType, NSData *> *entry = [NSMutableDictionary dictionary];
                    for (NSPasteboardType t in item.types) {
                        NSData *d = [item dataForType:t];
                        if (!d) continue;
                        if (d.length > kSelMaxFlavorBytes || d.length > kSelMaxTotalBytes - totalBytes) {
                            snapshotTooLarge = true;
                            snapshot = nil;
                            return;
                        }
                        totalBytes += d.length;
                        entry[t] = [d copy];
                    }
                    if (entry.count > 0) {
                        [snapshot addObject:entry];
                    }
                }
            }
        });

        if (snapshotTooLarge) {
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        if (!sel_post_cmd_c(target_pid)) {
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        __block bool changed = false;
        int waited = 0;
        const int stepMs = 15;
        while (waited < timeout_ms) {
            usleep((useconds_t)(stepMs * 1000));
            waited += stepMs;
            __block NSInteger cur = beforeCount;
            sel_run_on_main_sync(^{
                cur = [NSPasteboard generalPasteboard].changeCount;
            });
            if (cur != beforeCount) {
                changed = true;
                break;
            }
        }

        if (!changed) {
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        __block NSString *captured = nil;
        __block NSInteger afterRestoreCount = beforeCount;

        sel_run_on_main_sync(^{
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            if (!sel_pb_has_concealed_marker(pb)) {
                captured = [pb stringForType:NSPasteboardTypeString];
            }

            // Restore original pasteboard contents faithfully, preserving CurrentHostOnly for concealed secrets.
            if (hadConcealed) {
                (void)[pb prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
            } else {
                [pb clearContents];
            }
            if (snapshot.count > 0) {
                NSMutableArray<NSPasteboardItem *> *restored = [NSMutableArray arrayWithCapacity:snapshot.count];
                for (NSDictionary<NSPasteboardType, NSData *> *entry in snapshot) {
                    NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
                    for (NSPasteboardType t in entry) {
                        [item setData:entry[t] forType:t];
                    }
                    [restored addObject:item];
                }
                [pb writeObjects:restored];
            }
            afterRestoreCount = pb.changeCount;
        });

        if (out_final_change_count) *out_final_change_count = (intptr_t)afterRestoreCount;
        return sel_dup_nsstring_utf8(captured);
    }
}

// ---------------------------------------------------------------------------
// Passive global mouse selection monitor (PopClip-style trigger + auto-dismiss)
// ---------------------------------------------------------------------------

static id g_mouseMonitor = nil;
static DoraemonSelTriggerFn g_triggerCb = NULL;
static DoraemonSelDismissFn g_dismissCb = NULL;

static bool g_downActive = false;
static double g_downX = 0.0;
static double g_downY = 0.0;
static double g_downTimeSec = 0.0;
static int32_t g_downPid = 0;
static uint64_t g_downSeq = 0;
static _Atomic uint64_t g_latestDownSeq = 0;

// Owned exclusively by `sel_ax_queue()` to keep blocking AX IPC off the main RunLoop.
static uint64_t g_axDownSeq = 0;
static bool g_axDownHasWinFrame = false;
static CGRect g_axDownWinFrame;

static bool g_popupVisible = false;
static CGRect g_popupFrame;

static bool sel_try_get_focused_window_frame(int32_t pid, CGRect *outRect) {
    if (!AXIsProcessTrusted() || pid <= 0) return false;
    AXUIElementRef appEl = AXUIElementCreateApplication((pid_t)pid);
    if (!appEl) return false;
    sel_apply_ax_timeout(appEl);
    CFTypeRef winRef = NULL;
    bool ok = false;
    if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &winRef) == kAXErrorSuccess && winRef) {
        if (CFGetTypeID(winRef) == AXUIElementGetTypeID()) {
            AXUIElementRef winEl = (AXUIElementRef)winRef;
            sel_apply_ax_timeout(winEl);
            CFTypeRef posRef = NULL;
            CFTypeRef sizeRef = NULL;
            CGPoint pos = CGPointZero;
            CGSize size = CGSizeZero;
            bool gotPos = AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute, &posRef) == kAXErrorSuccess
                && posRef && CFGetTypeID(posRef) == AXValueGetTypeID()
                && AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &pos);
            bool gotSize = AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess
                && sizeRef && CFGetTypeID(sizeRef) == AXValueGetTypeID()
                && AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &size);
            if (posRef) CFRelease(posRef);
            if (sizeRef) CFRelease(sizeRef);
            if (gotPos && gotSize) {
                *outRect = CGRectMake(pos.x, pos.y, size.width, size.height);
                ok = true;
            }
        }
        CFRelease(winRef);
    }
    CFRelease(appEl);
    return ok;
}

static CGPoint sel_event_top_left_point(NSEvent *event) {
    CGEventRef cg = [event CGEvent];
    if (cg) {
        return CGEventGetLocation(cg);
    }
    NSPoint cocoa = [NSEvent mouseLocation];
    NSArray<NSScreen *> *screens = [NSScreen screens];
    CGFloat primaryH = screens.count > 0 ? screens[0].frame.size.height : 0.0;
    return CGPointMake(cocoa.x, primaryH - cocoa.y);
}

static bool sel_point_in_popup(CGPoint pt) {
    if (!g_popupVisible) return false;
    return CGRectContainsPoint(CGRectInset(g_popupFrame, -6.0, -6.0), pt);
}

void doraemon_sel_set_popup_frame(double x, double y, double w, double h, bool visible) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_popupVisible = visible;
        g_popupFrame = CGRectMake(x, y, w, h);
    });
}

void doraemon_sel_stop_mouse_monitor(void) {
    atomic_fetch_add(&g_latestDownSeq, 1);
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_mouseMonitor) {
            [NSEvent removeMonitor:g_mouseMonitor];
            g_mouseMonitor = nil;
        }
        g_downActive = false;
        g_triggerCb = NULL;
        g_dismissCb = NULL;
    });
}

void doraemon_sel_start_mouse_monitor(DoraemonSelTriggerFn trigger_cb, DoraemonSelDismissFn dismiss_cb) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_mouseMonitor) {
            [NSEvent removeMonitor:g_mouseMonitor];
            g_mouseMonitor = nil;
        }
        g_triggerCb = trigger_cb;
        g_dismissCb = dismiss_cb;
        g_downActive = false;
        if (!trigger_cb) return;

        const pid_t selfPid = getpid();
        NSEventMask mask =
            NSEventMaskLeftMouseDown |
            NSEventMaskLeftMouseUp |
            NSEventMaskRightMouseDown |
            NSEventMaskScrollWheel |
            NSEventMaskKeyDown;

        g_mouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent *event) {
            NSEventType type = event.type;
            if (type == NSEventTypeRightMouseDown ||
                type == NSEventTypeScrollWheel ||
                type == NSEventTypeKeyDown) {
                g_downActive = false;
                atomic_fetch_add(&g_latestDownSeq, 1);
                if (g_dismissCb) {
                    g_dismissCb();
                }
                return;
            }

            CGPoint pt = sel_event_top_left_point(event);

            if (type == NSEventTypeLeftMouseDown) {
                if (!sel_point_in_popup(pt) && g_dismissCb) {
                    g_dismissCb();
                }
                NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
                pid_t frontPid = front ? front.processIdentifier : 0;
                if (frontPid <= 0 || frontPid == selfPid) {
                    g_downActive = false;
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }
                NSEventModifierFlags mods = event.modifierFlags &
                    (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption);
                if (mods != 0) {
                    g_downActive = false;
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }
                uint64_t seq = atomic_fetch_add(&g_latestDownSeq, 1) + 1;
                g_downActive = true;
                g_downX = pt.x;
                g_downY = pt.y;
                g_downTimeSec = [NSDate timeIntervalSinceReferenceDate];
                g_downPid = (int32_t)frontPid;
                g_downSeq = seq;
                if (AXIsProcessTrusted()) {
                    int32_t capturedPid = g_downPid;
                    dispatch_async(sel_ax_queue(), ^{
                        if (atomic_load(&g_latestDownSeq) != seq) return;
                        CGRect frame = CGRectZero;
                        bool ok = sel_try_get_focused_window_frame(capturedPid, &frame);
                        g_axDownSeq = seq;
                        g_axDownHasWinFrame = ok;
                        g_axDownWinFrame = frame;
                    });
                }
                return;
            }

            if (type == NSEventTypeLeftMouseUp) {
                if (!g_downActive) return;
                g_downActive = false;
                uint64_t seq = g_downSeq;

                if (sel_point_in_popup(pt)) {
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }

                NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
                pid_t frontPid = front ? front.processIdentifier : 0;
                if (frontPid <= 0 || frontPid == selfPid) {
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }

                NSEventModifierFlags mods = event.modifierFlags &
                    (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption);
                if (mods != 0) {
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }

                double elapsedMs = ([NSDate timeIntervalSinceReferenceDate] - g_downTimeSec) * 1000.0;
                double dist = hypot(pt.x - g_downX, pt.y - g_downY);
                NSInteger clickCount = event.clickCount;

                bool isDragSelect = (dist >= 12.0 && elapsedMs >= 60.0 && elapsedMs <= 10000.0);
                bool isMultiClickSelect = (clickCount == 2 || clickCount == 3) && dist < 12.0;
                if (!isDragSelect && !isMultiClickSelect) {
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }

                DoraemonSelTriggerFn cb = g_triggerCb;
                if (!cb) return;

                if (!isDragSelect || !AXIsProcessTrusted()) {
                    cb(pt.x, pt.y, (int32_t)frontPid, (int32_t)clickCount);
                    return;
                }

                // Ignore window move / resize drags off the main thread so slow AX apps never freeze the UI.
                int32_t upPid = (int32_t)frontPid;
                double upX = pt.x;
                double upY = pt.y;
                int32_t clicks = (int32_t)clickCount;
                dispatch_async(sel_ax_queue(), ^{
                    if (atomic_load(&g_latestDownSeq) != seq) return;
                    if (g_axDownSeq == seq && g_axDownHasWinFrame) {
                        CGRect upWinFrame = CGRectZero;
                        if (sel_try_get_focused_window_frame(upPid, &upWinFrame)) {
                            if (fabs(upWinFrame.origin.x - g_axDownWinFrame.origin.x) > 1.5 ||
                                fabs(upWinFrame.origin.y - g_axDownWinFrame.origin.y) > 1.5 ||
                                fabs(upWinFrame.size.width - g_axDownWinFrame.size.width) > 1.5 ||
                                fabs(upWinFrame.size.height - g_axDownWinFrame.size.height) > 1.5) {
                                return;
                            }
                        }
                    }
                    if (atomic_load(&g_latestDownSeq) == seq) {
                        cb(upX, upY, upPid, clicks);
                    }
                });
            }
        }];
    });
}
