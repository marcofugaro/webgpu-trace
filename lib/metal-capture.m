// A Node-API addon that captures the process's Metal work to a .gputrace document with MTLCaptureManager. Capture
// needs MTL_CAPTURE_ENABLED=1 in the environment before the process creates its first Metal device.
//
//   xcrun clang -dynamiclib -fobjc-arc -O2 -framework Metal -framework Foundation -framework CoreFoundation \
//     -undefined dynamic_lookup \
//     -o metal-capture.node metal-capture.m
//   const addon = { exports: {} }; process.dlopen(addon, 'metal-capture.node')
//   setInterval(addon.exports.pumpRunLoop, 5) // from before the first Metal device
//   addon.exports.startCapture('/tmp/frame.gputrace'); …; addon.exports.stopCapture()
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreFoundation/CoreFoundation.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The Node-API functions used, resolved from the node binary as the addon loads.
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
#define NAPI_AUTO_LENGTH SIZE_MAX
napi_status napi_create_function(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
napi_status napi_set_named_property(napi_env, napi_value, const char *, napi_value);
napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
napi_status napi_get_value_string_utf8(napi_env, napi_value, char *, size_t, size_t *);
napi_status napi_get_boolean(napi_env, bool, napi_value *);
napi_status napi_throw_error(napi_env, const char *, const char *);

static napi_value boolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

static napi_value fail(napi_env env, NSString *message) {
  napi_throw_error(env, NULL, message.UTF8String);
  return NULL;
}

// startCapture(path): captures every command queue of the default device, Dawn's on Apple silicon, into `path`.
static napi_value startCapture(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value argv[1];
    char path[4096];
    size_t length;
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if (argc < 1 || napi_get_value_string_utf8(env, argv[0], path, sizeof path, &length) != 0) {
      return fail(env, @"startCapture(path) takes the .gputrace's path");
    }
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    MTLCaptureManager *manager = [MTLCaptureManager sharedCaptureManager];
    if (![manager supportsDestination:MTLCaptureDestinationGPUTraceDocument]) {
      return fail(env, @"Metal capture is off: MTL_CAPTURE_ENABLED=1 wasn't set before the first Metal device");
    }
    MTLCaptureDescriptor *descriptor = [MTLCaptureDescriptor new];
    descriptor.captureObject = device;
    descriptor.destination = MTLCaptureDestinationGPUTraceDocument;
    descriptor.outputURL = [NSURL fileURLWithPath:@(path)];
    NSError *error = nil;
    if (![manager startCaptureWithDescriptor:descriptor error:&error]) {
      return fail(env, [NSString stringWithFormat:@"Metal capture didn't start: %@", error.localizedDescription]);
    }
    return boolean(env, true);
  }
}

// stopCapture(): ends the capture and writes the .gputrace, whole once it returns. False when none was running.
static napi_value stopCapture(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    MTLCaptureManager *manager = [MTLCaptureManager sharedCaptureManager];
    bool capturing = manager.isCapturing;
    if (capturing) [manager stopCapture];
    return boolean(env, capturing);
  }
}

// pumpRunLoop(): runs what waits on the main thread's run loop and dispatch queue, which Node never runs on its own.
static napi_value pumpRunLoop(napi_env env, napi_callback_info info) {
  CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, true);
  return boolean(env, true);
}

static void define(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function);
  napi_set_named_property(env, exports, name, function);
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  define(env, exports, "startCapture", startCapture);
  define(env, exports, "stopCapture", stopCapture);
  define(env, exports, "pumpRunLoop", pumpRunLoop);
  return exports;
}
