#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#import <pthread.h>

static NSError *LocalError(NSString *message) {
    return [NSError errorWithDomain:@"ClipyLocal" code:1 userInfo:@{NSLocalizedDescriptionKey: message}];
}

static AVAssetImageGenerator *ExactFrameGenerator(AVAsset *asset) {
    AVAssetImageGenerator *generator = [[AVAssetImageGenerator alloc] initWithAsset:asset];
    generator.appliesPreferredTrackTransform = YES;
    generator.maximumSize = CGSizeMake(1920, 1920);
    generator.requestedTimeToleranceBefore = kCMTimeZero;
    generator.requestedTimeToleranceAfter = kCMTimeZero;
    return generator;
}

static NSDictionary *FrameEntry(CGImageRef image, CMTime actual, AVAssetImageGeneratorResult outcome, NSError *failure, NSString *output) {
    if (outcome == AVAssetImageGeneratorSucceeded && image) {
        CGImageDestinationRef dest = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:output], CFSTR("public.jpeg"), 1, NULL);
        BOOL ok = NO;
        if (dest) {
            CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)@{(__bridge id)kCGImageDestinationLossyCompressionQuality: @0.85});
            ok = CGImageDestinationFinalize(dest);
            CFRelease(dest);
        }
        return ok ? @{@"seconds": @(CMTimeGetSeconds(actual))} : @{@"error": @"Could not save local frame."};
    }
    if (outcome == AVAssetImageGeneratorCancelled) return @{@"error": @"Local frame extraction cancelled."};
    // The only failure the caller may skip: AVFoundation tried and could not
    // produce this frame. Cancel, timeout and save errors stay fatal.
    return @{@"error": failure.localizedDescription ?: @"Could not decode local frame.", @"undecodable": @YES};
}

// Nil when `done` fired; otherwise why the wait stopped.
static NSString *WaitForFrames(dispatch_semaphore_t done, NSString *cancel, NSUInteger seconds) {
    for (NSUInteger second = 0; second < seconds; second++) {
        if (cancel && [[NSFileManager defaultManager] fileExistsAtPath:cancel]) return @"Local frame extraction cancelled.";
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0) return nil;
    }
    return @"Local frame extraction timed out. Saved recording files remain on this Mac.";
}

static NSDictionary *RetryFrame(AVAsset *asset, NSDictionary *request, NSString *cancel, NSString **stopped) {
    AVAssetImageGenerator *generator = ExactFrameGenerator(asset);
    CMTime time = CMTimeMakeWithSeconds([request[@"seconds"] doubleValue], 600);
    NSMutableDictionary *slot = [NSMutableDictionary dictionary];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [generator generateCGImagesAsynchronouslyForTimes:@[[NSValue valueWithCMTime:time]] completionHandler:^(CMTime requested, CGImageRef image, CMTime actual, AVAssetImageGeneratorResult outcome, NSError *failure) {
        (void)requested;
        // A handler that fires after the caller gave up must not write a JPEG
        // or touch the result it already returned.
        @synchronized (slot) { if (slot[@"abandoned"]) return; }
        NSDictionary *entry = FrameEntry(image, actual, outcome, failure, request[@"output"]);
        @synchronized (slot) { slot[@"entry"] = entry; }
        dispatch_semaphore_signal(done);
    }];
    *stopped = WaitForFrames(done, cancel, 30);
    @synchronized (slot) {
        if (*stopped) {
            slot[@"abandoned"] = @YES;
            [generator cancelAllCGImageGeneration];
            return @{@"error": *stopped};
        }
        return slot[@"entry"] ?: @{@"error": @"Frame was not generated."};
    }
}

static NSDictionary *Run(NSDictionary *input, NSError **error) {
    NSString *op = input[@"op"];
    // Background while the capture pump owns the machine; user-initiated once
    // the recording has stopped and the popup is showing a spinner for this
    // exact work. Background QoS is confined to the efficiency cores and yields
    // to everything, which turned 25 frame seeks into 84 seconds under load.
    if ([op isEqual:@"background"]) {
        pthread_set_qos_class_self_np(QOS_CLASS_BACKGROUND, 0);
        return @{};
    }
    if ([op isEqual:@"foreground"]) {
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
        return @{};
    }
    // The Mac's first preferred language (`en-US`), for the default
    // transcription model. Reads a preference only.
    if ([op isEqual:@"language"]) {
        NSString *language = [NSLocale preferredLanguages].firstObject;
        if (language.length == 0) language = [NSLocale currentLocale].languageCode;
        return @{@"language": language ?: @""};
    }
    if ([op isEqual:@"trash"]) {
        if (![[NSFileManager defaultManager] trashItemAtURL:[NSURL fileURLWithPath:input[@"directory"]] resultingItemURL:nil error:error]) return nil;
        return @{};
    }
    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:input[@"video"]] options:@{AVURLAssetPreferPreciseDurationAndTimingKey: @YES}];
    if ([op isEqual:@"duration"]) {
        double seconds = CMTimeGetSeconds(asset.duration);
        return @{@"seconds": @(isfinite(seconds) ? MAX(0, seconds) : 0)};
    }
    if ([op isEqual:@"frames"]) {
        // One generator for the whole plan: AVFoundation decodes forward from
        // each keyframe once instead of re-parsing the asset per screenshot.
        NSArray *requests = input[@"frames"];
        if (![requests isKindOfClass:NSArray.class] || requests.count == 0) return @{@"frames": @[]};
        NSString *cancel = input[@"cancel"];
        AVAssetImageGenerator *generator = ExactFrameGenerator(asset);
        NSMutableArray *times = [NSMutableArray arrayWithCapacity:requests.count];
        for (NSDictionary *request in requests) {
            [times addObject:[NSValue valueWithCMTime:CMTimeMakeWithSeconds([request[@"seconds"] doubleValue], 600)]];
        }
        NSDictionary *placeholder = @{@"error": @"Frame was not generated."};
        NSMutableArray *results = [NSMutableArray arrayWithCapacity:requests.count];
        for (NSUInteger i = 0; i < requests.count; i++) [results addObject:placeholder];
        NSMutableIndexSet *undecoded = [NSMutableIndexSet indexSet];
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSUInteger next = 0;
        // Results arrive in request order, one per time, on AVFoundation's queue.
        [generator generateCGImagesAsynchronouslyForTimes:times completionHandler:^(CMTime requested, CGImageRef image, CMTime actual, AVAssetImageGeneratorResult outcome, NSError *failure) {
            (void)requested;
            NSUInteger index;
            @synchronized (results) { index = next++; }
            if (index >= requests.count) return;
            NSDictionary *entry = FrameEntry(image, actual, outcome, failure, requests[index][@"output"]);
            @synchronized (results) {
                results[index] = entry;
                if (outcome == AVAssetImageGeneratorFailed) [undecoded addIndex:index];
            }
            if (index + 1 == requests.count) dispatch_semaphore_signal(done);
        }];
        // Cancel and timeout are reported per slot rather than as an op error,
        // so the frames that did land are still indexed by the caller.
        NSString *stopped = WaitForFrames(done, cancel, 300);
        if (stopped) [generator cancelAllCGImageGeneration];
        NSIndexSet *retry;
        @synchronized (results) {
            if (stopped) {
                for (NSUInteger i = 0; i < results.count; i++) {
                    if ([results[i][@"error"] isEqual:placeholder]) results[i] = @{@"error": stopped};
                }
                return @{@"frames": [results copy]};
            }
            retry = [undecoded copy];
        }
        // A batched request that lands on the frame the previous request just
        // returned (two moments sharing a screenshot time, or two times inside
        // one frame) fails with -11821 "Cannot Decode" on a healthy file. A
        // fresh generator decodes it, so retry those slots on their own.
        __block NSString *retryStopped = nil;
        [retry enumerateIndexesUsingBlock:^(NSUInteger index, BOOL *stop) {
            (void)stop;
            // Once a retry is cancelled or times out, this slot and every one
            // after it report that, so the caller fails instead of skipping.
            if (retryStopped) {
                @synchronized (results) { results[index] = @{@"error": retryStopped}; }
                return;
            }
            for (int attempt = 0; attempt < 2; attempt++) {
                NSString *stopped = nil;
                NSDictionary *entry = RetryFrame(asset, requests[index], cancel, &stopped);
                if (stopped) retryStopped = stopped;
                @synchronized (results) { results[index] = entry; }
                if (stopped || !entry[@"error"]) return;
            }
        }];
        @synchronized (results) { return @{@"frames": [results copy]}; }
    }
    *error = LocalError(@"Unknown local operation.");
    return nil;
}

char *clipy_local_native(const char *json) {
    @autoreleasepool {
        NSError *error = nil;
        NSDictionary *input = [NSJSONSerialization JSONObjectWithData:[[NSString stringWithUTF8String:json] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:&error];
        NSDictionary *result = nil;
        @try {
            result = input ? Run(input, &error) : nil;
        } @catch (NSException *exception) {
            (void)exception;
            error = LocalError(@"Apple local processing failed. Saved recording files remain on this Mac.");
        }
        NSData *data = [NSJSONSerialization dataWithJSONObject:result ?: @{@"error": error.localizedDescription ?: @"Local operation failed.", @"code": @(error.code), @"domain": error.domain ?: @""} options:0 error:nil];
        return strdup([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String);
    }
}
void clipy_local_free(char *value) { free(value); }
