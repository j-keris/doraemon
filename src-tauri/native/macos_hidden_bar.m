#import <Cocoa/Cocoa.h>
#import <dispatch/dispatch.h>
#import <stdbool.h>

typedef void (*DoraHiddenBarCallback)(bool collapsed);

@interface DoraHiddenBarController : NSObject
@property (nonatomic, strong, nullable) NSStatusItem *toggleItem;
@property (nonatomic, strong, nullable) NSStatusItem *separatorItem;
@property (nonatomic) BOOL enabled;
@property (nonatomic) BOOL collapsed;
@property (nonatomic) DoraHiddenBarCallback callback;
@end

static const CGFloat kDoraSeparatorExpandedLen = 14.0;
static const CGFloat kDoraSeparatorCollapsedLen = 10000.0;
static const CGFloat kDoraToggleLen = 20.0;

@implementation DoraHiddenBarController

+ (instancetype)shared {
    static DoraHiddenBarController *inst = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        inst = [[DoraHiddenBarController alloc] init];
    });
    return inst;
}

- (NSImage *)makeSeparatorImage {
    NSSize sz = NSMakeSize(10, 18);
    NSImage *img = [NSImage imageWithSize:sz flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
        [[NSColor blackColor] setFill];
        NSBezierPath *bar = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(4.25, 3.5, 1.5, 11.0) xRadius:0.75 yRadius:0.75];
        [bar fill];
        return YES;
    }];
    [img setTemplate:YES];
    return img;
}

- (NSImage *)makeChevronImage:(BOOL)collapsed {
    NSString *sym = collapsed ? @"chevron.compact.left" : @"chevron.compact.right";
    if (@available(macOS 11.0, *)) {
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

- (void)ensureItemsCreated {
    NSStatusBar *bar = [NSStatusBar systemStatusBar];
    // Create toggle first so default placement puts separator immediately to its left.
    if (!self.toggleItem) {
        NSStatusItem *t = [bar statusItemWithLength:kDoraToggleLen];
        t.autosaveName = @"com.doraemon.toolbox.hiddenbar.toggle";
        t.button.target = self;
        t.button.action = @selector(handleToggleClick:);
        t.button.imagePosition = NSImageOnly;
        self.toggleItem = t;
    }
    if (!self.separatorItem) {
        NSStatusItem *s = [bar statusItemWithLength:kDoraSeparatorExpandedLen];
        s.autosaveName = @"com.doraemon.toolbox.hiddenbar.separator";
        s.button.imagePosition = NSImageOnly;
        s.button.toolTip = @"按住 ⌘ 将要隐藏的菜单栏图标拖到此分隔线左侧";
        self.separatorItem = s;
    }
}

- (void)destroyItems {
    NSStatusBar *bar = [NSStatusBar systemStatusBar];
    if (self.separatorItem) {
        self.separatorItem.length = kDoraSeparatorExpandedLen;
        [bar removeStatusItem:self.separatorItem];
        self.separatorItem = nil;
    }
    if (self.toggleItem) {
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

- (void)refreshAppearanceNotify:(BOOL)notify {
    if (!self.enabled) {
        [self destroyItems];
        return;
    }
    [self ensureItemsCreated];

    BOOL effectiveCollapsed = self.collapsed;
    // Never expand the 10000pt barrier if the user dragged `|` to the right of the toggle button,
    // which would push our own toggle button off-screen.
    if (effectiveCollapsed && ![self isSeparatorSafelyLeftOfToggle]) {
        effectiveCollapsed = NO;
        self.collapsed = NO;
    }

    if (effectiveCollapsed) {
        self.separatorItem.button.image = nil;
        self.separatorItem.button.alphaValue = 0.0;
        self.separatorItem.length = kDoraSeparatorCollapsedLen;
        self.toggleItem.button.image = [self makeChevronImage:YES];
        self.toggleItem.button.toolTip = @"展开已隐藏的菜单栏图标 (Doraemon)";
    } else {
        self.separatorItem.length = kDoraSeparatorExpandedLen;
        self.separatorItem.button.image = [self makeSeparatorImage];
        self.separatorItem.button.alphaValue = 0.72;
        self.toggleItem.button.image = [self makeChevronImage:NO];
        self.toggleItem.button.toolTip = @"收起分隔线左侧的菜单栏图标 (Doraemon)";
    }
    self.toggleItem.visible = YES;
    self.separatorItem.visible = YES;

    if (notify && self.callback) {
        self.callback(effectiveCollapsed);
    }
}

- (void)handleToggleClick:(id)sender {
    (void)sender;
    if (!self.enabled) return;
    self.collapsed = !self.collapsed;
    [self refreshAppearanceNotify:YES];
}

@end

void doraemon_hidden_bar_set_callback(DoraHiddenBarCallback cb) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [DoraHiddenBarController shared].callback = cb;
    });
}

void doraemon_hidden_bar_apply(bool enabled, bool collapsed) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
        ctrl.enabled = enabled ? YES : NO;
        ctrl.collapsed = (enabled && collapsed) ? YES : NO;
        [ctrl refreshAppearanceNotify:NO];
    });
}

void doraemon_hidden_bar_toggle(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DoraHiddenBarController *ctrl = [DoraHiddenBarController shared];
        if (!ctrl.enabled) return;
        ctrl.collapsed = !ctrl.collapsed;
        [ctrl refreshAppearanceNotify:YES];
    });
}
