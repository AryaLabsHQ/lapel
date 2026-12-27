// Guest-only WebKit test of files expanded from the production ZIP.
#import "Input.h"
#import <SystemConfiguration/SystemConfiguration.h>
#import <ifaddrs.h>
#import <net/if.h>
#import <netinet/in.h>
#import <sys/stat.h>
#import <sys/sysctl.h>

#if !__has_feature(objc_arc)
#error "The WebKit host requires -fobjc-arc."
#endif
#ifndef LAPEL_HOST_SOURCE_SHA256
#error "Build with LAPEL_HOST_SOURCE_SHA256 set to the quoted host source digest."
#else
#define HEX_AT(i) (__builtin_strchr("0123456789abcdef", LAPEL_HOST_SOURCE_SHA256[i]) != NULL)
#define HEX8(i) (HEX_AT(i) && HEX_AT(i+1) && HEX_AT(i+2) && HEX_AT(i+3) && \
                 HEX_AT(i+4) && HEX_AT(i+5) && HEX_AT(i+6) && HEX_AT(i+7))
_Static_assert(sizeof(LAPEL_HOST_SOURCE_SHA256) == 65 && __builtin_strlen(LAPEL_HOST_SOURCE_SHA256) == 64 &&
    HEX8(0) && HEX8(8) && HEX8(16) && HEX8(24) && HEX8(32) && HEX8(40) && HEX8(48) && HEX8(56),
    "LAPEL_HOST_SOURCE_SHA256 must contain 64 lowercase hexadecimal characters.");
#undef HEX8
#undef HEX_AT
#endif

static BOOL optedIn;

// Offline guests can retain utun link-local addresses. Require the system's
// network state to be empty as well as checking each assigned address.
static BOOL networkOffline(void) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/scutil"];
    task.arguments = @[@"--nwi"];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    // waitUntilExit pumps the main run loop and can re-enter a partially completed input.
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    task.terminationHandler = ^(__unused NSTask *finished) { dispatch_semaphore_signal(done); };
    if (![task launchAndReturnError:NULL]) return NO;
    NSData *data = [pipe.fileHandleForReading readDataToEndOfFileAndReturnError:NULL];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC))) return NO;
    if (task.terminationStatus || !data) return NO;
    NSString *states = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return [states containsString:@"No IPv4 states found"] && [states containsString:@"No IPv6 states found"];
}

BOOL LapelGuestReady(void) {
#ifndef __arm64__
    return NO;
#endif
    char model[128] = {};
    size_t length = sizeof(model);
    struct stat marker;
    if (!optedIn || !getuid() || getuid() != geteuid() ||
        sysctlbyname("hw.model", model, &length, NULL, 0) || strncmp(model, "VirtualMac", 10) ||
        lstat("/tmp/lapel-safari-test-guest", &marker) || !S_ISREG(marker.st_mode) ||
        marker.st_nlink != 1 || marker.st_uid != getuid() || (marker.st_mode & 0777) != 0600) return NO;
    uid_t uid = 0;
    CFStringRef console = SCDynamicStoreCopyConsoleUser(NULL, &uid, NULL);
    if (!console) return NO;
    CFRelease(console);
    struct ifaddrs *interfaces = NULL;
    if (uid != getuid() || getifaddrs(&interfaces)) return NO;
    BOOL isolated = YES;
    for (struct ifaddrs *i = interfaces; i; i = i->ifa_next) {
        if (!i->ifa_addr || (i->ifa_flags & IFF_LOOPBACK)) continue;
        int family = i->ifa_addr->sa_family;
        if (family == AF_INET6 && !strncmp(i->ifa_name, "utun", 4) && i->ifa_name[4] &&
            strspn(i->ifa_name + 4, "0123456789") == strlen(i->ifa_name + 4)) {
            struct in6_addr ip = ((struct sockaddr_in6 *)i->ifa_addr)->sin6_addr;
            if (ip.s6_addr[0] == 0xfe && ip.s6_addr[1] == 0x80) continue;
        }
        if (family == AF_INET || family == AF_INET6) isolated = NO;
    }
    freeifaddrs(interfaces);
    return isolated && networkOffline();
}

static NSMutableDictionary *report;
static void finish(NSString *status, NSString *reason) __attribute__((noreturn));
static void finish(NSString *status, NSString *reason) {
    report[@"status"] = status;
    report[@"reason"] = reason;
    report[@"pointerPairs"] = @(LapelPointerPairs());
    NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingSortedKeys error:NULL];
    if (!json) exit(70);
    fwrite(json.bytes, 1, json.length, stdout);
    putchar('\n');
    exit([status isEqual:@"observed"] ? 0 : [status isEqual:@"blocked"] ? 2 : 1);
}

void LapelInputBlocked(NSString *reason) {
    finish(@"blocked", reason);
}

static NSURL *fixtureURL(NSString *arg) {
    NSURL *url = [NSURL URLWithString:arg];
    if (![url.scheme isEqual:@"http"] || ![url.host isEqual:@"127.0.0.1"] ||
        !url.port || url.user || url.password) finish(@"blocked", @"fixture-url");
    return url;
}

typedef NS_ENUM(int, Phase) {
    Loading, Baseline, AwaitKey, AwaitMenu, AwaitPopup, AwaitPicker, AwaitClick,
    AwaitPreview, AwaitRestore, AwaitCopy, Control
};

@interface Host : NSObject <NSApplicationDelegate, WKWebExtensionControllerDelegate,
        WKWebExtensionWindow, WKWebExtensionTab, WKNavigationDelegate, WKScriptMessageHandler>
@property NSString *flow, *expected;
@property NSURL *directory, *url, *next;
@property NSWindow *window;
@property WKWebView *page, *popup;
@property NSPanel *panel;
@property WKWebExtensionAction *action;
@property WKWebExtensionController *controller;
@property WKWebExtensionContext *context;
@property WKWebExtensionCommand *command;
@property Phase phase;
@property NSInteger baseline;
@property NSTimeInterval started;
- (BOOL)handleKey:(NSEvent *)event;
@end

@interface GuestApp : NSApplication
@end
@implementation GuestApp
- (void)sendEvent:(NSEvent *)event {
    // The host binds its process-directed, tagged pointer pairs to its own window.
    if (LapelRoutePointer(event)) return;
    if (event.type == NSEventTypeKeyDown && [(Host *)self.delegate handleKey:event]) return;
    [super sendEvent:event];
}
@end

// No script evaluation during the trial. The isolated observer only reads the DOM.
// The fixture owns text selection. Routed clicks must hit the exact document.
static void observe(WKWebViewConfiguration *config, Host *host, NSString *script) {
    WKContentWorld *world = [WKContentWorld worldWithName:@"LapelObservation"];
    [config.userContentController addScriptMessageHandler:host contentWorld:world name:@"observe"];
    NSString *source = [NSString stringWithFormat:
        @"(()=>{let clicked=false;addEventListener('click',e=>{if(e.isTrusted)clicked=true},true);"
         "function point(el,rect=el?.getBoundingClientRect()){if(!rect||!rect.width||!rect.height)return null;"
         "const x=rect.x+rect.width/2,y=rect.y+rect.height/2;"
         "return el.contains(el.ownerDocument.elementFromPoint(x,y))?{x,y}:null}"
         "setInterval(()=>{const send=o=>webkit.messageHandlers.observe.postMessage(o);%@},100)})()", script];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:source
        injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:YES inContentWorld:world]];
}

@implementation Host
- (NSArray *)webExtensionController:(WKWebExtensionController *)c openWindowsForExtensionContext:(WKWebExtensionContext *)ctx { return @[self]; }
- (id<WKWebExtensionWindow>)webExtensionController:(WKWebExtensionController *)c focusedWindowForExtensionContext:(WKWebExtensionContext *)ctx { return self; }
- (NSArray *)tabsForWebExtensionContext:(WKWebExtensionContext *)ctx { return @[self]; }
- (id<WKWebExtensionTab>)activeTabForWebExtensionContext:(WKWebExtensionContext *)ctx { return self; }
- (BOOL)isPrivateForWebExtensionContext:(WKWebExtensionContext *)ctx { return YES; }
- (id<WKWebExtensionWindow>)windowForWebExtensionContext:(WKWebExtensionContext *)ctx { return self; }
- (WKWebView *)webViewForWebExtensionContext:(WKWebExtensionContext *)ctx { return self.page; }
- (BOOL)shouldGrantPermissionsOnUserGestureForWebExtensionContext:(WKWebExtensionContext *)ctx {
    return ctx == self.context && [self.page.URL isEqual:self.url];
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    WKWebsiteDataStore *store = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebViewConfiguration *base = [WKWebViewConfiguration new];
    base.websiteDataStore = store;
    observe(base, self,
        @"if(location.pathname!='/popup.html')return;"
         "const button=id=>point(document.querySelector('#'+id+' button:not([disabled]):not([aria-disabled=true])'));"
         "send({clicked,focused:document.hasFocus(),visible:document.visibilityState==='visible',"
         "convert:button('convert'),pick:button('pick'),"
         "title:document.querySelector('.clip h2')?.textContent ?? '',"
         "preview:document.querySelector('pre')?.textContent ?? ''});");
    WKWebExtensionControllerConfiguration *config = WKWebExtensionControllerConfiguration.nonPersistentConfiguration;
    config.defaultWebsiteDataStore = store;
    config.webViewConfiguration = base;
    self.controller = [[WKWebExtensionController alloc] initWithConfiguration:config];
    self.controller.delegate = self;
    WKWebViewConfiguration *tab = [WKWebViewConfiguration new];
    tab.websiteDataStore = store;
    tab.webExtensionController = self.controller;
    observe(tab, self,
        @"const q=s=>document.querySelector(s),frame=q('#notes'),doc=frame?frame.contentDocument:document;"
         "if(!doc)return;const p=doc.querySelector('p'),s=doc.getSelection();"
         "const selected=!!p&&!!s&&!s.isCollapsed&&s.containsNode(p,true);"
         "const target=point(p,selected?s.getRangeAt(0).getClientRects()[0]:undefined);"
         "if(frame&&target){const r=frame.getBoundingClientRect();target.x+=r.x+frame.clientLeft;"
         "target.y+=r.y+frame.clientTop;if(document.elementFromPoint(target.x,target.y)!==frame)return}"
         "send({url:location.href,focused:document.hasFocus(),active:navigator.userActivation.isActive,"
         "heading:point(q('h2')),label:point(q('#label')),picker:!!q('[data-markdown-it=picker]'),"
         "frame:!!frame,selected,target,clicked});");
    NSRect bounds = NSMakeRect(0, 0, 800, 550);
    self.page = [[WKWebView alloc] initWithFrame:bounds configuration:tab];
    self.page.navigationDelegate = self;
    self.window = [[NSWindow alloc] initWithContentRect:bounds styleMask:NSWindowStyleMaskTitled
                                                backing:NSBackingStoreBuffered defer:NO];
    self.window.contentView = self.page;
    [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [self.window makeFirstResponder:self.page];
    [NSApp activateIgnoringOtherApps:YES];
    self.baseline = NSPasteboard.generalPasteboard.changeCount;
    [self.page loadRequest:[NSURLRequest requestWithURL:self.url]];
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (self.phase != Loading || ![view.URL isEqual:self.url]) finish(@"failed", @"unexpected-navigation");
    if (self.context) {
        [self.controller didChangeTabProperties:WKWebExtensionTabChangedPropertiesURL forTab:self];
        report[@"navigated"] = @YES;
        self.phase = Baseline;
        return;
    }
    [WKWebExtension extensionWithResourceBaseURL:self.directory completionHandler:^(WKWebExtension *ext, NSError *error) {
        if (!ext || error || ext.errors.count) finish(@"failed", @"extension-load");
        NSSet *allowed = [NSSet setWithArray:@[@"activeTab", @"scripting", @"contextMenus", @"storage", @"clipboardWrite"]];
        if (![ext.manifest[@"name"] isEqual:@"Markdown It"] || ![ext.requestedPermissions isEqual:allowed] ||
            ext.manifest[@"host_permissions"] || ext.manifest[@"content_scripts"] ||
            ext.allRequestedMatchPatterns.count || ext.optionalPermissions.count || ext.optionalPermissionMatchPatterns.count)
            finish(@"failed", @"unexpected-manifest");
        self.context = [WKWebExtensionContext contextForExtension:ext];
        self.context.hasAccessToPrivateData = YES; // Only this fresh, in-memory store.
        for (NSString *permission in allowed)
            [self.context setPermissionStatus:WKWebExtensionContextPermissionStatusGrantedExplicitly forPermission:permission];
        NSError *loadError = nil;
        if (![self.controller loadExtensionContext:self.context error:&loadError]) finish(@"failed", @"context-load");
        for (WKWebExtensionCommand *command in self.context.commands)
            if ([command.identifier isEqual:@"copy-as-markdown"]) self.command = command;
        [self.context loadBackgroundContentWithCompletionHandler:^(NSError *backgroundError) {
            if (backgroundError || self.context.errors.count || ![self.context.currentPermissions isEqual:allowed])
                finish(@"failed", @"background-load");
            self.phase = Baseline;
        }];
    }];
}

- (void)webExtensionController:(WKWebExtensionController *)controller presentPopupForAction:(WKWebExtensionAction *)action
          forExtensionContext:(WKWebExtensionContext *)context completionHandler:(void (^)(NSError *))done {
    if (context != self.context || (self.phase != AwaitPopup && self.phase != AwaitRestore))
        finish(@"failed", @"unexpected-popup");
    report[@"trigger"] = @"action";
    // AppKit can keep the page key while a popover is visible. Host the real
    // action view in a dedicated, focusable panel with explicit dismissal.
    if (self.panel || !action.presentsPopup || !NSApp.active || !self.window.keyWindow)
        finish(@"blocked", @"popup-parent-not-key");
    self.action = action;
    self.popup = action.popupWebView;
    if (!self.popup || self.popup.window) finish(@"blocked", @"popup-view-unavailable");
    self.panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 400, 480)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    self.panel.releasedWhenClosed = NO;
    self.panel.becomesKeyOnlyIfNeeded = NO;
    self.panel.contentView = self.popup;
    [self.panel center];
    [self.panel makeKeyAndOrderFront:nil];
    [self.panel makeFirstResponder:self.popup];
    self.started = NSProcessInfo.processInfo.systemUptime;
    done(nil);
}

- (void)dismissPanel {
    if (!NSApp.active || NSApp.keyWindow != self.panel) finish(@"blocked", @"popup-lost-focus");
    [self.panel close];
    [self.action closePopup];
    self.panel = nil;
    self.action = nil;
    self.popup = nil;
    [self.window makeKeyAndOrderFront:nil];
    [self.window makeFirstResponder:self.page];
}

- (BOOL)handleKey:(NSEvent *)event {
    if (self.phase != AwaitKey) return NO;
    if (event.isARepeat || event.window != self.window || !self.window.keyWindow || !NSApp.active ||
        !LapelConsumeKey(event, self.window)) finish(@"blocked", @"unexpected-key-event");
    WKWebExtensionCommand *match = [self.context commandForEvent:event];
    if (![match.identifier isEqual:self.command.identifier]) finish(@"failed", @"key-command-mismatch");
    self.phase = AwaitCopy;
    if (![self.context performCommandForEvent:event]) finish(@"failed", @"key-not-consumed");
    report[@"trigger"] = @"key";
    report[@"keyHandled"] = @YES;
    return YES;
}

static CGPoint point(NSDictionary *position) {
    return CGPointMake([position[@"x"] doubleValue], [position[@"y"] doubleValue]);
}

- (void)navigate {
    self.phase = Loading;
    self.url = self.next;
    self.next = nil;
    [self.page loadRequest:[NSURLRequest requestWithURL:self.url]];
}

- (void)trigger:(NSDictionary *)page {
    BOOL restore = [self.flow isEqual:@"popup"] && !self.next;
    if (!restore) {
        report[@"accessBefore"] = @([self.context hasAccessToURL:self.url inTab:self]);
        if ([page[@"active"] boolValue] || [report[@"accessBefore"] boolValue] ||
            NSPasteboard.generalPasteboard.changeCount != self.baseline) finish(@"failed", @"unclean-baseline");
    }
    self.started = NSProcessInfo.processInfo.systemUptime;
    NSString *error = nil;
    if ([self.flow isEqual:@"control"]) {
        self.phase = Control;
    } else if ([self.flow isEqual:@"shortcut"]) {
        if (!self.command.activationKey) finish(@"blocked", @"missing-shortcut");
        self.phase = AwaitKey;
        error = LapelKey(self.window, self.command.activationKey, self.command.modifierFlags);
    } else if ([self.flow isEqual:@"popup"] || [self.flow isEqual:@"picker"]) {
        self.phase = restore ? AwaitRestore : AwaitPopup;
        [self.context performActionForTab:self];
    } else if (self.next) {
        [self navigate];
    } else {
        BOOL selection = [self.flow hasSuffix:@"selection"];
        id target = page[[self.flow isEqual:@"page"] ? @"heading" : @"target"];
        if ([page[@"frame"] boolValue] != [self.flow hasPrefix:@"frame"] ||
            [page[@"selected"] boolValue] != selection || ![target isKindOfClass:NSDictionary.class])
            finish(@"failed", @"menu-fixture");
        NSString *title = selection ? @"Copy Selection as Markdown" : @"Copy Page as Markdown";
        self.phase = AwaitMenu;
        error = LapelMenu(self.page, point(target), title, ^(BOOL found, NSString *issue) {
            BOOL invalidItem = [issue isEqual:@"menu-item-disabled"] || [issue isEqual:@"ambiguous-menu-item"];
            if (issue && !invalidItem) finish(@"blocked", issue);
            report[@"trigger"] = @"menu";
            if (invalidItem) finish(@"failed", issue);
            report[@"menuFound"] = @(found);
            if (!found && [self.flow hasPrefix:@"frame"]) finish(@"blocked", @"subframe-menu-absent");
            if (!found) finish(@"failed", @"menu-absent");
            self.phase = AwaitCopy;
        });
    }
    if (error) finish(@"blocked", error);
}

- (NSString *)popupIssue:(NSDictionary *)state {
    NSWindow *window = self.popup.window;
    if (window != self.panel || !window.visible) return @"popup-not-visible";
    if (!NSApp.active) return @"popup-app-inactive";
    if (!window.canBecomeKeyWindow) return @"popup-cannot-be-key";
    if (!window.keyWindow || NSApp.keyWindow != window) return @"popup-not-key";
    if (self.popup.hiddenOrHasHiddenAncestor || NSIsEmptyRect(self.popup.visibleRect) || ![state[@"visible"] boolValue])
        return @"popup-view-hidden";
    if (![state[@"focused"] boolValue]) return @"popup-view-unfocused";
    return nil;
}

- (void)observePopup:(NSDictionary *)state {
    if (self.phase != AwaitPopup && self.phase != AwaitPreview && self.phase != AwaitRestore) return;
    NSString *issue = [self popupIssue:state];
    if (issue) {
        if (NSProcessInfo.processInfo.systemUptime - self.started > 2) finish(@"blocked", issue);
        return;
    }
    if (self.phase == AwaitPopup) {
        BOOL pick = [self.flow isEqual:@"picker"];
        id button = state[pick ? @"pick" : @"convert"];
        if (![button isKindOfClass:NSDictionary.class]) return;
        self.phase = pick ? AwaitPicker : AwaitPreview;
        NSString *error = LapelClick(self.popup, point(button));
        if (error) finish(@"blocked", error);
    } else if ([state[@"title"] isEqual:@"Journal"] && [state[@"preview"] containsString:self.expected]) {
        if (self.phase == AwaitPreview && [state[@"clicked"] boolValue]) {
            report[@"previewMatched"] = @YES;
            [self dismissPanel];
            self.phase = AwaitCopy;
        } else if (self.phase == AwaitRestore && ![state[@"clicked"] boolValue]) {
            report[@"restored"] = @YES;
            [self dismissPanel];
            self.phase = AwaitCopy;
        }
    }
}

- (void)observePage:(NSDictionary *)state {
    if (self.phase == Loading || ![state[@"url"] isEqual:self.url.absoluteString]) return;
    if (![self.page.URL isEqual:self.url] || self.context.errors.count) finish(@"failed", @"page-state");
    if (self.context.currentPermissionMatchPatterns.count || [self.context hasAccessToURL:self.url])
        finish(@"failed", @"host-grant");
    BOOL focused = self.window.isKeyWindow && NSApp.isActive && [state[@"focused"] boolValue];
    if (self.phase == Baseline) {
        if (focused) [self trigger:state];
        return;
    }
    BOOL access = [self.context hasAccessToURL:self.url inTab:self];
    if (access) report[@"accessAfter"] = @YES;
    if (self.phase == AwaitPicker && [state[@"picker"] boolValue]) {
        report[@"pickerAttached"] = @YES;
        if (self.panel) {
            [self dismissPanel];
            return;
        }
        if (!focused) return;
        if (![state[@"label"] isKindOfClass:NSDictionary.class]) finish(@"failed", @"label-missing");
        self.phase = AwaitClick;
        NSString *error = LapelClick(self.page, point(state[@"label"]));
        if (error) finish(@"blocked", error);
        return;
    }
    if (self.phase == AwaitClick && [state[@"clicked"] boolValue] && ![state[@"picker"] boolValue]) {
        report[@"pickerRemoved"] = @YES;
        report[@"labelRemains"] = @([state[@"label"] isKindOfClass:NSDictionary.class]);
        self.phase = AwaitCopy;
    }
    if (self.phase != AwaitCopy && self.phase != Control) return;
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    BOOL changed = board.changeCount != self.baseline;
    report[@"clipboardChanged"] = @(changed);
    if (self.phase == Control) {
        if (changed || access || !focused) finish(@"failed", @"control-contaminated");
        if (NSProcessInfo.processInfo.systemUptime - self.started >= 1) finish(@"observed", @"ok");
        return;
    }
    if (!changed || ![report[@"accessAfter"] boolValue]) return;
    if (!LapelGuestReady()) finish(@"blocked", @"guest-required");
    NSString *text = [board stringForType:NSPasteboardTypeString];
    BOOL exact = [self.flow isEqual:@"picker"] || [self.flow hasSuffix:@"selection"];
    BOOL matched = exact ? [text isEqual:self.expected] : [text containsString:self.expected];
    report[@"clipboardMatched"] = @(matched);
    if (self.next) [self navigate];
    else finish(@"observed", @"ok");
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!message.frameInfo.isMainFrame || ![message.body isKindOfClass:NSDictionary.class]) return;
    if (message.webView == self.page) [self observePage:message.body];
    else if (self.popup && message.webView == self.popup) [self observePopup:message.body];
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        alarm(35);
        NSString *flow = argc >= 4 ? @(argv[3]) : @"";
        NSDictionary *triggers = @{@"control": @"none", @"shortcut": @"key", @"popup": @"action",
            @"picker": @"action", @"page": @"menu", @"selection": @"menu", @"frame": @"menu", @"frame-selection": @"menu"};
        report = [@{@"flow": flow, @"engine": @"WKWebExtensionController", @"safariCredit": @NO,
            @"webkit": [[NSBundle bundleForClass:WKWebView.class] objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"unknown",
            @"hostSourceSha256": @(LAPEL_HOST_SOURCE_SHA256), @"trigger": @"none",
            @"accessBefore": @NO, @"accessAfter": @NO,
            @"clipboardChanged": @NO, @"clipboardMatched": @NO} mutableCopy];
        BOOL twoPages = [flow isEqual:@"popup"] || [flow isEqual:@"page"];
        optedIn = argc == (twoPages ? 7 : 6) && !strcmp(argv[1], "--isolated-guest") && triggers[flow];
        if (!LapelGuestReady()) finish(@"blocked", @"guest-required");
        Host *host = [Host new];
        host.flow = flow;
        host.directory = [NSURL fileURLWithPath:@(argv[2]) isDirectory:YES].URLByResolvingSymlinksInPath;
        host.expected = @(argv[4]);
        host.url = fixtureURL(@(argv[5]));
        if (twoPages) host.next = fixtureURL(@(argv[6]));
        if ([host.url isEqual:host.next] || (!host.expected.length && ![flow isEqual:@"control"]))
            finish(@"failed", @"fixture-arguments");
        if ([flow isEqual:@"shortcut"]) report[@"keyHandled"] = @NO;
        if ([triggers[flow] isEqual:@"menu"]) report[@"menuFound"] = @NO;
        if (twoPages) report[@"navigated"] = @NO;
        if ([flow isEqual:@"popup"]) [report addEntriesFromDictionary:@{@"previewMatched": @NO, @"restored": @NO}];
        if ([flow isEqual:@"picker"]) [report addEntriesFromDictionary:@{@"pickerAttached": @NO, @"pickerRemoved": @NO, @"labelRemains": @NO}];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 25 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            finish(@"failed", [NSString stringWithFormat:@"timeout-%d", host.phase]);
        });
        [GuestApp sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSApp.delegate = host;
        [NSApp run];
        finish(@"failed", @"unexpected-exit");
    }
}
