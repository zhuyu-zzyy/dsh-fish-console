#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// A borderless accessory panel. The host and this child communicate only through their pipes.
@interface PetPanel : NSPanel
@end
@implementation PetPanel
- (BOOL)canBecomeKeyWindow {
  return YES;
}
@end

static void emit(NSDictionary *message) {
  if (![NSJSONSerialization isValidJSONObject:message])
    return;
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:message options:0 error:nil] mutableCopy];
  [line appendBytes:"\n" length:1];
  [[NSFileHandle fileHandleWithStandardOutput] writeData:line];
}

static const CGFloat petWidth = 252, petHeight = 352;
static NSString *const scaleKey = @"DSHFishPetScale";
static NSString *const anchorKey = @"DSHFishPetAnchor";
static NSString *const rightAnchorKey = @"DSHFishPetRightAnchor";

#ifdef FISH_STANDALONE
// Only the independent host supplies this private file. No legacy preference domains are consulted.
@interface PetGeometry : NSObject
@property(copy) NSString *path;
@property(strong) NSMutableDictionary *values;
@end
@implementation PetGeometry
- (id)init {
  if ((self = [super init])) {
    _path = NSProcessInfo.processInfo.environment[@"FISH_PET_GEOMETRY"];
    _values = [NSMutableDictionary dictionaryWithContentsOfFile:_path] ?: [NSMutableDictionary dictionary];
  }
  return self;
}
- (NSString *)stringForKey:(NSString *)key {
  id value = self.values[key];
  return [value isKindOfClass:NSString.class] ? value : nil;
}
- (NSInteger)integerForKey:(NSString *)key {
  id value = self.values[key];
  return [value isKindOfClass:NSNumber.class] ? [value integerValue] : 0;
}
- (void)setObject:(id)value forKey:(NSString *)key { self.values[key] = value; [self.values writeToFile:self.path atomically:YES]; }
- (void)setInteger:(NSInteger)value forKey:(NSString *)key { [self setObject:@(value) forKey:key]; }
- (void)removeObjectForKey:(NSString *)key { [self.values removeObjectForKey:key]; [self.values writeToFile:self.path atomically:YES]; }
@end
static PetGeometry *petDefaults(void) { static PetGeometry *store; if (!store) store = [PetGeometry new]; return store; }
#else
static NSUserDefaults *petDefaults(void) { return NSUserDefaults.standardUserDefaults; }
#endif

static NSSize peekSize(NSInteger scale) {
  CGFloat width = MAX(24, round(64 * scale / 100.));
  return NSMakeSize(width, round(width * 1152 / 804));
}

static NSScreen *screenForFrame(NSRect frame) {
  NSScreen *chosen = NSScreen.mainScreen;
  CGFloat best = 0;
  for (NSScreen *screen in NSScreen.screens) {
    NSRect overlap = NSIntersectionRect(frame, screen.visibleFrame);
    CGFloat area = NSWidth(overlap) * NSHeight(overlap);
    if (area > best) {
      best = area;
      chosen = screen;
    }
  }
  return chosen;
}

static NSRect fitFrame(NSRect frame, NSRect bounds) {
  frame.origin.x = MAX(NSMinX(bounds), MIN(NSMinX(frame), NSMaxX(bounds) - NSWidth(frame)));
  frame.origin.y = MAX(NSMinY(bounds), MIN(NSMinY(frame), NSMaxY(bounds) - NSHeight(frame)));
  return frame;
}

@interface PetApp : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate,
                              WKURLSchemeHandler, WKScriptMessageHandler, AVAudioRecorderDelegate>
@property(strong) PetPanel *panel;
@property(strong) WKWebView *web;
@property(copy) NSString *root;
@property BOOL dragging;
@property NSPoint dragAnchor, dragOrigin;
@property NSPoint petAnchor;
@property BOOL rightDocked;
@property BOOL sleepingScene;
@property NSInteger scale;
@property CGFloat controlsHeight;
@property(strong) dispatch_source_t termination;
@property(strong) AVAudioRecorder *recorder;
@property(strong) NSURL *audioFile;
@property(copy) NSDictionary *micRequest;
@property(strong) NSNumber *generation;
@property BOOL appWindow, appPreview;
@property(copy) NSDictionary *lastView;
@end
@implementation PetApp
- (void)layoutPet {
  if (self.dragging)
    return;
  if (self.rightDocked) {
    NSSize size = peekSize(self.scale);
    // Keep the anchor just inside this display, including when another display adjoins its right edge.
    NSScreen *screen = screenForFrame(NSMakeRect(self.petAnchor.x - 1, self.petAnchor.y, 1, size.height));
    if (!screen)
      return;
    NSRect bounds = screen.visibleFrame;
    self.petAnchor = NSMakePoint(NSMaxX(bounds) - 1,
                                 MAX(NSMinY(bounds), MIN(self.petAnchor.y, NSMaxY(bounds) - size.height)));
    if (self.controlsHeight > 0)
      size = NSMakeSize(MIN(petWidth, NSWidth(bounds)), MIN(self.controlsHeight, NSHeight(bounds)));
    NSRect frame = NSMakeRect(NSMaxX(bounds) - size.width, self.petAnchor.y, size.width, size.height);
    [self.panel setFrame:fitFrame(frame, bounds) display:YES];
    return;
  }
  CGFloat width = round(petWidth * self.scale / 100.);
  CGFloat height = round((self.sleepingScene ? petWidth * .64 + 7 : petHeight) * self.scale / 100.);
  NSRect compact = NSMakeRect(self.petAnchor.x - width / 2, self.petAnchor.y, width, height);
  NSScreen *screen = screenForFrame(compact);
  if (!screen)
    return;
  compact = fitFrame(compact, screen.visibleFrame);
  self.petAnchor = NSMakePoint(NSMidX(compact), NSMinY(compact));
  CGFloat controlsWidth = MIN(petWidth, NSWidth(screen.visibleFrame));
  NSRect frame = self.controlsHeight > 0
                     ? fitFrame(NSMakeRect(self.petAnchor.x - controlsWidth / 2, self.petAnchor.y, controlsWidth,
                                           MIN(self.controlsHeight, NSHeight(screen.visibleFrame))),
                                screen.visibleFrame)
                     : compact;
  [self.panel setFrame:frame display:YES];
}
- (void)finishDrag:(NSRect)next {
  NSScreen *screen = screenForFrame(next);
  if (!screen)
    return;
  NSRect bounds = screen.visibleFrame;
  CGFloat gap = NSMaxX(bounds) - NSMaxX(next);
  BOOL dock = gap <= (self.rightDocked ? 24 : 8);
  id defaults = petDefaults();
  if (dock) {
    NSSize size = peekSize(self.scale);
    CGFloat y = self.rightDocked ? NSMinY(next) : NSMidY(next) - size.height / 2;
    NSRect badge = fitFrame(NSMakeRect(NSMaxX(bounds) - size.width, y, size.width, size.height), bounds);
    self.petAnchor = NSMakePoint(NSMaxX(bounds) - 1, NSMinY(badge));
    [defaults setObject:NSStringFromPoint(self.petAnchor) forKey:rightAnchorKey];
  } else {
    next = fitFrame(next, bounds);
    self.petAnchor = NSMakePoint(NSMidX(next), NSMinY(next));
    [defaults setObject:NSStringFromPoint(self.petAnchor) forKey:anchorKey];
    if (self.rightDocked)
      [defaults removeObjectForKey:rightAnchorKey];
  }
  if (dock != self.rightDocked) {
    self.rightDocked = dock;
    self.controlsHeight = 0;
    [self toPage:@{@"kind" : @"rightDock", @"docked" : @(dock)}];
  }
  [self layoutPet];
}
- (void)applicationDidChangeScreenParameters:(NSNotification *)note {
  if (self.panel) {
    self.dragging = NO;
    [self layoutPet];
  }
}
- (void)toPage:(NSDictionary *)msg {
  [self.web callAsyncJavaScript:@"window.fishReceive(update)"
                      arguments:@{@"update" : msg}
                        inFrame:nil
                 inContentWorld:WKContentWorld.pageWorld
              completionHandler:nil];
}
- (void)cancelRecording {
  self.micRequest = nil;
  self.recorder.delegate = nil;
  [self.recorder stop];
  self.recorder = nil;
  if (self.audioFile)
    [[NSFileManager defaultManager] removeItemAtURL:self.audioFile error:nil];
  self.audioFile = nil;
}
- (void)micState:(NSString *)state error:(NSString *)error request:(NSDictionary *)req {
  [self toPage:@{
    @"kind" : @"mic",
    @"generation" : req[@"generation"],
    @"id" : req[@"id"],
    @"state" : state,
    @"error" : error ?: @""
  }];
}
- (void)startRecording:(NSDictionary *)req {
  if (![req[@"generation"] isEqual:self.generation] || ![req[@"id"] isKindOfClass:NSString.class])
    return;
  [self cancelRecording];
  self.micRequest = req;
  [AVCaptureDevice
      requestAccessForMediaType:AVMediaTypeAudio
              completionHandler:^(BOOL granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                  if (self.micRequest != req)
                    return;
                  if (!granted) {
                    [self micState:@"failed"
                             error:@"麦克风未获授权。请在系统设置的“隐私与安全性 → 麦克风”中允许访问。"
                           request:req];
                    [self cancelRecording];
                    return;
                  }
                  self.audioFile = [[NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES]
                      URLByAppendingPathComponent:[NSString stringWithFormat:@"dsh-fish-%@.wav",
                                                                             NSUUID.UUID.UUIDString]];
                  NSError *err = nil;
                  self.recorder = [[AVAudioRecorder alloc] initWithURL:self.audioFile
                                                              settings:@{
                                                                AVFormatIDKey : @(kAudioFormatLinearPCM),
                                                                AVSampleRateKey : @16000,
                                                                AVNumberOfChannelsKey : @1,
                                                                AVLinearPCMBitDepthKey : @16,
                                                                AVLinearPCMIsFloatKey : @NO,
                                                                AVLinearPCMIsBigEndianKey : @NO
                                                              }
                                                                 error:&err];
                  self.recorder.delegate = self;
                  if (!self.recorder || ![self.recorder recordForDuration:30]) {
                    [self micState:@"failed"
                             error:err.localizedDescription ?: @"麦克风无法开始录音"
                           request:req];
                    [self cancelRecording];
                    return;
                  }
                  [self micState:@"recording" error:nil request:req];
                });
              }];
}
- (void)audioRecorderDidFinishRecording:(AVAudioRecorder *)recorder successfully:(BOOL)ok {
  if (recorder != self.recorder || !self.micRequest)
    return;
  NSDictionary *req = self.micRequest;
  NSData *audio = ok ? [NSData dataWithContentsOfURL:self.audioFile] : nil;
  [self cancelRecording];
  if (audio.length < 46) {
    [self micState:@"failed" error:@"没有录到声音，请再试一次。" request:req];
    return;
  }
  [self micState:@"transcribing" error:nil request:req];
  emit(@{
    @"kind" : @"recorded",
    @"generation" : req[@"generation"],
    @"id" : req[@"id"],
    @"audio" : [audio base64EncodedStringWithOptions:0]
  });
}
- (void)audioRecorderEncodeErrorDidOccur:(AVAudioRecorder *)recorder error:(NSError *)error {
  if (recorder != self.recorder || !self.micRequest)
    return;
  [self micState:@"failed" error:error.localizedDescription request:self.micRequest];
  [self cancelRecording];
}
- (void)applicationWillTerminate:(NSNotification *)note {
  [self cancelRecording];
}
- (void)applicationDidFinishLaunching:(NSNotification *)note {
  signal(SIGTERM, SIG_IGN);
  self.termination =
      dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(self.termination, ^{
    [NSApp terminate:nil];
  });
  dispatch_resume(self.termination);
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
  config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
#ifdef FISH_STANDALONE
  NSString *profile = NSProcessInfo.processInfo.environment[@"FISH_APP_WINDOW"];
  self.appWindow = [profile isEqual:@"main"];
  self.appPreview = [profile isEqual:@"preview"];
  NSString *flags = self.appWindow ? @"window.fishIndependent = true; window.fishEmotionStudio = true; window.fishMacApp = true"
                                   : @"window.fishIndependent = true; window.fishEmotionStudio = true";
  [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:flags
      injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
#endif
  [config setURLSchemeHandler:self forURLScheme:@"fishpet"];
  [config.userContentController addScriptMessageHandler:self name:@"fishPet"];
  NSRect desktop = NSScreen.mainScreen.visibleFrame;
  NSRect frame = NSMakeRect(NSMaxX(desktop) - petWidth - 20, NSMinY(desktop) + 36, petWidth, petHeight);
  self.panel =
      [[PetPanel alloc] initWithContentRect:frame
                                  styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                    backing:NSBackingStoreBuffered
                                      defer:NO];
  self.panel.title = self.appPreview ? @"小肥鱼 · 表情预览" : @"小肥鱼 · 桌宠";
  self.panel.delegate = self;
  self.panel.releasedWhenClosed = NO;
  self.panel.level = NSFloatingWindowLevel;
#ifdef FISH_STANDALONE
  // The private visual-test window lets mouse events pass through to the app beneath it.
  if ([petDefaults() integerForKey:@"VisualTestWindow"]) self.panel.ignoresMouseEvents = YES;
#endif
  self.panel.opaque = NO;
  self.panel.backgroundColor = NSColor.clearColor;
  self.panel.hasShadow = NO;
  self.panel.hidesOnDeactivate = NO;
  self.panel.becomesKeyOnlyIfNeeded = YES;
  self.panel.animationBehavior = NSWindowAnimationBehaviorNone;
  self.panel.collectionBehavior =
      NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
  id defaults = petDefaults();
  NSInteger savedScale = [defaults integerForKey:scaleKey];
  self.scale = savedScale >= 20 && savedScale <= 100 ? savedScale : (self.appWindow || self.appPreview ? 50 : 100);
  NSString *savedAnchor = [defaults stringForKey:anchorKey];
  NSString *rightAnchor = [defaults stringForKey:rightAnchorKey];
  if (rightAnchor) {
    self.rightDocked = YES;
    self.petAnchor = NSPointFromString(rightAnchor);
  } else if (savedAnchor) {
    self.petAnchor = NSPointFromString(savedAnchor);
  } else {
    // Migrate the old window position without saving transient, expanded controls as the pet's size.
#ifndef FISH_STANDALONE
    [self.panel setFrameUsingName:@"DSHFishPetPosition"];
#endif
    self.petAnchor = NSMakePoint(NSMidX(self.panel.frame), NSMinY(self.panel.frame));
  }
  if (!isfinite(self.petAnchor.x) || !isfinite(self.petAnchor.y)) {
    self.rightDocked = NO;
    self.petAnchor = NSMakePoint(NSMidX(desktop), NSMidY(desktop));
  }
  [self layoutPet];
  self.web = [[WKWebView alloc] initWithFrame:self.panel.contentView.bounds configuration:config];
  self.web.underPageBackgroundColor = NSColor.clearColor;
  if ([self.web respondsToSelector:NSSelectorFromString(@"_setDrawsBackground:")])
    [self.web setValue:@NO forKey:@"drawsBackground"];
  self.web.navigationDelegate = self;
  self.panel.contentView = self.web;
  [self.web
      loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"fishpet://avatar/desktop/pet.html"]]];
  NSFileHandle *input = [NSFileHandle fileHandleWithStandardInput];
  NSMutableData *buffer = [NSMutableData data];
  input.readabilityHandler = ^(NSFileHandle *handle) {
    NSData *data = handle.availableData;
    if (!data.length) {
      handle.readabilityHandler = nil;
      dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
      });
      return;
    }
    [buffer appendData:data];
    NSRange split;
    while ((split = [buffer rangeOfData:[NSData dataWithBytes:"\n" length:1]
                                options:0
                                  range:NSMakeRange(0, buffer.length)])
               .location != NSNotFound) {
      NSData *line = [buffer subdataWithRange:NSMakeRange(0, split.location)];
      [buffer replaceBytesInRange:NSMakeRange(0, NSMaxRange(split)) withBytes:NULL length:0];
      NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
      if ([msg isKindOfClass:NSDictionary.class])
        dispatch_async(dispatch_get_main_queue(), ^{
#ifdef FISH_STANDALONE
          NSString *op = msg[@"kind"];
          if ([op isEqual:@"studioSnapshot"]) {
            // An ordinary app instance must never persist the WebView, which
            // may contain an authorised caption or a private unsent draft.
            if ((self.appWindow || self.appPreview ||
                 [NSBundle.mainBundle.executablePath hasSuffix:@".app/Contents/Helpers/FishPet"]) &&
                ![NSProcessInfo.processInfo.environment[@"FISH_QA"] isEqual:@"1"])
              return;
            NSString *geometry = NSProcessInfo.processInfo.environment[@"FISH_PET_GEOMETRY"];
            if (!geometry || !self.panel.visible) return;
            NSString *path = [geometry.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"preview.png"];
            [self.web takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
              if (error || !image) return;
              NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
              [[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:path atomically:YES];
            }];
            return;
          }
          if ([op isEqual:@"hide"]) { [self.panel orderOut:nil]; return; }
          if ([op isEqual:@"recall"]) {
            NSRect bounds = NSScreen.mainScreen.visibleFrame;
            self.dragging = NO;
            CGFloat w = round(petWidth * self.scale / 100.), h = round(petHeight * self.scale / 100.);
            [self finishDrag:NSMakeRect(NSMidX(bounds)-w/2, NSMidY(bounds)-h/2, w, h)];
            [self.panel orderFrontRegardless]; return;
          }
          if ([op isEqual:@"geometry"]) {
            NSRect f = self.panel.frame;
            emit(@{@"kind":@"geometry", @"window":@(self.panel.windowNumber), @"visible":@(self.panel.visible),
              @"screens":@(NSScreen.screens.count), @"x":@(NSMinX(f)), @"y":@(NSMinY(f)),
              @"w":@(NSWidth(f)), @"h":@(NSHeight(f)), @"docked":@(self.rightDocked)});
            return;
          }
#endif
          if ([msg[@"kind"] isEqual:@"front"]) {
            [self.panel orderFrontRegardless];
            return;
          }
          if ([msg[@"kind"] isEqual:@"bind"]) {
#ifdef FISH_STANDALONE
            NSDictionary *pos = msg[@"initialPosition"];
            if ([pos isKindOfClass:NSDictionary.class] && ![petDefaults() integerForKey:@"ImportedPosition"]) {
              self.petAnchor = NSMakePoint([pos[@"x"] doubleValue], [pos[@"y"] doubleValue]);
              self.rightDocked = [pos[@"docked"] boolValue];
              [petDefaults() removeObjectForKey:rightAnchorKey];
              [petDefaults() setObject:NSStringFromPoint(self.petAnchor) forKey:self.rightDocked ? rightAnchorKey : anchorKey];
              [petDefaults() setInteger:1 forKey:@"ImportedPosition"];
              [self layoutPet];
              [self toPage:@{@"kind":@"rightDock", @"docked":@(self.rightDocked)}];
            }
#endif
            [self cancelRecording];
            self.generation = msg[@"generation"];
          }
          [self toPage:msg];
        });
    }
  };
}
- (void)webView:(WKWebView *)web startURLSchemeTask:(id<WKURLSchemeTask>)task {
  NSURL *url = task.request.URL;
  NSString *name = [url.path hasPrefix:@"/"] ? [url.path substringFromIndex:1] : @"";
  NSSet *scripts = [NSSet setWithArray:@[
    @"desktop/pet.html", @"desktop/pet.css", @"desktop/pet.js", @"desktop/right-peek.png", @"controller.js", @"actions.js", @"voice.js",
#ifdef FISH_STANDALONE
    @"desktop/independent.js", @"desktop/local-chat.js", @"expression-engine.js",
#endif
    @"speech-text.js", @"cues.js", @"renderer.js", @"core.js", @"scenes.js", @"scene-rules.json", @"scene-rules.js", @"purism.wasm"
  ]];
  NSDictionary *mime = @{
    @"html" : @"text/html; charset=utf-8",
    @"css" : @"text/css; charset=utf-8",
    @"js" : @"text/javascript; charset=utf-8",
    @"png" : @"image/png",
    @"wasm" : @"application/wasm",
    @"moc3" : @"application/octet-stream",
    @"json" : @"application/json"
  };
  BOOL model =
      ([name hasPrefix:@"model/"] || [name hasPrefix:@"scenes/sleep/"] ||
       [name isEqual:@"scenes/expressions/closed.exp3.json"]) &&
      ![name.pathComponents containsObject:@".."] && [@[ @"json", @"moc3", @"png" ] containsObject:name.pathExtension];
  NSString *path = [[self.root stringByAppendingPathComponent:name] stringByResolvingSymlinksInPath];
  NSData *bytes = nil;
  if ([url.host isEqual:@"avatar"] && [task.request.HTTPMethod isEqual:@"GET"] &&
      ([scripts containsObject:name] || model) && [path hasPrefix:[self.root stringByAppendingString:@"/"]])
    bytes = [NSData dataWithContentsOfFile:path options:NSDataReadingMappedIfSafe error:nil];
#ifdef FISH_STANDALONE
  if ([NSProcessInfo.processInfo.environment[@"FISH_QA"] isEqual:@"1"] &&
      [NSProcessInfo.processInfo.environment[@"FISH_SCENE_TRACE"] isEqual:@"1"])
    emit(@{@"kind":@"resource", @"path":name, @"bytes":@(bytes.length)});
#endif
  NSHTTPURLResponse *response =
      [[NSHTTPURLResponse alloc] initWithURL:url
                                  statusCode:bytes ? 200 : 404
                                 HTTPVersion:@"HTTP/1.1"
                                headerFields:@{
                                  @"Content-Type" : mime[name.pathExtension] ?: @"text/plain",
                                  @"Access-Control-Allow-Origin" : @"fishpet://avatar",
                                  @"Cache-Control" : @"no-store"
                                }];
  [task didReceiveResponse:response];
  if (bytes)
    [task didReceiveData:bytes];
  [task didFinish];
}
- (void)webView:(WKWebView *)web stopURLSchemeTask:(id<WKURLSchemeTask>)task {
}
- (void)webView:(WKWebView *)web
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
  NSURL *url = action.request.URL;
  decision(action.targetFrame.isMainFrame && [url.scheme isEqual:@"fishpet"] &&
                   [url.host isEqual:@"avatar"] && [url.path isEqual:@"/desktop/pet.html"]
               ? WKNavigationActionPolicyAllow
               : WKNavigationActionPolicyCancel);
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
  emit(@{@"kind" : @"error", @"message" : @"桌宠渲染进程已退出，请重新打开桌宠。"});
  [NSApp terminate:nil];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)err {
  emit(@{@"kind" : @"error", @"message" : err.localizedDescription});
  [NSApp terminate:nil];
}
#ifdef FISH_STANDALONE
- (NSMenuItem *)addTo:(NSMenu *)menu title:(NSString *)title action:(NSString *)command {
  NSMenuItem *item = [menu addItemWithTitle:title action:@selector(choose:) keyEquivalent:@""];
  item.target = self;
  item.representedObject = command;
  return item;
}
- (void)choose:(NSMenuItem *)item {
  NSString *cmd = item.representedObject;
  if ([cmd isEqual:@"settings"] || [cmd isEqual:@"chat"] || [cmd isEqual:@"hide"] ||
      [cmd hasPrefix:@"scene:"] || [cmd hasPrefix:@"scale:"]) {
    [self toPage:@{@"kind":@"petCommand", @"name":cmd, @"generation":self.generation}];
  } else {
    emit(@{@"kind":@"appAction", @"action":cmd, @"generation":self.generation});
  }
}
- (void)showPetMenu {
  if (!self.appWindow || !self.panel.visible || !self.generation) return;
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@"小肥鱼"];
  [self addTo:menu title:@"和小肥鱼聊天" action:@"chat"];
  [self addTo:menu title:@"控制中心…" action:@"center"];
  [menu addItem:NSMenuItem.separatorItem];
  NSMenu *scenes = [[NSMenu alloc] initWithTitle:@"切换场景"];
  [menu addItemWithTitle:scenes.title action:nil keyEquivalent:@""].submenu = scenes;
  NSData *data = [NSData dataWithContentsOfFile:[self.root stringByAppendingPathComponent:@"scene-rules.json"]];
  NSArray *modes = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  for (NSDictionary *mode in modes) {
    NSString *identifier = mode[@"id"];
    NSMenuItem *item = [self addTo:scenes title:mode[@"label"] action:[@"scene:" stringByAppendingString:identifier]];
    if ([identifier isEqual:self.lastView[@"mode"]]) item.state = NSControlStateValueOn;
  }
  NSMenu *sizes = [[NSMenu alloc] initWithTitle:@"桌宠大小"];
  [menu addItemWithTitle:sizes.title action:nil keyEquivalent:@""].submenu = sizes;
  for (NSNumber *n in @[@25,@50,@75,@100]) {
    NSMenuItem *item = [self addTo:sizes title:[NSString stringWithFormat:@"%@%%", n]
                              action:[@"scale:" stringByAppendingString:n.stringValue]];
    if (self.scale == n.integerValue) item.state = NSControlStateValueOn;
  }
  [self addTo:menu title:@"大小、表情与动作…" action:@"settings"];
  [self addTo:menu title:[self.lastView[@"voice"] boolValue] ? @"静音" : @"开启朗读" action:@"mute"];
  [menu addItem:NSMenuItem.separatorItem];
  [self addTo:menu title:@"切换免打扰" action:@"dnd"];
  [self addTo:menu title:@"主动陪伴…" action:@"active"];
  [self addTo:menu title:@"记忆管理…" action:@"memory"];
  [self addTo:menu title:@"陪伴设置…" action:@"role"];
  [menu addItem:NSMenuItem.separatorItem];
  [self addTo:menu title:@"隐藏桌宠" action:@"hide"];
  [self addTo:menu title:@"仅关闭桌宠" action:@"close"];
  [self addTo:menu title:@"退出小肥鱼" action:@"quit"];
  [menu popUpMenuPositioningItem:nil atLocation:NSEvent.mouseLocation inView:nil];
}
#endif
- (void)userContentController:(WKUserContentController *)ctrl didReceiveScriptMessage:(WKScriptMessage *)msg {
  NSURL *source = msg.frameInfo.request.URL;
  if (msg.webView != self.web || !msg.frameInfo.isMainFrame || ![source.scheme isEqual:@"fishpet"] ||
      ![source.host isEqual:@"avatar"] || ![source.path isEqual:@"/desktop/pet.html"] ||
      ![msg.body isKindOfClass:NSDictionary.class])
    return;
  NSDictionary *m = msg.body;
  NSString *kind = m[@"kind"];
  if ([kind isEqual:@"layout"]) {
    if ([m[@"docked"] boolValue] != self.rightDocked)
      return;
    NSNumber *scale = m[@"scale"];
    if (![scale isKindOfClass:NSNumber.class] || scale.integerValue < 20 || scale.integerValue > 100)
      return;
    self.sleepingScene = [m[@"scene"] isEqual:@"sleep"];
    if (self.scale != scale.integerValue) {
      self.scale = scale.integerValue;
      [petDefaults() setInteger:self.scale forKey:scaleKey];
    }
    NSNumber *height = m[@"height"];
    CGFloat measured = [height isKindOfClass:NSNumber.class] ? ceil(height.doubleValue) : petHeight;
    self.controlsHeight = [m[@"expanded"] boolValue] ? MAX(1, measured) : 0;
    [self layoutPet];
    return;
  }
#ifdef FISH_STANDALONE
  if ([kind isEqual:@"appAction"]) return; // native menu actions never come from page content
  if ([kind isEqual:@"petMenu"]) {
    if ([m[@"generation"] isEqual:self.generation]) [self showPetMenu];
    return;
  }
  if ([kind isEqual:@"openCenter"]) {
    if (self.appWindow && self.panel.visible && [m[@"generation"] isEqual:self.generation]) {
      emit(@{@"kind":@"appAction", @"action":@"center", @"generation":self.generation});
    }
    return;
  }
  if ([kind isEqual:@"view"] && [m[@"view"] isKindOfClass:NSDictionary.class])
    self.lastView = m[@"view"];
  if ([kind isEqual:@"record"] || [kind isEqual:@"stopRecord"] || [kind isEqual:@"send"]) return;
  if ([kind isEqual:@"desktopMessage"]) {
    if (!self.panel.visible || ![m[@"generation"] isEqual:self.generation] ||
        ![m[@"text"] isKindOfClass:NSString.class] || [m[@"text"] length] > 8000 ||
        ![m[@"request_id"] isKindOfClass:NSString.class] || [m[@"request_id"] length] != 32) return;
    emit(@{@"kind":kind, @"generation":self.generation, @"text":m[@"text"],
           @"request_id":m[@"request_id"], @"reply_message_id":m[@"reply_message_id"] ?: NSNull.null,
           @"topic_grant":[m[@"topic_grant"] isKindOfClass:NSString.class] && [m[@"topic_grant"] length] <= 75 ? m[@"topic_grant"] : NSNull.null});
    return;
  }
#endif
  if ([kind isEqual:@"record"]) {
    [self startRecording:m];
    return;
  }
  if ([kind isEqual:@"stopRecord"]) {
    if ([m[@"generation"] isEqual:self.generation] && [m[@"id"] isEqual:self.micRequest[@"id"]]) {
      if (self.recorder)
        [self.recorder stop];
      else {
        [self micState:@"cancelled" error:nil request:self.micRequest];
        [self cancelRecording];
      }
    }
    return;
  }
  if ([kind isEqual:@"focus"]) {
    if (!self.panel.visible) return;
    [self.panel makeKeyAndOrderFront:nil];
    [self.panel makeFirstResponder:self.web];
    [self.web evaluateJavaScript:@"document.getElementById('words').focus()" completionHandler:nil];
    return;
  }
  if ([kind isEqual:@"defocus"]) {
    if (self.panel.isKeyWindow) [self.panel resignKeyWindow];
    return;
  }
  if ([kind isEqual:@"close"]) {
#ifdef FISH_STANDALONE
    emit(@{@"kind":@"hide"});
#else
    [NSApp terminate:nil];
#endif
    return;
  }
  if ([kind isEqual:@"drag"]) {
    NSString *phase = m[@"phase"];
    NSPoint point = NSMakePoint([m[@"x"] doubleValue], [m[@"y"] doubleValue]);
    if ([phase isEqual:@"start"]) {
      self.dragging = YES;
      self.dragAnchor = point;
      self.dragOrigin = self.panel.frame.origin;
    } else if (self.dragging) {
      NSRect next = self.panel.frame;
      next.origin = NSMakePoint(self.dragOrigin.x + point.x - self.dragAnchor.x,
                                self.dragOrigin.y - point.y + self.dragAnchor.y);
      if ([phase isEqual:@"end"]) {
        self.dragging = NO;
        if (fabs(next.origin.x - self.dragOrigin.x) < 4 && fabs(next.origin.y - self.dragOrigin.y) < 4) {
          [self layoutPet];
          return;
        }
        [self finishDrag:next];
        return;
      }
      [self.panel setFrameOrigin:next.origin];
    }
    return;
  }
  if ([kind isEqual:@"ready"]) {
    [self toPage:@{@"kind" : @"initialScale", @"scale" : @(self.scale), @"docked" : @(self.rightDocked)}];
    [self.panel orderFrontRegardless];
  }
  emit(m);
}
- (void)windowWillClose:(NSNotification *)note {
  [NSApp terminate:nil];
}
@end
int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc != 2)
      return 2;
    PetApp *delegate = [PetApp new];
    delegate.root = [@(argv[1]) stringByResolvingSymlinksInPath];
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSApp.delegate = delegate;
    [NSApp run];
    return 0;
  }
}
