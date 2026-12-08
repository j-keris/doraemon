#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>
#import <stdlib.h>
#import <string.h>

@interface DoraOcrBlock : NSObject
@property (nonatomic, copy) NSString *text;
@property (nonatomic) double x;
@property (nonatomic) double y;
@property (nonatomic) double width;
@property (nonatomic) double height;
@end

@implementation DoraOcrBlock
- (double)bottom { return self.y + self.height; }
- (double)centerY { return self.y + self.height * 0.5; }
@end

@interface DoraOcrLineGroup : NSObject
@property (nonatomic, strong) NSMutableArray<DoraOcrBlock *> *blocks;
@property (nonatomic) double top;
@property (nonatomic) double bottom;
@property (nonatomic) double centerYSum;
@property (nonatomic) double heightSum;
@end

@implementation DoraOcrLineGroup
- (instancetype)initWithBlock:(DoraOcrBlock *)b {
    if ((self = [super init])) {
        _blocks = [NSMutableArray arrayWithObject:b];
        _top = b.y;
        _bottom = [b bottom];
        _centerYSum = [b centerY];
        _heightSum = b.height;
    }
    return self;
}
- (double)avgCenterY { return self.centerYSum / (double)self.blocks.count; }
- (double)avgHeight { return self.heightSum / (double)self.blocks.count; }
- (double)minX {
    double m = DBL_MAX;
    for (DoraOcrBlock *b in self.blocks) {
        if (b.x < m) m = b.x;
    }
    return m == DBL_MAX ? 0.0 : m;
}
- (void)addBlock:(DoraOcrBlock *)b {
    [self.blocks addObject:b];
    if (b.y < self.top) self.top = b.y;
    double bb = [b bottom];
    if (bb > self.bottom) self.bottom = bb;
    self.centerYSum += [b centerY];
    self.heightSum += b.height;
}
@end

static NSArray<NSString *> *layoutReadingOrder(NSArray<DoraOcrBlock *> *rawBlocks) {
    if (rawBlocks.count == 0) return @[];

    NSArray<DoraOcrBlock *> *sorted = [rawBlocks sortedArrayUsingComparator:^NSComparisonResult(DoraOcrBlock *a, DoraOcrBlock *b) {
        double dcy = [a centerY] - [b centerY];
        if (fabs(dcy) > 1e-6) return dcy < 0 ? NSOrderedAscending : NSOrderedDescending;
        double dy = a.y - b.y;
        if (fabs(dy) > 1e-6) return dy < 0 ? NSOrderedAscending : NSOrderedDescending;
        double dx = a.x - b.x;
        if (fabs(dx) > 1e-6) return dx < 0 ? NSOrderedAscending : NSOrderedDescending;
        return NSOrderedSame;
    }];

    NSMutableArray<DoraOcrLineGroup *> *lines = [NSMutableArray array];
    for (DoraOcrBlock *block in sorted) {
        NSInteger bestIdx = -1;
        double bestDist = DBL_MAX;
        for (NSUInteger i = 0; i < lines.count; i++) {
            DoraOcrLineGroup *line = lines[i];
            double overlap = fmin(line.bottom, [block bottom]) - fmax(line.top, block.y);
            double minH = fmax(1e-6, fmin([line avgHeight], block.height));
            double maxH = fmax(1e-6, fmax([line avgHeight], block.height));
            double dist = fabs([line avgCenterY] - [block centerY]);
            if (overlap >= 0.45 * minH && dist <= 0.65 * maxH && dist < bestDist) {
                bestDist = dist;
                bestIdx = (NSInteger)i;
            }
        }
        if (bestIdx >= 0) {
            [lines[(NSUInteger)bestIdx] addBlock:block];
        } else {
            [lines addObject:[[DoraOcrLineGroup alloc] initWithBlock:block]];
        }
    }

    [lines sortUsingComparator:^NSComparisonResult(DoraOcrLineGroup *a, DoraOcrLineGroup *b) {
        double dcy = [a avgCenterY] - [b avgCenterY];
        if (fabs(dcy) > 1e-6) return dcy < 0 ? NSOrderedAscending : NSOrderedDescending;
        double dt = a.top - b.top;
        if (fabs(dt) > 1e-6) return dt < 0 ? NSOrderedAscending : NSOrderedDescending;
        double dx = [a minX] - [b minX];
        if (fabs(dx) > 1e-6) return dx < 0 ? NSOrderedAscending : NSOrderedDescending;
        return NSOrderedSame;
    }];

    NSMutableArray<NSString *> *out = [NSMutableArray arrayWithCapacity:lines.count];
    for (DoraOcrLineGroup *line in lines) {
        [line.blocks sortUsingComparator:^NSComparisonResult(DoraOcrBlock *a, DoraOcrBlock *b) {
            double dx = a.x - b.x;
            if (fabs(dx) > 1e-6) return dx < 0 ? NSOrderedAscending : NSOrderedDescending;
            double dy = a.y - b.y;
            if (fabs(dy) > 1e-6) return dy < 0 ? NSOrderedAscending : NSOrderedDescending;
            return NSOrderedSame;
        }];
        NSMutableArray<NSString *> *parts = [NSMutableArray arrayWithCapacity:line.blocks.count];
        for (DoraOcrBlock *b in line.blocks) {
            [parts addObject:b.text];
        }
        [out addObject:[parts componentsJoinedByString:@" "]];
    }
    return out;
}

static NSSet<NSString *> *dora_ocr_supported_languages(VNRecognizeTextRequest *request) {
    static NSSet<NSString *> *cached = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        if (@available(macOS 12.0, *)) {
            NSArray<NSString *> *supported = [request supportedRecognitionLanguagesAndReturnError:nil];
            if (supported.count > 0) {
                cached = [NSSet setWithArray:supported];
            }
        }
    });
    return cached;
}

static char *encodeJson(NSDictionary *dict) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (!data || err) {
        return strdup("{\"ok\":false,\"error\":\"json-encode-failed\",\"lines\":[]}");
    }
    char *buf = (char *)malloc(data.length + 1);
    if (!buf) return NULL;
    memcpy(buf, data.bytes, data.length);
    buf[data.length] = '\0';
    return buf;
}

char *doraemon_macos_vision_ocr(const char *image_path_utf8, const char *languages_csv_utf8) {
    @autoreleasepool {
        if (!image_path_utf8 || image_path_utf8[0] == '\0') {
            return encodeJson(@{@"ok": @NO, @"error": @"missing-image-path", @"lines": @[]});
        }
        NSString *path = [NSString stringWithUTF8String:image_path_utf8];
        if (!path || ![[NSFileManager defaultManager] isReadableFileAtPath:path]) {
            return encodeJson(@{@"ok": @NO, @"error": @"unreadable-image-file", @"lines": @[]});
        }

        NSURL *url = [NSURL fileURLWithPath:path];
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
        if (!source) {
            return encodeJson(@{@"ok": @NO, @"error": @"failed-to-open-image", @"lines": @[]});
        }

        NSDictionary *decodeOpts = @{
            (__bridge id)kCGImageSourceShouldCache : @NO,
        };
        CGImageRef cgImage = CGImageSourceCreateImageAtIndex(
            source,
            0,
            (__bridge CFDictionaryRef)decodeOpts
        );
        if (!cgImage || CGImageGetWidth(cgImage) == 0 || CGImageGetHeight(cgImage) == 0) {
            if (cgImage) CGImageRelease(cgImage);
            CFRelease(source);
            return encodeJson(@{@"ok": @NO, @"error": @"failed-to-decode-image", @"lines": @[]});
        }

        CGImagePropertyOrientation orientation = kCGImagePropertyOrientationUp;
        CFDictionaryRef props = CGImageSourceCopyPropertiesAtIndex(source, 0, NULL);
        if (props) {
            CFNumberRef orientNum = CFDictionaryGetValue(props, kCGImagePropertyOrientation);
            if (orientNum) {
                uint32_t rawOrient = 0;
                if (CFNumberGetValue(orientNum, kCFNumberSInt32Type, &rawOrient) && rawOrient >= 1 && rawOrient <= 8) {
                    orientation = (CGImagePropertyOrientation)rawOrient;
                }
            }
            CFRelease(props);
        }
        CFRelease(source);

        NSMutableArray<NSString *> *languages = [NSMutableArray array];
        if (languages_csv_utf8 && languages_csv_utf8[0] != '\0') {
            NSString *csv = [NSString stringWithUTF8String:languages_csv_utf8];
            for (NSString *part in [csv componentsSeparatedByString:@","]) {
                NSString *trimmed = [part stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                if (trimmed.length > 0) [languages addObject:trimmed];
            }
        }
        if (languages.count == 0) {
            [languages addObjectsFromArray:@[@"zh-Hans", @"zh-Hant", @"en-US"]];
        }

        NSMutableArray<DoraOcrBlock *> *captured = [NSMutableArray array];
        __block NSError *recError = nil;
        BOOL ok = NO;
        NSError *performError = nil;

        @autoreleasepool {
            VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] initWithCompletionHandler:^(VNRequest *req, NSError *err) {
                if (err) {
                    recError = err;
                    return;
                }
                for (VNRecognizedTextObservation *item in req.results) {
                    if (![item isKindOfClass:[VNRecognizedTextObservation class]]) continue;
                    VNRecognizedText *top = [[item topCandidates:1] firstObject];
                    if (!top) continue;
                    NSString *text = [top.string stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                    if (text.length == 0) continue;
                    CGRect bb = item.boundingBox;
                    double x = fmax(0.0, fmin(1.0, (double)bb.origin.x));
                    double y = fmax(0.0, fmin(1.0, (double)(1.0 - bb.origin.y - bb.size.height)));
                    double w = fmax(0.0, fmin(1.0 - x, (double)bb.size.width));
                    double h = fmax(0.0, fmin(1.0 - y, (double)bb.size.height));
                    DoraOcrBlock *blk = [[DoraOcrBlock alloc] init];
                    blk.text = text;
                    blk.x = x;
                    blk.y = y;
                    blk.width = w;
                    blk.height = h;
                    [captured addObject:blk];
                }
            }];

            request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
            request.usesLanguageCorrection = YES;
            if (@available(macOS 13.0, *)) {
                request.revision = VNRecognizeTextRequestRevision3;
            }
            NSSet<NSString *> *supportedSet = dora_ocr_supported_languages(request);
            if (supportedSet.count > 0) {
                NSMutableArray<NSString *> *filtered = [NSMutableArray array];
                for (NSString *lang in languages) {
                    if ([supportedSet containsObject:lang]) [filtered addObject:lang];
                }
                if (filtered.count > 0) languages = filtered;
            }
            request.recognitionLanguages = languages;

            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:cgImage orientation:orientation options:@{}];
            NSError *innerPerformError = nil;
            ok = [handler performRequests:@[request] error:&innerPerformError];
            performError = innerPerformError;
            CGImageRelease(cgImage);
            cgImage = NULL;
        }

        if (!ok || performError) {
            NSString *msg = performError ? performError.localizedDescription : @"vision-perform-failed";
            return encodeJson(@{@"ok": @NO, @"error": msg, @"lines": @[]});
        }
        if (recError) {
            return encodeJson(@{@"ok": @NO, @"error": recError.localizedDescription ?: @"vision-callback-error", @"lines": @[]});
        }

        NSArray<NSString *> *ordered = layoutReadingOrder(captured);
        NSMutableArray<NSDictionary *> *blocksPayload = [NSMutableArray arrayWithCapacity:captured.count];
        for (DoraOcrBlock *b in captured) {
            [blocksPayload addObject:@{
                @"text": b.text,
                @"x": @(b.x),
                @"y": @(b.y),
                @"width": @(b.width),
                @"height": @(b.height),
            }];
        }
        return encodeJson(@{
            @"ok": @YES,
            @"text": [ordered componentsJoinedByString:@"\n"],
            @"lines": ordered,
            @"blocks": blocksPayload,
        });
    }
}

void doraemon_free_c_str(char *ptr) {
    if (ptr) free(ptr);
}
