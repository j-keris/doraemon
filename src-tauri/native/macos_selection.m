#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#import <math.h>
#import <stdbool.h>
#import <stdint.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef void (*DoraemonSelTriggerFn)(
    double down_x,
    double down_y,
    double up_x,
    double up_y,
    int32_t pid,
    int32_t click_count
);
typedef void (*DoraemonSelDismissFn)(bool restore_focus);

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

bool doraemon_has_apple_team_id(void) {
    static bool cached = false;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        @autoreleasepool {
            SecCodeRef selfCode = NULL;
            if (SecCodeCopySelf(kSecCSDefaultFlags, &selfCode) != errSecSuccess || !selfCode) {
                return;
            }

            // Only Apple-anchored signatures with a non-empty TeamIdentifier receive a
            // stable `teamid:` XARA partition in login.keychain-db across rebuilds.
            // Self-signed and ad-hoc binaries fall back to per-build `cdhash:` partitions.
            SecRequirementRef appleAnchorReq = NULL;
            bool appleAnchored = false;
            if (SecRequirementCreateWithString(
                    CFSTR("anchor apple generic"),
                    kSecCSDefaultFlags,
                    &appleAnchorReq) == errSecSuccess && appleAnchorReq) {
                appleAnchored =
                    (SecCodeCheckValidity(selfCode, kSecCSDefaultFlags, appleAnchorReq) == errSecSuccess);
                CFRelease(appleAnchorReq);
            }

            if (appleAnchored) {
                SecStaticCodeRef staticCode = NULL;
                if (SecCodeCopyStaticCode(selfCode, kSecCSDefaultFlags, &staticCode) == errSecSuccess && staticCode) {
                    CFDictionaryRef info = NULL;
                    if (SecCodeCopySigningInformation(staticCode, kSecCSSigningInformation, &info) == errSecSuccess && info) {
                        NSDictionary *dict = (__bridge NSDictionary *)info;
                        id teamId = dict[(__bridge id)kSecCodeInfoTeamIdentifier];
                        if ([teamId isKindOfClass:[NSString class]] && [(NSString *)teamId length] > 0) {
                            cached = true;
                        }
                        CFRelease(info);
                    }
                    CFRelease(staticCode);
                }
            }

            CFRelease(selfCode);
        }
    });
    return cached;
}

bool doraemon_keychain_exists(const char *service, const char *account) {
    if (!service || !account) return false;
    @autoreleasepool {
        NSString *svc = [NSString stringWithUTF8String:service];
        NSString *acct = [NSString stringWithUTF8String:account];
        if (!svc || !acct) return false;

        // Metadata-only lookup (kSecReturnAttributes without kSecReturnData) never decrypts
        // the item payload and therefore never triggers a Keychain/XARA authorization prompt.
        NSDictionary *query = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : svc,
            (__bridge id)kSecAttrAccount : acct,
            (__bridge id)kSecReturnAttributes : @YES,
            (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitOne,
        };
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (result) CFRelease(result);
        return status == errSecSuccess;
    }
}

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
        @autoreleasepool {
            if ([entry hasPrefix:@"."]) continue;
            NSString *full = [dirPath stringByAppendingPathComponent:entry];
            NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
            NSString *fileType = attrs[NSFileType];
            if ([fileType isEqualToString:NSFileTypeSymbolicLink]) continue;
            if (![fileType isEqualToString:NSFileTypeDirectory]) continue;

            if ([entry.lowercaseString hasSuffix:@".app"]) {
                // Read Info.plist directly via CFBundleCopyInfoDictionaryForURL instead of
                // [NSBundle bundleWithPath:], which permanently caches every scanned NSBundle
                // in a process-wide table for the lifetime of the app.
                NSURL *appUrl = [NSURL fileURLWithPath:full isDirectory:YES];
                CFDictionaryRef rawInfo = appUrl
                    ? CFBundleCopyInfoDictionaryForURL((__bridge CFURLRef)appUrl)
                    : NULL;
                NSDictionary *info = rawInfo ? (__bridge_transfer NSDictionary *)rawInfo : nil;

                id rawBid = info[(__bridge NSString *)kCFBundleIdentifierKey];
                NSString *bundleId = [rawBid isKindOfClass:[NSString class]] ? (NSString *)rawBid : @"";
                if ([bundleId isEqualToString:@"com.doraemon.toolbox"]) continue;

                id rawDisplay = info[@"CFBundleDisplayName"];
                id rawName = info[@"CFBundleName"];
                NSString *name = nil;
                if ([rawDisplay isKindOfClass:[NSString class]] && [(NSString *)rawDisplay length] > 0) {
                    name = (NSString *)rawDisplay;
                } else if ([rawName isKindOfClass:[NSString class]] && [(NSString *)rawName length] > 0) {
                    name = (NSString *)rawName;
                } else {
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

static NSView *sel_find_wkwebview(NSView *root) {
    if (!root) return nil;
    Class wkClass = NSClassFromString(@"WKWebView");
    if (wkClass && [root isKindOfClass:wkClass]) {
        return root;
    }
    for (NSView *sub in root.subviews) {
        NSView *found = sel_find_wkwebview(sub);
        if (found) return found;
    }
    return nil;
}

void doraemon_sel_order_front_inactive(void *ns_win_ptr) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
        [win setOpaque:NO];
        [win setBackgroundColor:[NSColor clearColor]];
        [win setLevel:101]; // NSPopUpMenuWindowLevel
        [win setCollectionBehavior:
            (NSWindowCollectionBehaviorCanJoinAllSpaces |
             NSWindowCollectionBehaviorStationary |
             NSWindowCollectionBehaviorFullScreenAuxiliary)];
        [win setHasShadow:NO];
        [win setAcceptsMouseMovedEvents:YES];
        [win setAllowsToolTipsWhenApplicationIsInactive:YES];
        [win orderFrontRegardless];
    }
}

void doraemon_sel_order_front_active(void *ns_win_ptr) {
    if (!ns_win_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_win_ptr;
        [win setAnimationBehavior:NSWindowAnimationBehaviorNone];
        [win setOpaque:NO];
        [win setBackgroundColor:[NSColor clearColor]];
        [win setLevel:101]; // NSPopUpMenuWindowLevel
        [win setCollectionBehavior:
            (NSWindowCollectionBehaviorCanJoinAllSpaces |
             NSWindowCollectionBehaviorStationary |
             NSWindowCollectionBehaviorFullScreenAuxiliary)];
        [win setHasShadow:NO];
        [win setAcceptsMouseMovedEvents:YES];
        [win setAllowsToolTipsWhenApplicationIsInactive:YES];
        // Make this popup key/main before activating so AppKit brings it to front cleanly,
        // then reinforce key status and WKWebView firstResponder so hover, tooltips and shortcuts work.
        [win makeKeyAndOrderFront:nil];
        [win orderFrontRegardless];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
        [win makeKeyAndOrderFront:nil];
        NSView *webView = sel_find_wkwebview(win.contentView);
        if (webView) {
            [win makeFirstResponder:webView];
        }
    }
}

// ---------------------------------------------------------------------------
// Accessibility (AX) selected text inspection + page / form / chrome guards
// ---------------------------------------------------------------------------

static bool sel_is_chrome_ancestor_role(NSString *role) {
    if (!role || role.length == 0) return false;
    static NSSet<NSString *> *roles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        roles = [NSSet setWithArray:@[
            @"AXButton",
            @"AXCheckBox",
            @"AXRadioButton",
            @"AXPopUpButton",
            @"AXMenuButton",
            @"AXMenuItem",
            @"AXMenuBarItem",
            @"AXMenuBar",
            @"AXMenu",
            @"AXToolbar",
            @"AXScrollBar",
            @"AXSlider",
            @"AXSplitter",
            @"AXTab",
            @"AXDisclosureTriangle",
            @"AXIncrementor",
            @"AXColorWell",
            @"AXDockItem",
            @"AXBusyIndicator",
            @"AXProgressIndicator",
            @"AXTitleBar",
            @"AXRuler",
            @"AXRulerMarker",
        ]];
    });
    return [roles containsObject:role];
}

// Container roles that wrap content panes (e.g. Safari/Terminal AXTabGroup, Mail AXSplitGroup)
// are only non-text chrome when directly targeted, never when merely an ancestor.
static bool sel_is_chrome_self_only_role(NSString *role) {
    if (!role || role.length == 0) return false;
    static NSSet<NSString *> *roles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        roles = [NSSet setWithArray:@[
            @"AXTabGroup",
            @"AXSplitGroup",
            @"AXHandle",
            @"AXMatte",
        ]];
    });
    return [roles containsObject:role];
}

static bool sel_is_non_text_chrome_role(NSString *role) {
    return sel_is_chrome_ancestor_role(role) || sel_is_chrome_self_only_role(role);
}

static bool sel_is_form_control_role(NSString *role) {
    if (!role || role.length == 0) return false;
    static NSSet<NSString *> *roles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        roles = [NSSet setWithArray:@[
            @"AXTextField",
            @"AXSecureTextField",
            @"AXSearchField",
            @"AXComboBox",
            @"AXDateField",
            @"AXPopUpButton",
            @"AXCheckBox",
            @"AXRadioButton",
            @"AXSlider",
            @"AXIncrementor",
            @"AXColorWell",
        ]];
    });
    return [roles containsObject:role];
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

static bool sel_ax_copy_frame(AXUIElementRef el, CGRect *outRect) {
    if (!el || !outRect) return false;
    CFTypeRef posRef = NULL;
    CFTypeRef sizeRef = NULL;
    CGPoint pos = CGPointZero;
    CGSize size = CGSizeZero;
    bool gotPos = AXUIElementCopyAttributeValue(el, kAXPositionAttribute, &posRef) == kAXErrorSuccess
        && posRef && CFGetTypeID(posRef) == AXValueGetTypeID()
        && AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &pos);
    bool gotSize = AXUIElementCopyAttributeValue(el, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess
        && sizeRef && CFGetTypeID(sizeRef) == AXValueGetTypeID()
        && AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &size);
    if (posRef) CFRelease(posRef);
    if (sizeRef) CFRelease(sizeRef);
    if (gotPos && gotSize && size.width > 0.0 && size.height > 0.0) {
        *outRect = CGRectMake(pos.x, pos.y, size.width, size.height);
        return true;
    }
    return false;
}

static bool sel_ax_has_editable_ancestor(AXUIElementRef el) {
    if (!el) return false;
    CFStringRef attrs[2] = { CFSTR("AXEditableAncestor"), CFSTR("AXHighestEditableAncestor") };
    for (int i = 0; i < 2; i++) {
        CFTypeRef ref = NULL;
        if (AXUIElementCopyAttributeValue(el, attrs[i], &ref) == kAXErrorSuccess && ref) {
            bool isEl = (CFGetTypeID(ref) == AXUIElementGetTypeID());
            CFRelease(ref);
            if (isEl) return true;
        }
    }
    return false;
}

static bool sel_ax_value_is_settable(AXUIElementRef el) {
    if (!el) return false;
    Boolean settable = false;
    return AXUIElementIsAttributeSettable(el, kAXValueAttribute, &settable) == kAXErrorSuccess && settable;
}

typedef struct {
    bool valid;
    bool isSecure;
    bool inWebArea;
    bool inChrome;
    bool inForm;
    bool isEditable;
    bool isNonTextChrome;
} SelElementTraits;

static NSDictionary *sel_traits_to_dict(SelElementTraits t) {
    return @{
        @"valid" : @(t.valid),
        @"isSecure" : @(t.isSecure),
        @"inWebArea" : @(t.inWebArea),
        @"inChrome" : @(t.inChrome),
        @"inForm" : @(t.inForm),
        @"isEditable" : @(t.isEditable),
        @"isNonTextChrome" : @(t.isNonTextChrome),
    };
}

static SelElementTraits sel_analyze_ax_element(
    AXUIElementRef el,
    AXUIElementRef *outWebArea,
    NSString **outRole
) {
    SelElementTraits t = {0};
    if (outWebArea) *outWebArea = NULL;
    if (outRole) *outRole = @"";
    if (!el) return t;

    t.valid = true;
    if (sel_ax_has_editable_ancestor(el)) {
        t.isEditable = true;
        t.inForm = true;
    }

    bool sawTextArea = false;
    AXUIElementRef cur = (AXUIElementRef)CFRetain(el);
    for (int depth = 0; depth < 128 && cur != NULL; depth++) {
        sel_apply_ax_timeout(cur);
        NSString *curRole = @"";
        NSString *curSubrole = @"";
        NSString *tmp = nil;
        if (sel_copy_ax_string(cur, kAXRoleAttribute, &tmp) && tmp) curRole = tmp;

        if (depth == 0 && outRole) {
            *outRole = curRole;
        }

        if ([curRole isEqualToString:@"AXApplication"] || [curRole isEqualToString:@"AXWindow"]) {
            if (depth == 0) {
                t.valid = false;
            }
            CFRelease(cur);
            cur = NULL;
            break;
        }

        if (depth == 0) {
            t.isNonTextChrome = sel_is_non_text_chrome_role(curRole);
            if (sel_is_chrome_self_only_role(curRole)) {
                t.inChrome = true;
            }
        }

        if ([curRole isEqualToString:@"AXWebArea"]) {
            t.inWebArea = true;
            if (outWebArea && !*outWebArea) {
                *outWebArea = (AXUIElementRef)CFRetain(cur);
            }
            // Catch designMode="on" web areas when directly targeted, then stop walking so
            // browser outer tab/split containers never mark webpage content as chrome.
            if (depth == 0 && !t.isEditable && sel_ax_value_is_settable(cur)) {
                t.isEditable = true;
                t.inForm = true;
            }
            CFRelease(cur);
            cur = NULL;
            break;
        }

        // Only query AXSubrole on roles that carry secure/search/form-landmark subroles.
        if (depth == 0 ||
            [curRole isEqualToString:@"AXTextField"] ||
            [curRole isEqualToString:@"AXGroup"] ||
            [curRole isEqualToString:@"AXGenericElement"] ||
            [curRole isEqualToString:@"AXComboBox"]) {
            tmp = nil;
            if (sel_copy_ax_string(cur, kAXSubroleAttribute, &tmp) && tmp) curSubrole = tmp;
        }

        if ([curRole isEqualToString:@"AXSecureTextField"] ||
            [curSubrole isEqualToString:@"AXSecureTextField"]) {
            t.isSecure = true;
            t.inForm = true;
            t.isEditable = true;
        }
        if (sel_is_form_control_role(curRole) || [curSubrole isEqualToString:@"AXSearchField"]) {
            t.inForm = true;
        }
        if ([curSubrole isEqualToString:@"AXLandmarkForm"] ||
            [curSubrole isEqualToString:@"AXLandmarkSearch"]) {
            t.inForm = true;
        }
        if (sel_is_chrome_ancestor_role(curRole)) {
            t.inChrome = true;
        }

        if ([curRole isEqualToString:@"AXTextArea"]) {
            sawTextArea = true;
            if (!t.isEditable &&
                (sel_ax_value_is_settable(cur) || (depth > 0 && sel_ax_has_editable_ancestor(cur)))) {
                t.isEditable = true;
                t.inForm = true;
            }
        } else if (!t.isEditable &&
                   depth <= 2 &&
                   ![curRole isEqualToString:@"AXScrollArea"] &&
                   !sel_is_non_text_chrome_role(curRole)) {
            if (sel_ax_value_is_settable(cur)) {
                t.isEditable = true;
                t.inForm = true;
            }
        }

        CFTypeRef parentRef = NULL;
        if (AXUIElementCopyAttributeValue(cur, kAXParentAttribute, &parentRef) == kAXErrorSuccess &&
            parentRef && CFGetTypeID(parentRef) == AXUIElementGetTypeID()) {
            AXUIElementRef next = (AXUIElementRef)parentRef;
            CFRelease(cur);
            cur = next;
        } else {
            if (parentRef) CFRelease(parentRef);
            CFRelease(cur);
            cur = NULL;
            break;
        }
    }
    if (cur) CFRelease(cur);

    // Inside a web page, AXTextArea always represents <textarea> or contenteditable.
    if (sawTextArea && t.inWebArea) {
        t.inForm = true;
    }

    return t;
}

static bool sel_wake_browser_ax_once(AXUIElementRef appEl, int32_t pid) {
    if (!appEl || pid <= 0) return false;
    static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    static int32_t seen[64] = {0};
    static size_t cursor = 0;

    pthread_mutex_lock(&mu);
    for (size_t i = 0; i < 64; i++) {
        if (seen[i] == pid) {
            pthread_mutex_unlock(&mu);
            return false;
        }
    }
    seen[cursor] = pid;
    cursor = (cursor + 1) % 64;
    pthread_mutex_unlock(&mu);

    // Wake lazy browser AX trees once per PID (never toggled repeatedly):
    // set AXManualAccessibility where supported and AXEnhancedUserInterface if not already on.
    bool woke = false;
    if (AXUIElementSetAttributeValue(appEl, CFSTR("AXManualAccessibility"), kCFBooleanTrue) == kAXErrorSuccess) {
        woke = true;
    }

    CFTypeRef curVal = NULL;
    bool alreadyEnhanced = false;
    if (AXUIElementCopyAttributeValue(appEl, CFSTR("AXEnhancedUserInterface"), &curVal) == kAXErrorSuccess && curVal) {
        if (CFGetTypeID(curVal) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)curVal)) {
            alreadyEnhanced = true;
        }
        CFRelease(curVal);
    }
    if (!alreadyEnhanced &&
        AXUIElementSetAttributeValue(appEl, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue) == kAXErrorSuccess) {
        woke = true;
    }

    return woke;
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

static AXUIElementRef sel_copy_focused_element_for_app(AXUIElementRef appEl, int32_t pid) {
    AXUIElementRef focused = NULL;
    if (appEl) {
        CFTypeRef ref = NULL;
        if (AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute, &ref) == kAXErrorSuccess && ref) {
            if (CFGetTypeID(ref) == AXUIElementGetTypeID()) {
                focused = (AXUIElementRef)ref;
            } else {
                CFRelease(ref);
            }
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

static AXUIElementRef sel_copy_hit_element(AXUIElementRef appEl, double x, double y) {
    if (!appEl) return NULL;
    AXUIElementRef hit = NULL;
    AXError err = AXUIElementCopyElementAtPosition(appEl, (float)x, (float)y, &hit);
    if (err != kAXErrorSuccess || !hit) {
        if (hit) CFRelease(hit);
        return NULL;
    }
    sel_apply_ax_timeout(hit);
    return hit;
}

static bool sel_traits_are_decisive_for_browser(SelElementTraits focused, SelElementTraits downHit) {
    return focused.inWebArea || downHit.inWebArea ||
           focused.inForm || focused.inChrome || focused.isSecure ||
           downHit.inForm || downHit.inChrome || downHit.isSecure;
}

typedef struct {
    AXUIElementRef focused;
    AXUIElementRef webArea;
    SelElementTraits focusedTraits;
    SelElementTraits downTraits;
    SelElementTraits upTraits;
} SelAxSnapshot;

static void sel_release_ax_snapshot(SelAxSnapshot *snap) {
    if (!snap) return;
    if (snap->webArea) {
        CFRelease(snap->webArea);
        snap->webArea = NULL;
    }
    if (snap->focused) {
        CFRelease(snap->focused);
        snap->focused = NULL;
    }
}

static void sel_capture_ax_snapshot(
    AXUIElementRef appEl,
    int32_t pid,
    double down_x,
    double down_y,
    double up_x,
    double up_y,
    bool has_points,
    bool same_point,
    SelAxSnapshot *outSnap,
    NSString **outRole
) {
    sel_release_ax_snapshot(outSnap);
    *outSnap = (SelAxSnapshot){0};
    if (outRole) *outRole = @"";

    outSnap->focused = sel_copy_focused_element_for_app(appEl, pid);
    if (outSnap->focused) {
        outSnap->focusedTraits = sel_analyze_ax_element(outSnap->focused, &outSnap->webArea, outRole);
    }
    if (has_points && appEl) {
        AXUIElementRef downHit = sel_copy_hit_element(appEl, down_x, down_y);
        if (downHit) {
            outSnap->downTraits = sel_analyze_ax_element(
                downHit,
                outSnap->webArea ? NULL : &outSnap->webArea,
                NULL
            );
            CFRelease(downHit);
        }
        if (same_point) {
            outSnap->upTraits = outSnap->downTraits;
        } else {
            AXUIElementRef upHit = sel_copy_hit_element(appEl, up_x, up_y);
            if (upHit) {
                outSnap->upTraits = sel_analyze_ax_element(upHit, NULL, NULL);
                CFRelease(upHit);
            }
        }
    }
}

/// Returns JSON with AX text, role, focused/downHit/upHit traits, and optional webAreaContainsDown.
char *doraemon_sel_inspect_ax_json(
    int32_t pid,
    double down_x,
    double down_y,
    double up_x,
    double up_y,
    bool has_points,
    bool wake_browser_ax
) {
    @autoreleasepool {
        if (!AXIsProcessTrusted()) {
            return sel_dup_nsstring_utf8(@"{\"text\":\"\",\"role\":\"\",\"trusted\":false}");
        }

        AXUIElementRef appEl = pid > 0 ? AXUIElementCreateApplication((pid_t)pid) : NULL;
        if (appEl) {
            sel_apply_ax_timeout(appEl);
        }

        SelAxSnapshot snap = {0};
        NSString *role = @"";
        bool samePoint = !has_points || (hypot(up_x - down_x, up_y - down_y) < 3.0);

        sel_capture_ax_snapshot(
            appEl, pid, down_x, down_y, up_x, up_y, has_points, samePoint, &snap, &role
        );

        if (wake_browser_ax && appEl &&
            !sel_traits_are_decisive_for_browser(snap.focusedTraits, snap.downTraits)) {
            if (sel_wake_browser_ax_once(appEl, pid)) {
                for (int attempt = 0; attempt < 5; attempt++) {
                    usleep(25000);
                    sel_capture_ax_snapshot(
                        appEl, pid, down_x, down_y, up_x, up_y, has_points, samePoint, &snap, &role
                    );
                    if (sel_traits_are_decisive_for_browser(snap.focusedTraits, snap.downTraits)) {
                        break;
                    }
                }
            }
        }

        NSString *selectedText = @"";
        bool anySecure = snap.focusedTraits.isSecure || snap.downTraits.isSecure || snap.upTraits.isSecure;
        if (!anySecure) {
            NSString *tmp = nil;
            if (snap.focused && sel_copy_ax_string(snap.focused, kAXSelectedTextAttribute, &tmp) && tmp.length > 0) {
                selectedText = tmp;
            } else if (snap.webArea) {
                tmp = nil;
                if (sel_copy_ax_string(snap.webArea, kAXSelectedTextAttribute, &tmp) && tmp.length > 0) {
                    selectedText = tmp;
                }
            }
        }

        id webAreaContainsDownVal = [NSNull null];
        if (has_points && snap.webArea) {
            CGRect webFrame = CGRectZero;
            if (sel_ax_copy_frame(snap.webArea, &webFrame)) {
                bool inside = CGRectContainsPoint(webFrame, CGPointMake(down_x, down_y));
                webAreaContainsDownVal = @(inside);
            }
        }

        sel_release_ax_snapshot(&snap);
        if (appEl) CFRelease(appEl);

        NSDictionary *dict = @{
            @"text" : selectedText ?: @"",
            @"role" : role ?: @"",
            @"trusted" : @YES,
            @"focused" : sel_traits_to_dict(snap.focusedTraits),
            @"downHit" : sel_traits_to_dict(snap.downTraits),
            @"upHit" : sel_traits_to_dict(snap.upTraits),
            @"webAreaContainsDown" : webAreaContainsDownVal,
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

static bool sel_pb_is_promised_type(NSPasteboardType t) {
    if (!t || t.length == 0) return true;
    if ([t isEqualToString:@"com.apple.pasteboard.promised-file-url"] ||
        [t isEqualToString:@"com.apple.pasteboard.promised-file-content-type"] ||
        [t isEqualToString:@"com.apple.pasteboard.promised-suggested-file-name"] ||
        [t isEqualToString:@"com.apple.NSFilePromiseItemMetaData"] ||
        [t isEqualToString:@"NSFilesPromisePboardType"]) {
        return true;
    }
    NSString *lower = [t lowercaseString];
    return ([lower containsString:@"promised"] || [lower containsString:@"promise"]);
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
                    @autoreleasepool {
                        NSArray<NSPasteboardType> *types = item.types ?: @[];
                        bool hasCompressedImage = false;
                        for (NSPasteboardType t in types) {
                            if ([t isEqualToString:NSPasteboardTypePNG] ||
                                [t isEqualToString:@"public.jpeg"]) {
                                hasCompressedImage = true;
                                break;
                            }
                        }

                        NSMutableDictionary<NSPasteboardType, NSData *> *entry = [NSMutableDictionary dictionary];
                        for (NSPasteboardType t in types) {
                            @autoreleasepool {
                                // Skip promised/deferred flavors that trigger synchronous cross-process rendering.
                                if (sel_pb_is_promised_type(t)) continue;
                                // Avoid forcing huge uncompressed TIFF/PICT synthesis when PNG/JPEG already exists.
                                if (hasCompressedImage &&
                                    ([t isEqualToString:NSPasteboardTypeTIFF] ||
                                     [t isEqualToString:@"com.apple.pict"])) {
                                    continue;
                                }
                                NSData *d = [item dataForType:t];
                                if (!d) continue;
                                if (d.length > kSelMaxFlavorBytes || d.length > kSelMaxTotalBytes - totalBytes) {
                                    snapshotTooLarge = true;
                                    snapshot = nil;
                                    break;
                                }
                                totalBytes += d.length;
                                entry[t] = [d copy];
                            }
                        }
                        if (snapshotTooLarge) {
                            break;
                        }
                        if (entry.count > 0) {
                            [snapshot addObject:entry];
                        }
                    }
                }
            }
        });

        if (snapshotTooLarge) {
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        if (!sel_post_cmd_c(target_pid)) {
            snapshot = nil;
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        // Poll changeCount directly on the worker thread instead of blocking the main RunLoop.
        bool changed = false;
        int waited = 0;
        const int stepMs = 15;
        while (waited < timeout_ms) {
            usleep((useconds_t)(stepMs * 1000));
            waited += stepMs;
            NSInteger cur = beforeCount;
            @autoreleasepool {
                cur = [NSPasteboard generalPasteboard].changeCount;
            }
            if (cur != beforeCount) {
                changed = true;
                break;
            }
        }

        if (!changed) {
            snapshot = nil;
            if (out_final_change_count) *out_final_change_count = (intptr_t)beforeCount;
            return NULL;
        }

        __block NSString *captured = nil;
        __block NSInteger afterRestoreCount = beforeCount;

        sel_run_on_main_sync(^{
            @autoreleasepool {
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
                snapshot = nil;
                afterRestoreCount = pb.changeCount;
            }
        });

        snapshot = nil;
        if (out_final_change_count) *out_final_change_count = (intptr_t)afterRestoreCount;
        return sel_dup_nsstring_utf8(captured);
    }
}

// ---------------------------------------------------------------------------
// Native macOS AX window preset positioning (replaces spawning osascript)
// ---------------------------------------------------------------------------

static bool sel_compute_preset_rect(
    const char *preset,
    int64_t vx,
    int64_t vy,
    int64_t vw,
    int64_t vh,
    CGRect *outRect
) {
    if (!preset || preset[0] == '\0' || vw <= 0 || vh <= 0) return false;

    int64_t halfW = vw / 2;
    int64_t rightW = vw - halfW;
    int64_t halfH = vh / 2;
    int64_t bottomH = vh - halfH;
    int64_t third1 = vw / 3;
    int64_t third2 = (vw * 2) / 3;

    int64_t x = vx, y = vy, w = vw, h = vh;

    if (strcmp(preset, "left") == 0 || strcmp(preset, "left_half") == 0 || strcmp(preset, "left-half") == 0) {
        w = halfW > 1 ? halfW : 1;
    } else if (strcmp(preset, "right") == 0 || strcmp(preset, "right_half") == 0 || strcmp(preset, "right-half") == 0) {
        x = vx + halfW;
        w = rightW > 1 ? rightW : 1;
    } else if (strcmp(preset, "top") == 0 || strcmp(preset, "top_half") == 0 || strcmp(preset, "top-half") == 0) {
        h = halfH > 1 ? halfH : 1;
    } else if (strcmp(preset, "bottom") == 0 || strcmp(preset, "bottom_half") == 0 || strcmp(preset, "bottom-half") == 0) {
        y = vy + halfH;
        h = bottomH > 1 ? bottomH : 1;
    } else if (strcmp(preset, "top-left") == 0 || strcmp(preset, "top_left") == 0) {
        w = halfW > 1 ? halfW : 1;
        h = halfH > 1 ? halfH : 1;
    } else if (strcmp(preset, "top-right") == 0 || strcmp(preset, "top_right") == 0) {
        x = vx + halfW;
        w = rightW > 1 ? rightW : 1;
        h = halfH > 1 ? halfH : 1;
    } else if (strcmp(preset, "bottom-left") == 0 || strcmp(preset, "bottom_left") == 0) {
        y = vy + halfH;
        w = halfW > 1 ? halfW : 1;
        h = bottomH > 1 ? bottomH : 1;
    } else if (strcmp(preset, "bottom-right") == 0 || strcmp(preset, "bottom_right") == 0) {
        x = vx + halfW;
        y = vy + halfH;
        w = rightW > 1 ? rightW : 1;
        h = bottomH > 1 ? bottomH : 1;
    } else if (strcmp(preset, "maximize") == 0) {
        // full visibleFrame
    } else if (strcmp(preset, "almost_maximize") == 0 || strcmp(preset, "almost-maximize") == 0) {
        w = (vw * 9) / 10;
        if (w < 1) w = 1;
        h = (vh * 9) / 10;
        if (h < 1) h = 1;
        x = vx + (vw - w) / 2;
        y = vy + (vh - h) / 2;
    } else if (strcmp(preset, "center") == 0) {
        w = (vw * 70) / 100;
        if (w < 1) w = 1;
        h = (vh * 75) / 100;
        if (h < 1) h = 1;
        x = vx + (vw - w) / 2;
        y = vy + (vh - h) / 2;
    } else if (strcmp(preset, "left-third") == 0 || strcmp(preset, "left_third") == 0) {
        w = third1 > 1 ? third1 : 1;
    } else if (strcmp(preset, "center-third") == 0 || strcmp(preset, "center_third") == 0) {
        x = vx + third1;
        w = (third2 - third1) > 1 ? (third2 - third1) : 1;
    } else if (strcmp(preset, "right-third") == 0 || strcmp(preset, "right_third") == 0) {
        x = vx + third2;
        w = (vw - third2) > 1 ? (vw - third2) : 1;
    } else if (strcmp(preset, "left-two-thirds") == 0 || strcmp(preset, "left_two_thirds") == 0) {
        w = third2 > 1 ? third2 : 1;
    } else if (strcmp(preset, "right-two-thirds") == 0 || strcmp(preset, "right_two_thirds") == 0) {
        x = vx + third1;
        w = (vw - third1) > 1 ? (vw - third1) : 1;
    } else {
        return false;
    }

    if (outRect) {
        *outRect = CGRectMake((CGFloat)x, (CGFloat)y, (CGFloat)w, (CGFloat)h);
    }
    return true;
}

typedef struct {
    CGRect frameTopLeft;
    CGRect visibleTopLeft;
} SelScreenBounds;

bool doraemon_sel_apply_window_preset(const char *preset) {
    if (!preset || preset[0] == '\0') return false;
    // Validate preset name up front before touching AppKit / AX.
    if (!sel_compute_preset_rect(preset, 0, 0, 1920, 1080, NULL)) return false;
    if (!AXIsProcessTrusted()) return false;

    @autoreleasepool {
        __block pid_t frontPid = 0;
        __block NSUInteger screenCount = 0;
        SelScreenBounds screensBuf[16];
        SelScreenBounds *screensPtr = screensBuf;

        sel_run_on_main_sync(^{
            @autoreleasepool {
                NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
                if (front && !front.isTerminated) {
                    frontPid = front.processIdentifier;
                }
                NSArray<NSScreen *> *screens = [NSScreen screens];
                if (screens.count == 0) return;
                CGFloat primaryH = screens[0].frame.size.height;
                for (NSScreen *sc in screens) {
                    if (screenCount >= 16) break;
                    NSRect f = sc.frame;
                    NSRect vf = sc.visibleFrame;
                    screensPtr[screenCount].frameTopLeft = CGRectMake(
                        f.origin.x,
                        primaryH - (f.origin.y + f.size.height),
                        f.size.width,
                        f.size.height
                    );
                    screensPtr[screenCount].visibleTopLeft = CGRectMake(
                        vf.origin.x,
                        primaryH - (vf.origin.y + vf.size.height),
                        vf.size.width,
                        vf.size.height
                    );
                    screenCount++;
                }
            }
        });

        if (frontPid <= 0 || screenCount == 0) return false;

        static const float kPresetAxTimeoutSec = 0.15f;
        AXUIElementRef appEl = AXUIElementCreateApplication(frontPid);
        if (!appEl) return false;
        AXUIElementSetMessagingTimeout(appEl, kPresetAxTimeoutSec);

        AXUIElementRef winEl = NULL;
        CFTypeRef ref = NULL;
        if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &ref) == kAXErrorSuccess && ref) {
            if (CFGetTypeID(ref) == AXUIElementGetTypeID()) {
                winEl = (AXUIElementRef)ref;
            } else {
                CFRelease(ref);
            }
        }
        if (!winEl) {
            ref = NULL;
            if (AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute, &ref) == kAXErrorSuccess && ref) {
                if (CFGetTypeID(ref) == AXUIElementGetTypeID()) {
                    winEl = (AXUIElementRef)ref;
                } else {
                    CFRelease(ref);
                }
            }
        }
        if (!winEl) {
            ref = NULL;
            if (AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute, &ref) == kAXErrorSuccess && ref) {
                if (CFGetTypeID(ref) == CFArrayGetTypeID() && CFArrayGetCount((CFArrayRef)ref) > 0) {
                    CFTypeRef first = CFArrayGetValueAtIndex((CFArrayRef)ref, 0);
                    if (first && CFGetTypeID(first) == AXUIElementGetTypeID()) {
                        winEl = (AXUIElementRef)CFRetain(first);
                    }
                }
                CFRelease(ref);
            }
        }
        CFRelease(appEl);

        if (!winEl) return false;
        AXUIElementSetMessagingTimeout(winEl, kPresetAxTimeoutSec);

        CGPoint curPos = CGPointZero;
        CGSize curSize = CGSizeZero;
        CFTypeRef posRef = NULL;
        CFTypeRef sizeRef = NULL;
        bool gotPos = (AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute, &posRef) == kAXErrorSuccess &&
                       posRef && CFGetTypeID(posRef) == AXValueGetTypeID() &&
                       AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &curPos));
        bool gotSize = (AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute, &sizeRef) == kAXErrorSuccess &&
                        sizeRef && CFGetTypeID(sizeRef) == AXValueGetTypeID() &&
                        AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &curSize));
        if (posRef) CFRelease(posRef);
        if (sizeRef) CFRelease(sizeRef);

        NSUInteger pickedIdx = 0;
        if (gotPos && gotSize) {
            double cx = (double)curPos.x + (double)curSize.width * 0.5;
            double cy = (double)curPos.y + (double)curSize.height * 0.5;
            for (NSUInteger i = 0; i < screenCount; i++) {
                CGRect f = screensBuf[i].frameTopLeft;
                if (cx >= f.origin.x && cx <= CGRectGetMaxX(f) &&
                    cy >= f.origin.y && cy <= CGRectGetMaxY(f)) {
                    pickedIdx = i;
                    break;
                }
            }
        }

        CGRect vf = screensBuf[pickedIdx].visibleTopLeft;
        int64_t vx = (int64_t)llround((double)vf.origin.x);
        int64_t vy = (int64_t)llround((double)vf.origin.y);
        int64_t vw = (int64_t)llround((double)vf.size.width);
        int64_t vh = (int64_t)llround((double)vf.size.height);

        CGRect target = CGRectZero;
        if (!sel_compute_preset_rect(preset, vx, vy, vw, vh, &target)) {
            CFRelease(winEl);
            return false;
        }

        CGPoint targetPos = target.origin;
        CGSize targetSize = target.size;
        AXValueRef newPosVal = AXValueCreate(kAXValueTypeCGPoint, &targetPos);
        AXValueRef newSizeVal = AXValueCreate(kAXValueTypeCGSize, &targetSize);
        if (!newPosVal || !newSizeVal) {
            if (newPosVal) CFRelease(newPosVal);
            if (newSizeVal) CFRelease(newSizeVal);
            CFRelease(winEl);
            return false;
        }

        AXError errPos1 = AXUIElementSetAttributeValue(winEl, kAXPositionAttribute, newPosVal);
        AXError errSize = AXUIElementSetAttributeValue(winEl, kAXSizeAttribute, newSizeVal);
        AXError errPos2 = AXUIElementSetAttributeValue(winEl, kAXPositionAttribute, newPosVal);

        CFRelease(newPosVal);
        CFRelease(newSizeVal);
        CFRelease(winEl);

        return ((errPos1 == kAXErrorSuccess || errPos2 == kAXErrorSuccess) &&
                errSize == kAXErrorSuccess);
    }
}

// ---------------------------------------------------------------------------
// Passive global mouse selection monitor (PopClip-style trigger + auto-dismiss)
// ---------------------------------------------------------------------------

static id g_mouseMonitor = nil;
static id g_dismissMonitor = nil;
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
            ok = sel_ax_copy_frame(winEl, outRect);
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

static void sel_remove_dismiss_monitor_on_main(void) {
    if (g_dismissMonitor) {
        [NSEvent removeMonitor:g_dismissMonitor];
        g_dismissMonitor = nil;
    }
}

static void sel_install_dismiss_monitor_on_main(void) {
    if (g_dismissMonitor || !g_popupVisible || !g_dismissCb) {
        return;
    }
    NSEventMask dismissMask =
        NSEventMaskRightMouseDown |
        NSEventMaskScrollWheel |
        NSEventMaskKeyDown;
    g_dismissMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:dismissMask handler:^(NSEvent *event) {
        NSEventType type = event.type;
        bool restoreFocus = (type == NSEventTypeScrollWheel && g_popupVisible);
        g_downActive = false;
        atomic_fetch_add(&g_latestDownSeq, 1);
        DoraemonSelDismissFn cb = g_dismissCb;
        if (cb) {
            cb(restoreFocus);
        }
    }];
}

void doraemon_sel_set_popup_frame(double x, double y, double w, double h, bool visible) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_popupVisible = visible;
        g_popupFrame = CGRectMake(x, y, w, h);
        if (visible) {
            sel_install_dismiss_monitor_on_main();
        } else {
            sel_remove_dismiss_monitor_on_main();
        }
    });
}

void doraemon_sel_stop_mouse_monitor(void) {
    atomic_fetch_add(&g_latestDownSeq, 1);
    dispatch_async(dispatch_get_main_queue(), ^{
        sel_remove_dismiss_monitor_on_main();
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
        sel_remove_dismiss_monitor_on_main();
        if (g_mouseMonitor) {
            [NSEvent removeMonitor:g_mouseMonitor];
            g_mouseMonitor = nil;
        }
        g_triggerCb = trigger_cb;
        g_dismissCb = dismiss_cb;
        g_downActive = false;
        if (!trigger_cb) return;

        if (g_popupVisible && g_dismissCb) {
            sel_install_dismiss_monitor_on_main();
        }

        const pid_t selfPid = getpid();
        NSEventMask mask =
            NSEventMaskLeftMouseDown |
            NSEventMaskLeftMouseUp;

        g_mouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent *event) {
            NSEventType type = event.type;
            CGPoint pt = sel_event_top_left_point(event);

            if (type == NSEventTypeLeftMouseDown) {
                if (sel_point_in_popup(pt)) {
                    g_downActive = false;
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }
                if (g_popupVisible && g_dismissCb) {
                    g_dismissCb(false);
                }
                NSEventModifierFlags mods = event.modifierFlags &
                    (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption);
                if (mods != 0) {
                    g_downActive = false;
                    atomic_fetch_add(&g_latestDownSeq, 1);
                    return;
                }
                NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
                pid_t frontPid = front ? front.processIdentifier : 0;
                // Global monitors only observe events targeted at OTHER apps. When our popup
                // (or main window) was just focused, frontmostApplication may still report
                // selfPid on LeftMouseDown before macOS finishes activating the clicked app;
                // keep tracking so LeftMouseUp can validate the newly activated external app.
                uint64_t seq = atomic_fetch_add(&g_latestDownSeq, 1) + 1;
                g_downActive = true;
                g_downX = pt.x;
                g_downY = pt.y;
                g_downTimeSec = [NSDate timeIntervalSinceReferenceDate];
                g_downPid = (frontPid > 0 && frontPid != selfPid) ? (int32_t)frontPid : 0;
                g_downSeq = seq;
                if (g_downPid > 0 && AXIsProcessTrusted()) {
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

                double downX = g_downX;
                double downY = g_downY;
                double upX = pt.x;
                double upY = pt.y;
                int32_t upPid = (int32_t)frontPid;
                int32_t clicks = (int32_t)clickCount;

                if (!isDragSelect || !AXIsProcessTrusted()) {
                    cb(downX, downY, upX, upY, upPid, clicks);
                    return;
                }

                // Ignore window move / resize drags off the main thread so slow AX apps never freeze the UI.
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
                        cb(downX, downY, upX, upY, upPid, clicks);
                    }
                });
            }
        }];
    });
}
