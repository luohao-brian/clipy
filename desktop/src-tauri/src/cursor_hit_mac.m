#import <AppKit/AppKit.h>

// WindowServer can report full-screen click-through surfaces (e.g. the Dock)
// as opaque. Ask AppKit which window actually takes a mouse down. The cursor
// sampler uses Quartz global points, with the main screen's origin at top left.
static uint32_t windowAt(double x, double y) {
    @try {
        NSScreen *primary = NSScreen.screens.firstObject;
        if (!primary) return 0;
        NSPoint point = NSMakePoint(x, NSMaxY(primary.frame) - y);
        NSInteger number = [NSWindow windowNumberAtPoint:point belowWindowWithWindowNumber:0];
        return number > 0 && number <= UINT32_MAX ? (uint32_t)number : 0;
    } @catch (NSException *exception) {
        return 0;
    }
}

uint32_t clipy_mouse_down_window(double x, double y) {
    if ([NSThread isMainThread]) return windowAt(x, y);
    // The main thread may be joining the tracker at stop. Never wait for it
    // indefinitely. ARC keeps a late result alive, isolated from later clicks.
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block uint32_t result = 0;
    dispatch_async(dispatch_get_main_queue(), ^{
        result = windowAt(x, y);
        dispatch_semaphore_signal(done);
    });
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC))) {
        return 0;
    }
    return result;
}
