/* YAAM's notification helper for macOS development builds.
 *
 * macOS shows Notification Center notifications (UNUserNotificationCenter)
 * only for an application that LaunchServices started and registered. YAAM
 * started from source ("npm start" runs Electron as a child of npm) is not
 * such an application, so the system refuses its notifications. This small
 * application is: YAAM starts it with `open -g`, and macOS asks once whether
 * "YAAM" may send notifications.
 *
 * The helper is a single background process (LSUIElement, no Dock icon)
 * serving a Unix socket in the per-user temporary folder. Every YAAM process
 * connects as a client and exchanges one JSON object per line:
 *
 *   client -> helper  {"type":"hello","client":"…","pid":123,"project":"…","bundle":"/…/Electron.app"}
 *                     {"type":"show","seq":1,"id":"…","title":"…","body":"…","conversationId":"…","kind":"response","thread":"…","sound":true}
 *                     {"type":"status","seq":2}
 *                     {"type":"remove","ids":["…"]}
 *                     {"type":"bye"}                      (release this application's connection)
 *                     {"type":"delivered","seq":3}          (the project's notifications in Notification Center)
 *                     {"type":"test-click","seq":4,"id":"…"} (a notification of the client's project)
 *   helper -> client  {"type":"ready","status":"authorized","version":"1"}
 *                     {"type":"result","seq":1,"ok":true}  (or "ok":false with "reason"/"error"; "pending":true while macOS asks)
 *                     {"type":"authorization","status":"denied"}
 *                     {"type":"click","id":"…","conversationId":"…","project":"…","kind":"…"}
 *
 * A click on a notification wakes the helper (macOS starts it again if it
 * had quit), which hands the activation over to the YAAM process that posted
 * the notification, so macOS brings YAAM forward and switches to the Space
 * (virtual desktop) that shows its window, and tells that process which chat
 * to open. A notification of an earlier session goes to the YAAM process of
 * the same project, or to any connected one.
 *
 * `--log <file>` records every step of a click, for diagnosis.
 *
 * `--window-state <CGWindowID>` answers, without starting the application,
 * whether a window is on screen, i.e. not minimized and on the active Space.
 */
#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <UserNotifications/UserNotifications.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static NSString *const kHelperVersion = @"3";
static const NSUInteger kMaxLine = 1024 * 1024;
static const NSTimeInterval kIdleExit = 600;      // seconds without clients before quitting
static const NSTimeInterval kPendingClickLife = 90; // a click waits this long for a YAAM process

static NSString *DefaultSocketPath(void) {
  char buffer[PATH_MAX];
  size_t length = confstr(_CS_DARWIN_USER_TEMP_DIR, buffer, sizeof(buffer));
  NSString *folder = length > 0 && length <= sizeof(buffer) ? [NSString stringWithUTF8String:buffer] : NSTemporaryDirectory();
  return [folder stringByAppendingPathComponent:@"YAAM-notifications-v3.sock"];
}

static NSString *StatusName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusAuthorized: return @"authorized";
    case UNAuthorizationStatusDenied: return @"denied";
    case UNAuthorizationStatusProvisional: return @"provisional";
    case UNAuthorizationStatusNotDetermined: return @"notDetermined";
    default: return @"authorized"; // ephemeral and later states allow delivery
  }
}

static NSString *Text(id value, NSUInteger limit) {
  if (![value isKindOfClass:[NSString class]]) return @"";
  NSString *text = value;
  return text.length > limit ? [text substringToIndex:limit] : text;
}

// Diagnostics, with --log <file>: one line per step of a click.
static NSString *LogPath = nil;

static void Log(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);
static void Log(NSString *format, ...) {
  if (!LogPath.length) return;
  va_list arguments;
  va_start(arguments, format);
  NSString *text = [[NSString alloc] initWithFormat:format arguments:arguments];
  va_end(arguments);
  NSData *line = [[NSString stringWithFormat:@"%.3f %@\n", [NSDate date].timeIntervalSince1970, text] dataUsingEncoding:NSUTF8StringEncoding];
  NSFileHandle *file = [NSFileHandle fileHandleForWritingAtPath:LogPath];
  if (!file) {
    [[NSFileManager defaultManager] createFileAtPath:LogPath contents:nil attributes:@{NSFilePosixPermissions: @0600}];
    file = [NSFileHandle fileHandleForWritingAtPath:LogPath];
  }
  [file seekToEndOfFile];
  [file writeData:line];
  [file closeFile];
}

static NSString *Describe(NSRunningApplication *app) {
  return app ? [NSString stringWithFormat:@"%@ (pid %d, active %d)", app.bundleIdentifier ?: @"?", app.processIdentifier, app.isActive] : @"none";
}

static int PrintWindowState(const char *argument) {
  char *end = NULL;
  unsigned long long value = strtoull(argument ? argument : "", &end, 10);
  if (!argument || !*argument || (end && *end) || value == 0 || value > UINT32_MAX) {
    printf("{\"exists\":false,\"onScreen\":false}\n");
    return 2;
  }
  BOOL exists = NO, onScreen = NO;
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)value);
  if (list) {
    for (CFIndex index = 0; index < CFArrayGetCount(list); index++) {
      CFDictionaryRef window = CFArrayGetValueAtIndex(list, index);
      CFNumberRef number = CFDictionaryGetValue(window, kCGWindowNumber);
      long long identifier = 0;
      if (!number || !CFNumberGetValue(number, kCFNumberLongLongType, &identifier) || (unsigned long long)identifier != value) continue;
      exists = YES;
      CFBooleanRef visible = CFDictionaryGetValue(window, kCGWindowIsOnscreen);
      onScreen = visible && CFBooleanGetValue(visible);
    }
    CFRelease(list);
  }
  printf("{\"exists\":%s,\"onScreen\":%s}\n", exists ? "true" : "false", onScreen ? "true" : "false");
  return 0;
}

@interface YAAMClient : NSObject
@property(nonatomic) int fd;
@property(nonatomic, strong) dispatch_source_t source;
@property(nonatomic, strong) NSMutableData *buffer;
@property(nonatomic, copy) NSString *identifier;
@property(nonatomic, copy) NSString *project;
@property(nonatomic, copy) NSString *bundle;
@property(nonatomic) pid_t pid;
@property(nonatomic) BOOL greeted;
@end

@implementation YAAMClient
@end

@interface YAAMNotifier : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
@property(nonatomic, copy) NSString *socketPath;
@property(nonatomic) int listenFd;
@property(nonatomic, strong) dispatch_source_t listenSource;
@property(nonatomic, strong) NSMutableArray<YAAMClient *> *clients;
@property(nonatomic, strong) NSMutableArray<NSDictionary *> *pendingClicks;
@property(nonatomic, strong) NSMutableArray<void (^)(BOOL)> *authorizationWaiters;
@property(nonatomic, strong) NSMutableDictionary<NSString *, UNNotificationRequest *> *inflight;
@property(nonatomic) UNAuthorizationStatus status;
@property(nonatomic) BOOL statusKnown;
@property(nonatomic) BOOL hadClients;
@property(nonatomic) BOOL terminating;
@property(nonatomic) pid_t launchOwner;
@property(nonatomic, strong) dispatch_source_t launchOwnerSource;
@property(nonatomic, strong) NSTimer *idleTimer;
@end

@implementation YAAMNotifier

- (instancetype)initWithSocketPath:(NSString *)socketPath {
  if ((self = [super init])) {
    _socketPath = [socketPath copy];
    _listenFd = -1;
    _clients = [NSMutableArray array];
    _pendingClicks = [NSMutableArray array];
    _authorizationWaiters = [NSMutableArray array];
    _inflight = [NSMutableDictionary dictionary];
    _status = UNAuthorizationStatusNotDetermined;
  }
  return self;
}

#pragma mark - Application

- (void)applicationWillFinishLaunching:(NSNotification *)notification {
  // Set before launch completes: a click that started the helper arrives right after.
  [UNUserNotificationCenter currentNotificationCenter].delegate = self;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  if (![self listen]) {
    [NSApp terminate:nil];
    return;
  }
  [self refreshStatus:nil];
  [self scheduleIdleExit];
  // Quit may race LaunchServices before the first socket connection. Watch
  // the launcher without polling; another connected YAAM keeps the service.
  if (self.launchOwner > 1) {
    __weak YAAMNotifier *weakSelf = self;
    self.launchOwnerSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, self.launchOwner,
                                                    DISPATCH_PROC_EXIT, dispatch_get_main_queue());
    if (self.launchOwnerSource) {
      dispatch_source_set_event_handler(self.launchOwnerSource, ^{ [weakSelf quitIfUnused]; });
      dispatch_resume(self.launchOwnerSource);
    }
    if (kill(self.launchOwner, 0) < 0 && errno == ESRCH) [self quitIfUnused];
  }
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
  return NO;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  if (self.listenFd >= 0) {
    close(self.listenFd);
    unlink(self.socketPath.fileSystemRepresentation);
  }
}

#pragma mark - Socket server

- (BOOL)listen {
  const char *path = self.socketPath.fileSystemRepresentation;
  struct sockaddr_un address;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(address.sun_path)) return NO;
  strncpy(address.sun_path, path, sizeof(address.sun_path) - 1);

  // Another helper already serves the socket: this one is not needed.
  int probe = socket(AF_UNIX, SOCK_STREAM, 0);
  if (probe >= 0) {
    int connected = connect(probe, (struct sockaddr *)&address, sizeof(address));
    close(probe);
    if (connected == 0) return NO;
  }
  unlink(path);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return NO;
  mode_t previous = umask(0077);
  int bound = bind(fd, (struct sockaddr *)&address, sizeof(address));
  umask(previous);
  if (bound != 0 || listen(fd, 16) != 0) {
    close(fd);
    return NO;
  }
  fcntl(fd, F_SETFD, FD_CLOEXEC);
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  self.listenFd = fd;
  self.listenSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, dispatch_get_main_queue());
  __weak YAAMNotifier *weakSelf = self;
  dispatch_source_set_event_handler(self.listenSource, ^{ [weakSelf accept]; });
  dispatch_resume(self.listenSource);
  return YES;
}

- (void)accept {
  int fd = accept(self.listenFd, NULL, NULL);
  if (fd < 0) return;
  fcntl(fd, F_SETFD, FD_CLOEXEC);
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on));
  YAAMClient *client = [YAAMClient new];
  client.fd = fd;
  client.buffer = [NSMutableData data];
  client.source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, dispatch_get_main_queue());
  __weak YAAMNotifier *weakSelf = self;
  __weak YAAMClient *weakClient = client;
  dispatch_source_set_event_handler(client.source, ^{ [weakSelf readFrom:weakClient]; });
  dispatch_source_set_cancel_handler(client.source, ^{ close(fd); });
  [self.clients addObject:client];
  dispatch_resume(client.source);
  [self.idleTimer invalidate];
  self.idleTimer = nil;
}

- (void)readFrom:(YAAMClient *)client {
  if (!client) return;
  uint8_t chunk[16384];
  ssize_t count = read(client.fd, chunk, sizeof(chunk));
  if (count < 0 && (errno == EINTR || errno == EAGAIN)) return;
  if (count <= 0) {
    [self drop:client];
    return;
  }
  [client.buffer appendBytes:chunk length:(NSUInteger)count];
  for (;;) {
    NSRange newline = [client.buffer rangeOfData:[NSData dataWithBytes:"\n" length:1] options:0 range:NSMakeRange(0, client.buffer.length)];
    if (newline.location == NSNotFound) break;
    NSData *line = [client.buffer subdataWithRange:NSMakeRange(0, newline.location)];
    [client.buffer replaceBytesInRange:NSMakeRange(0, newline.location + 1) withBytes:NULL length:0];
    id message = line.length ? [NSJSONSerialization JSONObjectWithData:line options:0 error:nil] : nil;
    if ([message isKindOfClass:[NSDictionary class]]) [self handle:message from:client];
    if (![self.clients containsObject:client]) return;
  }
  if (client.buffer.length > kMaxLine) [self drop:client];
}

- (void)drop:(YAAMClient *)client {
  if (![self.clients containsObject:client]) return;
  dispatch_source_cancel(client.source); // its cancel handler closes the socket
  [self.clients removeObject:client];
  if (self.hadClients && self.clients.count == 0) {
    [self quitIfUnused];
    return;
  }
  [self scheduleIdleExit];
}

- (void)quitIfUnused {
  if (self.clients.count > 0 || self.terminating) return;
  self.terminating = YES;
  // A future notification click can launch the helper again. Stop accepting
  // clients before shutdown; even a stuck native termination is bounded.
  if (self.listenSource) dispatch_source_cancel(self.listenSource);
  if (self.listenFd >= 0) { close(self.listenFd); self.listenFd = -1; }
  unlink(self.socketPath.fileSystemRepresentation);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC),
                 dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ _exit(0); });
  [NSApp terminate:nil];
}

- (void)send:(NSDictionary *)message to:(YAAMClient *)client {
  if (!client || ![self.clients containsObject:client]) return;
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:message options:0 error:nil] mutableCopy];
  if (!line) return;
  [line appendBytes:"\n" length:1];
  const uint8_t *bytes = line.bytes;
  size_t left = line.length;
  while (left > 0) {
    ssize_t written = write(client.fd, bytes, left);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) {
      [self drop:client];
      return;
    }
    bytes += written;
    left -= (size_t)written;
  }
}

- (void)broadcast:(NSDictionary *)message {
  for (YAAMClient *client in [self.clients copy]) {
    if (client.greeted) [self send:message to:client];
  }
}

- (void)scheduleIdleExit {
  [self.idleTimer invalidate];
  self.idleTimer = nil;
  if (self.clients.count > 0) return;
  self.idleTimer = [NSTimer scheduledTimerWithTimeInterval:(self.pendingClicks.count ? kPendingClickLife : kIdleExit)
                                                   repeats:NO
                                                     block:^(NSTimer *timer) {
    if (self.clients.count == 0) [NSApp terminate:nil];
  }];
}

#pragma mark - Protocol

- (void)handle:(NSDictionary *)message from:(YAAMClient *)client {
  NSString *type = Text(message[@"type"], 64);
  id seq = message[@"seq"];
  if ([type isEqualToString:@"hello"]) {
    client.identifier = Text(message[@"client"], 200);
    client.project = Text(message[@"project"], 200);
    client.bundle = Text(message[@"bundle"], 4096);
    client.pid = [message[@"pid"] isKindOfClass:[NSNumber class]] ? (pid_t)[message[@"pid"] intValue] : 0;
    client.greeted = YES;
    self.hadClients = YES;
    [self refreshStatus:^{
      [self send:@{@"type": @"ready", @"status": StatusName(self.status), @"version": kHelperVersion} to:client];
      [self deliverPendingClicks];
    }];
  } else if (!client.greeted) {
    [self drop:client];
  } else if ([type isEqualToString:@"bye"]) {
    [self drop:client];
  } else if ([type isEqualToString:@"show"]) {
    [self show:message from:client seq:seq];
  } else if ([type isEqualToString:@"status"]) {
    [self refreshStatus:^{
      [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES, @"status": StatusName(self.status)} to:client];
    }];
  } else if ([type isEqualToString:@"remove"]) {
    NSMutableArray *ids = [NSMutableArray array];
    if ([message[@"ids"] isKindOfClass:[NSArray class]]) {
      for (id value in message[@"ids"]) if ([value isKindOfClass:[NSString class]]) [ids addObject:value];
    }
    if (ids.count) [[UNUserNotificationCenter currentNotificationCenter] removeDeliveredNotificationsWithIdentifiers:ids];
  } else if ([type isEqualToString:@"remove-chat"]) {
    NSString *chat = Text(message[@"conversationId"], 200);
    if (!chat.length) {
      [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"invalid"} to:client];
      return;
    }
    [self clearChat:chat project:Text(message[@"project"], 200) client:client.identifier done:^{
      [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES} to:client];
    }];
  } else if ([type isEqualToString:@"delivered"]) {
    // The notifications of the client's project still in Notification Center.
    [[UNUserNotificationCenter currentNotificationCenter] getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *list) {
      dispatch_async(dispatch_get_main_queue(), ^{
        NSMutableArray *items = [NSMutableArray array];
        for (UNNotification *item in list) {
          NSDictionary *info = item.request.content.userInfo;
          if (![self client:client owns:info]) continue;
          [items addObject:@{@"id": item.request.identifier ?: @"", @"title": item.request.content.title ?: @"", @"body": item.request.content.body ?: @"",
                             @"conversationId": info[@"conversationId"] ?: @"", @"kind": info[@"kind"] ?: @""}];
        }
        [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES, @"items": items} to:client];
      });
    }];
  } else if ([type isEqualToString:@"test-click"]) {
    // Exercises the click path for a delivered notification of the client's project.
    NSString *identifier = Text(message[@"id"], 200);
    [[UNUserNotificationCenter currentNotificationCenter] getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *list) {
      dispatch_async(dispatch_get_main_queue(), ^{
        for (UNNotification *item in list) {
          NSDictionary *info = item.request.content.userInfo;
          if (![item.request.identifier isEqualToString:identifier] || ![self client:client owns:info]) continue;
          [self clicked:item.request];
          [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES} to:client];
          return;
        }
        [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"not-delivered"} to:client];
      });
    }];
  }
}

// A notification posted by this client, or by another process of its project.
- (BOOL)client:(YAAMClient *)client owns:(NSDictionary *)info {
  if (client.identifier.length && [info[@"client"] isEqual:client.identifier]) return YES;
  return client.project.length && [info[@"project"] isEqual:client.project];
}

// Scope by project AND chat, including notifications from earlier sessions.
// Snapshot the cutoff before asking the OS; later notifications must survive.
- (void)clearChat:(NSString *)chat project:(NSString *)project client:(NSString *)client done:(void (^)(void))done {
  NSDate *cutoff = [NSDate date];
  BOOL (^matches)(NSDictionary *) = ^BOOL(NSDictionary *info) {
    return [info[@"conversationId"] isEqual:chat] && [info[@"project"] isEqual:project]
      && (project.length || [info[@"client"] isEqual:client]);
  };
  UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
  NSMutableArray *pending = [NSMutableArray array];
  for (NSString *identifier in [self.inflight.allKeys copy]) {
    if (matches(self.inflight[identifier].content.userInfo)) {
      [pending addObject:identifier];
      [self.inflight removeObjectForKey:identifier];
    }
  }
  if (pending.count) {
    [center removePendingNotificationRequestsWithIdentifiers:pending];
    [center removeDeliveredNotificationsWithIdentifiers:pending];
  }
  [center getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *list) {
    NSMutableArray *ids = [NSMutableArray array];
    for (UNNotification *item in list) {
      if (matches(item.request.content.userInfo) && [item.date compare:cutoff] != NSOrderedDescending) [ids addObject:item.request.identifier];
    }
    if (ids.count) [center removeDeliveredNotificationsWithIdentifiers:ids];
    if (done) dispatch_async(dispatch_get_main_queue(), done);
  }];
}

- (void)refreshStatus:(void (^)(void))done {
  [[UNUserNotificationCenter currentNotificationCenter] getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
    dispatch_async(dispatch_get_main_queue(), ^{
      BOOL changed = self.statusKnown && self.status != settings.authorizationStatus;
      self.status = settings.authorizationStatus;
      self.statusKnown = YES;
      if (changed) [self broadcast:@{@"type": @"authorization", @"status": StatusName(self.status)}];
      if (done) done();
    });
  }];
}

// Calls `done` with YES once notifications may be delivered. The first time,
// macOS asks the person; the answer may take a while.
- (void)authorize:(void (^)(BOOL granted))done {
  if (self.status != UNAuthorizationStatusNotDetermined) {
    done(self.status != UNAuthorizationStatusDenied);
    return;
  }
  [self.authorizationWaiters addObject:[done copy]];
  if (self.authorizationWaiters.count > 1) return;
  UNAuthorizationOptions options = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
  [[UNUserNotificationCenter currentNotificationCenter] requestAuthorizationWithOptions:options
                                                                      completionHandler:^(BOOL granted, NSError *error) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self refreshStatus:^{
        BOOL allowed = self.status != UNAuthorizationStatusDenied && self.status != UNAuthorizationStatusNotDetermined;
        NSArray *waiters = [self.authorizationWaiters copy];
        [self.authorizationWaiters removeAllObjects];
        [self broadcast:@{@"type": @"authorization", @"status": StatusName(self.status)}];
        for (void (^waiter)(BOOL) in waiters) waiter(allowed);
      }];
    });
  }];
}

- (void)show:(NSDictionary *)message from:(YAAMClient *)client seq:(id)seq {
  NSString *identifier = Text(message[@"id"], 200);
  if (!identifier.length) {
    [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"invalid"} to:client];
    return;
  }
  UNMutableNotificationContent *content = [UNMutableNotificationContent new];
  content.title = Text(message[@"title"], 1000);
  content.body = Text(message[@"body"], 4000);
  if (![message[@"sound"] isEqual:@NO]) content.sound = [UNNotificationSound defaultSound];
  NSString *thread = Text(message[@"thread"], 200);
  if (thread.length) content.threadIdentifier = thread;
  content.userInfo = @{
    @"client": client.identifier ?: @"",
    @"project": [message[@"project"] isKindOfClass:[NSString class]] ? Text(message[@"project"], 200) : client.project ?: @"",
    @"bundle": client.bundle ?: @"",
    @"pid": @(client.pid),
    @"conversationId": Text(message[@"conversationId"], 200),
    @"kind": Text(message[@"kind"], 64),
  };
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
  self.inflight[identifier] = request;
  BOOL asking = self.status == UNAuthorizationStatusNotDetermined;
  if (asking) {
    // macOS is asking the person: the notification is delivered after "Allow".
    [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES, @"pending": @YES, @"status": StatusName(self.status)} to:client];
  }
  [self authorize:^(BOOL granted) {
    if (self.inflight[identifier] != request) {
      if (!asking) [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"chat-opened"} to:client];
      return;
    }
    if (!granted) {
      [self.inflight removeObjectForKey:identifier];
      if (!asking) [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"denied", @"status": StatusName(self.status)} to:client];
      return;
    }
    [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:request withCompletionHandler:^(NSError *error) {
      dispatch_async(dispatch_get_main_queue(), ^{
        if (self.inflight[identifier] != request) {
          [[UNUserNotificationCenter currentNotificationCenter] removeDeliveredNotificationsWithIdentifiers:@[identifier]];
          [[UNUserNotificationCenter currentNotificationCenter] removePendingNotificationRequestsWithIdentifiers:@[identifier]];
        }
        [self.inflight removeObjectForKey:identifier];
        if (asking) return;
        if (error) [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @NO, @"reason": @"failed", @"error": error.localizedDescription ?: @""} to:client];
        else [self send:@{@"type": @"result", @"seq": seq ?: [NSNull null], @"ok": @YES, @"status": StatusName(self.status)} to:client];
      });
    }];
  }];
}

#pragma mark - Notification Center

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))completionHandler {
  if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
    UNNotificationRequest *request = response.notification.request;
    dispatch_async(dispatch_get_main_queue(), ^{ [self clicked:request]; });
  }
  completionHandler();
}

- (void)clicked:(UNNotificationRequest *)request {
  NSDictionary *info = request.content.userInfo ?: @{};
  NSString *chat = Text(info[@"conversationId"], 200);
  if (chat.length) [self clearChat:chat project:Text(info[@"project"], 200) client:Text(info[@"client"], 200) done:nil];
  Log(@"click: %@ (chat %@, client %@)", request.identifier, info[@"conversationId"], info[@"client"]);
  NSMutableDictionary *click = [@{@"type": @"click", @"id": request.identifier ?: @""} mutableCopy];
  for (NSString *key in @[@"conversationId", @"project", @"kind", @"client", @"bundle"]) {
    if ([info[key] isKindOfClass:[NSString class]]) click[key] = info[key];
  }
  if ([info[@"pid"] isKindOfClass:[NSNumber class]]) click[@"pid"] = info[@"pid"];
  click[@"at"] = @([NSDate date].timeIntervalSince1970);
  YAAMClient *target = [self clientForClick:click];
  if (target) {
    [self activate:target.pid bundle:target.bundle];
    [self send:click to:target];
    return;
  }
  // No YAAM process is connected: wake the one that posted it (it connects
  // again when activated) and keep the click for a while.
  [self.pendingClicks addObject:click];
  pid_t pid = [click[@"pid"] isKindOfClass:[NSNumber class]] ? (pid_t)[click[@"pid"] intValue] : 0;
  [self activate:pid bundle:click[@"bundle"]];
  [self scheduleIdleExit];
}

- (YAAMClient *)clientForClick:(NSDictionary *)click {
  YAAMClient *sameProject = nil, *any = nil;
  for (YAAMClient *client in self.clients) {
    if (!client.greeted) continue;
    if (client.identifier.length && [client.identifier isEqualToString:click[@"client"]]) return client;
    if (!sameProject && client.project.length && [client.project isEqualToString:click[@"project"]]) sameProject = client;
    if (!any) any = client;
  }
  return sameProject ?: any;
}

- (void)deliverPendingClicks {
  NSTimeInterval now = [NSDate date].timeIntervalSince1970;
  NSArray *clicks = [self.pendingClicks copy];
  [self.pendingClicks removeAllObjects];
  for (NSDictionary *click in clicks) {
    if (now - [click[@"at"] doubleValue] > kPendingClickLife) continue;
    YAAMClient *target = [self clientForClick:click];
    if (!target) {
      [self.pendingClicks addObject:click];
      continue;
    }
    [self activate:target.pid bundle:target.bundle];
    [self send:click to:target];
  }
}

// Hands the activation over to YAAM: macOS then brings its windows forward
// and switches to the Space that shows them. Since macOS 14 an application
// becomes active only when the active one yields to it: the click on the
// notification made the helper the application the person acted on, so it
// takes the activation and passes it on. LaunchServices then opens YAAM as a
// click on its Dock icon would, which also switches the Space; only when YAAM
// is the one process started from its bundle, so that no other process of
// the same application comes forward instead.
- (void)activate:(pid_t)pid bundle:(NSString *)bundle {
  NSRunningApplication *target = pid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
  if (!target && bundle.length) {
    for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
      if ([app.bundleURL.path isEqualToString:bundle]) {
        target = app;
        break;
      }
    }
  }
  if (!target) {
    Log(@"activate: no process (pid %d, bundle %@)", pid, bundle);
    return;
  }
  Log(@"activate: target %@, helper active %d, frontmost %@", Describe(target), NSApp.isActive, Describe([NSWorkspace sharedWorkspace].frontmostApplication));
  BOOL activated;
  if (@available(macOS 14.0, *)) {
    [NSApp activate];
    [NSApp yieldActivationToApplication:target];
    activated = [target activateFromApplication:[NSRunningApplication currentApplication] options:NSApplicationActivateAllWindows];
  } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    activated = [target activateWithOptions:NSApplicationActivateAllWindows | NSApplicationActivateIgnoringOtherApps];
#pragma clang diagnostic pop
  }
  Log(@"activate: handed over %d", activated);
  NSURL *url = target.bundleURL;
  NSUInteger instances = 0;
  for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
    if (url && [app.bundleURL.path isEqualToString:url.path]) instances += 1;
  }
  if (url && instances == 1) {
    NSWorkspaceOpenConfiguration *configuration = [NSWorkspaceOpenConfiguration configuration];
    configuration.activates = YES;
    configuration.addsToRecentItems = NO;
    configuration.promptsUserIfNeeded = NO;
    [[NSWorkspace sharedWorkspace] openApplicationAtURL:url configuration:configuration completionHandler:^(NSRunningApplication *app, NSError *error) {
      Log(@"activate: LaunchServices opened %@ (%@)", Describe(app), error.localizedDescription ?: @"no error");
    }];
  } else {
    Log(@"activate: LaunchServices not used (%lu processes of %@)", (unsigned long)instances, url.path);
  }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(800 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
    Log(@"activate: after 0.8 s, target active %d, frontmost %@", target.isActive, Describe([NSWorkspace sharedWorkspace].frontmostApplication));
  });
}

@end

int main(int argc, char *argv[]) {
  @autoreleasepool {
    NSString *socketPath = nil;
    pid_t launchOwner = 0;
    for (int index = 1; index < argc; index++) {
      if (strcmp(argv[index], "--window-state") == 0) return PrintWindowState(index + 1 < argc ? argv[index + 1] : NULL);
      if (strcmp(argv[index], "--version") == 0) {
        printf("%s\n", kHelperVersion.UTF8String);
        return 0;
      }
      if (strcmp(argv[index], "--socket") == 0 && index + 1 < argc) socketPath = [NSString stringWithUTF8String:argv[++index]];
      if (strcmp(argv[index], "--launch-owner") == 0 && index + 1 < argc) launchOwner = (pid_t)atoi(argv[++index]);
      if (strcmp(argv[index], "--log") == 0 && index + 1 < argc) LogPath = [NSString stringWithUTF8String:argv[++index]];
    }
    signal(SIGPIPE, SIG_IGN);
    NSApplication *application = [NSApplication sharedApplication];
    [application setActivationPolicy:NSApplicationActivationPolicyAccessory];
    YAAMNotifier *notifier = [[YAAMNotifier alloc] initWithSocketPath:socketPath.length ? socketPath : DefaultSocketPath()];
    notifier.launchOwner = launchOwner;
    application.delegate = notifier;
    [application run];
  }
  return 0;
}
