// Authorize a single on-screen disclosure. App and CLI inference do not use this.
#import <LocalAuthentication/LocalAuthentication.h>

bool clipy_authenticate_reveal(void) {
    @autoreleasepool {
        if ([NSThread isMainThread]) return false;
        LAContext *context = [[LAContext alloc] init];
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL allowed = NO;
        [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:@"查看 Clipy Local 已保存的方舟密钥"
            reply:^(BOOL success, NSError *error) {
                (void)error;
                allowed = success;
                dispatch_semaphore_signal(done);
            }];
        long timedOut = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC));
        [context invalidate];
        return timedOut == 0 && allowed;
    }
}
