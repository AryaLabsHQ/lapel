#import "Input.h"
#import <Carbon/Carbon.h>
#import <unistd.h>

static NSString *ready(NSWindow *window) {
    if (!NSThread.isMainThread || !LapelGuestReady()) return @"guest-not-ready";
    if (!CGPreflightPostEventAccess()) return @"post-disabled";
    if (!NSApp.active || NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != getpid())
        return @"host-not-frontmost";
    if (!window || !window.visible || window.miniaturized) return @"window-not-visible";
    if (window.attachedSheet || NSApp.modalWindow) return @"modal-window";
    if ([NSApp windowWithWindowNumber:window.windowNumber] != window) return @"unexpected-window";
    if (!window.keyWindow || NSApp.keyWindow != window) return @"window-not-key";
    return nil;
}

// Allocate the complete sequence before posting anything. Even a release is
// addressed only to this host, never to the system event stream.
static NSString *post(NSWindow *window, CGEventRef *events, size_t count) {
    NSString *error = ready(window);
    for (size_t i = 0; i < count; i++)
        if (!events[i]) error = @"event-unavailable";
    for (size_t i = 0; i < count; i++) {
        if (!error) CGEventPostToPid(getpid(), events[i]);
        if (events[i]) CFRelease(events[i]);
    }
    return error;
}

// One shortcut per host process. Only the original focused view may consume it.
static int64_t keyTag;
static __weak WKWebView *pendingKeyView;

static WKWebView *focusedView(NSWindow *window) {
    NSResponder *responder = window.firstResponder;
    while (responder && responder != window && ![responder isKindOfClass:WKWebView.class])
        responder = responder.nextResponder;
    if (![responder isKindOfClass:WKWebView.class] || [(WKWebView *)responder window] != window) return nil;
    return (WKWebView *)responder;
}

static CGEventRef keyboard(CGKeyCode code, bool down, CGEventFlags flags) CF_RETURNS_RETAINED {
    CGEventRef event = CGEventCreateKeyboardEvent(NULL, code, down);
    if (event) {
        CGEventSetFlags(event, flags);
        CGEventSetIntegerValueField(event, kCGEventSourceUserData, keyTag);
    }
    return event;
}

NSString *LapelKey(NSWindow *window, NSString *key, NSEventModifierFlags flags) {
    if (keyTag) return @"shortcut-already-posted";
    if (![key.lowercaseString isEqual:@"m"] || flags != (NSEventModifierFlagCommand | NSEventModifierFlagShift))
        return @"unexpected-shortcut";
    NSString *error = ready(window);
    if (error) return error;
    pendingKeyView = focusedView(window);
    if (!pendingKeyView) return @"web-view-not-focused";
    keyTag = (int64_t)arc4random() + 1;
    CGEventFlags command = kCGEventFlagMaskCommand, both = command | kCGEventFlagMaskShift;
    CGEventRef events[] = {
        keyboard(kVK_Command, true, command), keyboard(kVK_Shift, true, both),
        keyboard(kVK_ANSI_M, true, both), keyboard(kVK_ANSI_M, false, both),
        keyboard(kVK_Shift, false, command), keyboard(kVK_Command, false, 0),
    };
    error = post(window, events, sizeof(events) / sizeof(*events));
    if (error) pendingKeyView = nil;
    return error;
}

BOOL LapelConsumeKey(NSEvent *event, NSWindow *window) {
    WKWebView *expected = pendingKeyView;
    pendingKeyView = nil;
    return expected && keyTag && event.type == NSEventTypeKeyDown && !event.isARepeat &&
        event.window == window && event.keyCode == kVK_ANSI_M && event.CGEvent &&
        CGEventGetIntegerValueField(event.CGEvent, kCGEventSourceUserData) == keyTag &&
        (event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask) ==
            (NSEventModifierFlagCommand | NSEventModifierFlagShift) &&
        !ready(window) && focusedView(window) == expected;
}

typedef struct {
    NSPoint point;
    CGPoint quartz;
    NSInteger number;
} PointerTarget;

static NSString *targetFor(WKWebView *view, NSWindow *window, CGPoint client, PointerTarget *target) {
    NSString *error = ready(window);
    if (error) return error;
    if (view.window != window || !isfinite(client.x) || !isfinite(client.y) || view.hiddenOrHasHiddenAncestor ||
        view.pageZoom != 1 || view.magnification != 1 || window.ignoresMouseEvents)
        return @"view-not-targetable";
    NSRect bounds = view.bounds;
    NSPoint local = NSMakePoint(NSMinX(bounds) + client.x,
        view.flipped ? NSMinY(bounds) + client.y : NSMaxY(bounds) - client.y);
    if (!NSPointInRect(local, view.visibleRect)) return @"point-outside-view";
    NSPoint point = [view convertPoint:local toView:nil];
    NSView *content = window.contentView;
    NSView *hit = [content hitTest:[content.superview convertPoint:point fromView:nil]];
    NSPoint screen = [window convertPointToScreen:point];
    if (![hit isDescendantOf:view] || NSScreen.screens.count != 1 ||
        [NSWindow windowNumberAtPoint:screen belowWindowWithWindowNumber:0] != window.windowNumber)
        return @"point-obscured";

    // AppKit screen coordinates start at bottom left. Quartz uses top left.
    target->point = point;
    target->quartz = CGPointMake(screen.x, NSMaxY(NSScreen.screens.firstObject.frame) - screen.y);
    target->number = window.windowNumber;
    return nil;
}

// A PID-directed mouse event can arrive in NSApplication without a window.
// Collect the complete tagged OS pair before handing one AppKit pair to the
// verified fixture window. Never also dispatch the original events.
static int64_t pointerTag;
static void (^receivePointer)(NSEvent *);
static NSUInteger pointerPairs;

NSUInteger LapelPointerPairs(void) {
    return pointerPairs;
}

BOOL LapelRoutePointer(NSEvent *event) {
    if (event.type != NSEventTypeLeftMouseDown && event.type != NSEventTypeLeftMouseUp &&
        event.type != NSEventTypeRightMouseDown && event.type != NSEventTypeRightMouseUp) return NO;
    if (!pointerTag || !event.CGEvent ||
        CGEventGetIntegerValueField(event.CGEvent, kCGEventSourceUserData) != pointerTag) {
        if (!receivePointer) return NO;
        LapelInputBlocked(@"pointer-tag-mismatch");
        return YES;
    }
    void (^receive)(NSEvent *) = receivePointer;
    if (receive) receive(event);
    return YES;
}

static NSString *click(WKWebView *view, CGPoint client, void (^onRightDown)(void)) {
    if (receivePointer) return @"pointer-pending";
    NSWindow *window = view.window;
    PointerTarget target;
    NSString *error = targetFor(view, window, client, &target);
    if (error) return error;
    BOOL right = onRightDown != nil;
    NSEventType down = right ? NSEventTypeRightMouseDown : NSEventTypeLeftMouseDown;
    NSEventType up = right ? NSEventTypeRightMouseUp : NSEventTypeLeftMouseUp;
    int64_t tag = (int64_t)arc4random() + 1;
    pointerTag = tag;
    __block NSEvent *press = nil;
    receivePointer = ^(NSEvent *incoming) {
        if (incoming.type != (press ? up : down) || (incoming.window && incoming.window != window))
            return LapelInputBlocked(@"pointer-sequence-mismatch");
        CGPoint location = CGEventGetLocation(incoming.CGEvent);
        if (!isfinite(location.x) || !isfinite(location.y) || fabs(location.x - target.quartz.x) > 1 ||
            fabs(location.y - target.quartz.y) > 1) return LapelInputBlocked(@"pointer-location-mismatch");
        NSEvent *bound = [NSEvent mouseEventWithType:incoming.type location:target.point modifierFlags:0
            timestamp:incoming.timestamp windowNumber:target.number context:nil eventNumber:incoming.eventNumber
            clickCount:1 pressure:press ? 0 : 1];
        if (!bound || bound.window != window) return LapelInputBlocked(@"pointer-binding-failed");
        if (!press) {
            press = bound;
            return;
        }
        receivePointer = nil;
        PointerTarget live;
        NSString *failure = targetFor(view, window, client, &live);
        if (failure) return LapelInputBlocked(failure);
        if (target.number != live.number || !NSEqualPoints(target.point, live.point) ||
            !CGPointEqualToPoint(target.quartz, live.quartz)) return LapelInputBlocked(@"pointer-target-changed");
        if (onRightDown) onRightDown();
        [window sendEvent:press];
        [window sendEvent:bound];
        pointerPairs++;
    };
    CGMouseButton button = right ? kCGMouseButtonRight : kCGMouseButtonLeft;
    CGEventRef events[] = {
        CGEventCreateMouseEvent(NULL, right ? kCGEventRightMouseDown : kCGEventLeftMouseDown, target.quartz, button),
        CGEventCreateMouseEvent(NULL, right ? kCGEventRightMouseUp : kCGEventLeftMouseUp, target.quartz, button),
    };
    for (size_t i = 0; i < 2; i++) {
        if (!events[i]) continue;
        CGEventSetFlags(events[i], 0);
        CGEventSetIntegerValueField(events[i], kCGEventSourceUserData, tag);
        CGEventSetIntegerValueField(events[i], kCGMouseEventClickState, 1);
        CGEventSetIntegerValueField(events[i], kCGMouseEventWindowUnderMousePointer, window.windowNumber);
        CGEventSetIntegerValueField(events[i], kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent,
                                    window.windowNumber);
    }
    error = post(window, events, 2);
    if (error) { receivePointer = nil; return error; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (receivePointer && pointerTag == tag)
            LapelInputBlocked(press ? @"pointer-release-missing" : @"pointer-event-missing");
    });
    return nil;
}

NSString *LapelClick(WKWebView *view, CGPoint clientPoint) {
    return click(view, clientPoint, nil);
}

static void findItems(NSMenu *menu, NSString *title, NSMutableArray<NSMenuItem *> *matches) {
    for (NSMenuItem *item in menu.itemArray) {
        if (item.hiddenOrHasHiddenAncestor || item.alternate) continue;
        if (item.submenu && item.enabled) findItems(item.submenu, title, matches);
        else if ([item.title isEqual:title]) [matches addObject:item];
    }
}

NSString *LapelMenu(WKWebView *view, CGPoint clientPoint, NSString *title,
                    void (^done)(BOOL found, NSString *error)) {
    if (![title isEqual:@"Copy Page as Markdown"] && ![title isEqual:@"Copy Selection as Markdown"])
        return @"unexpected-menu-title";
    NSWindow *window = view.window;
    NSString *error = ready(window);
    if (error) return error;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    __block BOOL delivered = NO, finished = NO;
    __block NSString *progress = @"right-event-not-received";
    __block id observer = nil;
    __block NSTimer *timeout = nil;
    void (^finish)(BOOL, NSString *) = ^(BOOL found, NSString *failure) {
        if (finished) return;
        finished = YES;
        [timeout invalidate];
        timeout = nil;
        [center removeObserver:observer];
        observer = nil;
        done(found, failure);
    };
    observer = [center addObserverForName:NSMenuDidBeginTrackingNotification object:nil queue:nil
        usingBlock:^(NSNotification *note) {
            NSMenu *menu = note.object;
            if (!delivered || ![menu isKindOfClass:NSMenu.class] || menu == NSApp.mainMenu || menu.supermenu) return;
            progress = @"menu-tracking-not-entered";
            // Act only while AppKit tracks the menu from our own right-click.
            [NSRunLoop.mainRunLoop performInModes:@[NSEventTrackingRunLoopMode] block:^{
                if (finished) return;
                NSMutableArray<NSMenuItem *> *matches = [NSMutableArray array];
                findItems(menu, title, matches);
                NSMenuItem *item = matches.firstObject;
                NSString *failure = ready(window);
                if (!failure && view.window != window) failure = @"menu-window-changed";
                if (!failure && matches.count > 1) failure = @"ambiguous-menu-item";
                if (!failure && item && (!item.enabled || !item.action || item.submenu))
                    failure = @"menu-item-disabled";
                if (!failure && item) [item.menu performActionForItemAtIndex:[item.menu indexOfItem:item]];
                [menu cancelTrackingWithoutAnimation];
                finish(item && !failure, failure);
            }];
        }];
    error = click(view, clientPoint, ^{
        delivered = YES;
        progress = @"menu-not-observed";
    });
    if (error) {
        [center removeObserver:observer];
        observer = nil;
        return error;
    }
    timeout = [NSTimer timerWithTimeInterval:3 repeats:NO block:^(__unused NSTimer *timer) {
        finish(NO, progress);
    }];
    [NSRunLoop.mainRunLoop addTimer:timeout forMode:NSRunLoopCommonModes];
    return nil;
}
