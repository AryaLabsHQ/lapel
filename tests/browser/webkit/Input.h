#import <WebKit/WebKit.h>

// Host.m validates explicit opt-in, VirtualMac, marker, console user and network isolation.
BOOL LapelGuestReady(void);
void LapelInputBlocked(NSString *reason);

// Consume our process-directed pointer events once in GuestApp.sendEvent:.
// Returning YES means the caller must not forward the original event.
BOOL LapelRoutePointer(NSEvent *event);
NSUInteger LapelPointerPairs(void);

// A nil return means posted, not delivered. The host observes delivery in sendEvent:.
NSString *LapelKey(NSWindow *window, NSString *key, NSEventModifierFlags flags);
BOOL LapelConsumeKey(NSEvent *event, NSWindow *window);
NSString *LapelClick(WKWebView *view, CGPoint clientPoint);

// After a successful post, done runs once. A tracked menu without the requested
// item returns (NO, nil). Activation uses NSMenu's programmatic action API.
NSString *LapelMenu(WKWebView *view, CGPoint clientPoint, NSString *title,
                    void (^done)(BOOL found, NSString *error));
