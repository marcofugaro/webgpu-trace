/**
 * Opens a page of a project (files.js ROOT) in Node, with no browser and no dev server: happy-dom provides the DOM and
 * node-webgpu provides `navigator.gpu` (Dawn, the WebGPU implementation inside Chrome). The page's module
 * scripts load as native ES modules, its requests are read from disk the way Vite serves them (files.js),
 * its workers run on worker_threads (Worker.js) and its images decode with sharp (images.js).
 *
 *   const page = await openPage('examples/sky.html', { report: (kind, text) => console.log(kind, text) })
 *   await page.load() // module scripts ran and nothing loaded for 200 ms
 *   await page.wait(1500) // animation frames keep running meanwhile
 *   await page.waitFor(() => window.benchmark)
 *   page.modules // the module scripts' exports
 *
 * `report(kind, text)` receives the page's and its workers' uncaught exceptions ('exception'), console errors
 * ('console') and warnings ('warning'), failed requests ('network') and lost GPU devices ('crash').
 *
 * Unlike in a browser, 2D canvases draw nothing, nothing is laid out (sizes and offsets read 0) and CSS isn't
 * loaded. A page takes over the process's globals, so open one per process.
 */
import { GlobalWindow, PropertySymbol } from 'happy-dom'
import { create, globals } from 'webgpu'
import { readFileSync } from 'node:fs'
import { format } from 'node:util'
import './hooks.js'
import { ORIGIN, display, fileOf, installFetch, isNetworkIdle, moduleUrlOf, readUrl, track } from './files.js'
import { ImageBitmap, createImageBitmap, decodeImage, installImageUpload } from './images.js'
import { createWorkerClass } from './Worker.js'
import { AudioContext } from './audio.js'

// Node's own implementations, kept over happy-dom's.
const NATIVE = new Set(
  `setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask structuredClone
  performance console crypto WebAssembly process Buffer DOMException TextEncoder TextDecoder AbortController
  AbortSignal MessageChannel MessagePort MessageEvent BroadcastChannel atob btoa URL URLSearchParams Blob File
  FormData fetch Request Response Headers ReadableStream WritableStream TransformStream CompressionStream
  DecompressionStream WebSocket`.split(/\s+/),
)

// Chrome's, so libraries that branch on the browser take the path they take in Chrome.
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Node's clock, for node-page's own timing: the page's performance.now() can be pinned to its frames.
const now = performance.now.bind(performance)

const NODE_WARNING = /^\(node:\d+\) \w*Warning: /

const stackOf = (error) => (error instanceof Error ? error.stack : `Uncaught ${format(error)}`)

// A canvas's 'webgpu' context, rendering into a texture the size of the canvas.
class GPUCanvasContext {
  texture = null
  #configuration = null

  constructor(canvas) {
    this.canvas = canvas
  }

  configure(configuration) {
    this.#configuration = configuration
    this.texture?.destroy()
    this.texture = null
  }

  unconfigure() {
    this.configure(null)
  }

  getConfiguration() {
    return this.#configuration
  }

  getCurrentTexture() {
    if (!this.#configuration) throw new DOMException('The canvas context is not configured.', 'InvalidStateError')
    const { width, height } = this.canvas
    if (this.texture?.width !== width || this.texture?.height !== height) {
      this.texture?.destroy()
      const { device, format, usage = GPUTextureUsage.RENDER_ATTACHMENT, viewFormats = [] } = this.#configuration
      this.texture = device.createTexture({ size: [width, height], format, usage, viewFormats })
    }
    return this.texture
  }
}

// What a fresh 2D context reports; any other property is a method that does nothing.
const CONTEXT_2D_STATE = {
  fillStyle: '#000000',
  strokeStyle: '#000000',
  font: '10px sans-serif',
  globalAlpha: 1,
  globalCompositeOperation: 'source-over',
  lineWidth: 1,
  lineCap: 'butt',
  lineJoin: 'miter',
  miterLimit: 10,
  lineDashOffset: 0,
  textAlign: 'start',
  textBaseline: 'alphabetic',
  direction: 'inherit',
  letterSpacing: '0px',
  filter: 'none',
  imageSmoothingEnabled: true,
  imageSmoothingQuality: 'low',
  shadowBlur: 0,
  shadowColor: 'rgba(0, 0, 0, 0)',
  shadowOffsetX: 0,
  shadowOffsetY: 0,
}

function create2DContext(canvas) {
  const imageData = (width, height) => ({
    width,
    height,
    colorSpace: 'srgb',
    data: new Uint8ClampedArray(width * height * 4),
  })
  const methods = {
    getImageData: (x, y, width, height) => imageData(width, height),
    createImageData: (width, height) =>
      typeof width === 'object' ? imageData(width.width, width.height) : imageData(width, height),
    measureText: (text) => ({
      width: String(text).length * 6,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: String(text).length * 6,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createConicGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({ setTransform() {} }),
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    getLineDash: () => [],
    isPointInPath: () => false,
    isPointInStroke: () => false,
    getContextAttributes: () => ({ alpha: true, desynchronized: false, colorSpace: 'srgb', willReadFrequently: false }),
  }
  const noop = () => {}
  return new Proxy(
    { canvas, ...CONTEXT_2D_STATE, ...methods },
    {
      get: (target, key) => (key in target || typeof key === 'symbol' || key === 'then' ? target[key] : noop),
    },
  )
}

// `document.fonts` for pages that load web fonts before drawing text into a canvas.
class FontFace {
  constructor(family, source, descriptors = {}) {
    Object.assign(this, { style: 'normal', weight: 'normal', display: 'auto', ...descriptors, family, source })
    this.status = 'loaded'
    this.loaded = Promise.resolve(this)
  }

  load() {
    return this.loaded
  }
}

const fontSet = {
  status: 'loaded',
  ready: Promise.resolve(),
  add() {},
  delete: () => false,
  clear() {},
  has: () => false,
  check: () => true,
  load: async () => [],
  forEach() {},
  addEventListener() {},
  removeEventListener() {},
  [Symbol.iterator]: function* () {},
}

/**
 * Opens `path` (relative to the project root, query string allowed) and starts its animation frames.
 * `width` and `height` are the window's in CSS pixels, `pixelRatio` its devicePixelRatio. `frameInterval` is the least
 * time between frames in ms (0 = as fast as the GPU finishes them). `gpuFlags` go to node-webgpu's `create()`, like
 * Chrome's command-line Dawn toggles, such as 'disable-dawn-features=timestamp_quantization'.
 * `clock: 'pinned'` gives the page a clock that advances exactly one frame interval (or 1/60 s) per frame, in its
 * animation frame timestamps and its performance.now(): a page that steps a simulation by elapsed time then does the
 * same work in every frame, however long the GPU takes. Workers keep the real clock. `framesInFlight` frames' GPU work
 * may still run when the next frame starts: 1 waits for each frame's, 2 lets the CPU prepare the next frame while the
 * GPU draws this one, as Chrome does.
 */
export async function openPage(
  path,
  {
    width = 1280,
    height = 720,
    pixelRatio = 1,
    frameInterval = 1000 / 60,
    clock = 'real',
    report = () => {},
    gpuFlags = [],
    framesInFlight = 1,
  } = {},
) {
  const url = new URL(path, `${ORIGIN}/`)

  /* ── Errors ── */

  const nodeError = console.error.bind(console)
  console.error = (...args) => {
    const text = format(...args)
    // Node's own process warnings aren't the page's.
    if (NODE_WARNING.test(text)) return nodeError(text)
    // happy-dom's echo of a failed <img> load, already reported as 'network'.
    if (/^GET \S+ \d{3} \(.*\)\.$/.test(text)) return
    report('console', text)
  }
  console.warn = (...args) => report('warning', format(...args))
  console.assert = (condition, ...args) => condition || report('console', format('Assertion failed:', ...args))
  process.on('uncaughtException', (error) => report('exception', stackOf(error)))
  process.on('unhandledRejection', (error) => report('exception', stackOf(error)))

  /* ── WebGPU ── */

  Object.assign(globalThis, globals)
  installImageUpload(GPUQueue)
  const devices = new Set()
  const { requestDevice } = GPUAdapter.prototype
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args)
    devices.add(device)
    // Chrome logs uncaptured WebGPU errors as console warnings (and three.js logs them again, as errors).
    device.addEventListener('uncapturederror', (event) => report('warning', event.error.message))
    device.lost.then((info) => {
      devices.delete(device)
      if (info.reason !== 'destroyed') report('crash', `WebGPU device lost: ${info.message}`)
    })
    return device
  }
  const gpu = create(gpuFlags)

  /* ── DOM ── */

  const contexts = new WeakMap()
  const canvasAdapter = {
    getContext({ canvas }, type) {
      if (!contexts.has(canvas)) {
        if (type === 'webgpu') {
          contexts.set(canvas, new GPUCanvasContext(canvas))
        } else if (type === '2d') {
          contexts.set(canvas, create2DContext(canvas))
        } else {
          return null
        }
      }
      const context = contexts.get(canvas)
      return (type === 'webgpu') === context instanceof GPUCanvasContext ? context : null
    },
    toDataURL: () => 'data:,',
    toBlob: (caller, callback) => callback(new Blob([], { type: 'image/png' })),
  }

  // happy-dom's own requests: <img> loads and XMLHttpRequest.
  const serve = async (request, window) => {
    const hit = await track(readUrl(request.url))
    if (!hit) return
    if (hit.status !== 200) {
      report('network', `HTTP ${hit.status}  ${display(request.url)}`)
    } else if (hit.type?.startsWith('image/') && !(await track(decodeImage(request.url, hit.body)))) {
      return new window.Response(null, { status: 415, statusText: 'Undecodable image' })
    }
    return new window.Response(hit.body ?? null, {
      status: hit.status,
      headers: hit.type ? { 'Content-Type': hit.type } : {},
    })
  }

  const window = new GlobalWindow({
    url: url.href,
    width,
    height,
    console,
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
      disableIframePageLoading: true,
      enableImageFileLoading: true,
      navigator: { userAgent: USER_AGENT },
      canvasAdapter,
      fetch: { interceptor: { beforeAsyncRequest: ({ request, window }) => serve(request, window) } },
    },
  })

  for (const key of Reflect.ownKeys(window)) {
    if (key === 'constructor' || NATIVE.has(key)) continue
    const current = Object.getOwnPropertyDescriptor(globalThis, key)
    if (current?.configurable === false) continue
    const descriptor = Object.getOwnPropertyDescriptor(window, key)
    if ('value' in descriptor && descriptor.value === current?.value) continue
    if (descriptor.value === window) descriptor.value = globalThis
    Object.defineProperty(globalThis, key, { ...descriptor, configurable: true })
  }
  window.document[PropertySymbol.defaultView] = globalThis

  let frameCallbacks = []
  const cancelled = new Set()
  let lastFrameId = 0
  const define = (key, value) =>
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: true })
  define('window', globalThis)
  define('self', globalThis)
  define('crossOriginIsolated', true)
  define('devicePixelRatio', pixelRatio)
  define('requestAnimationFrame', (callback) => {
    frameCallbacks.push({ id: ++lastFrameId, callback })
    return lastFrameId
  })
  define('cancelAnimationFrame', (id) => cancelled.add(id))
  define('createImageBitmap', createImageBitmap)
  define('ImageBitmap', ImageBitmap)
  define('FontFace', FontFace)
  define('AudioContext', AudioContext)
  define('Worker', createWorkerClass(report))
  Object.defineProperty(document, 'fonts', { value: fontSet, configurable: true })
  Object.defineProperty(navigator, 'gpu', { value: gpu, configurable: true })
  installFetch(report)

  /* ── Frames ── */

  // The pinned clock: real time passes while a frame's callbacks run and stands still from their end to the next
  // frame, which starts one step later. The GPU work and the waits between frames take no time on it.
  const pinned = clock === 'pinned'
  const step = frameInterval || 1000 / 60
  let frameTime = now() // the page's time when the current frame began
  let runningSince = null // the real time the current frame's callbacks began, or null between frames
  let stoppedAt = frameTime // the page's time between frames
  const pageNow = () => (runningSince === null ? stoppedAt : frameTime + now() - runningSince)
  if (pinned) Object.defineProperty(performance, 'now', { value: pageNow, writable: true, configurable: true })

  let frames = 0
  let open = true
  let frameHook = null
  const gpuIdle = () => Promise.all([...devices].map((device) => device.queue.onSubmittedWorkDone().catch(() => {})))
  const drawing = [] // the frames' GPU work, oldest first
  const run = async () => {
    while (open) {
      const start = now()
      if (pinned) {
        // callbacks that ran past the step push the next frame back, as a dropped frame does
        frameTime = Math.max(frameTime + step, stoppedAt)
        runningSince = start
      }
      const callbacks = frameCallbacks
      frameCallbacks = []
      if (callbacks.length > 0) frameHook?.()
      for (const { id, callback } of callbacks) {
        if (cancelled.has(id)) continue
        try {
          callback(pinned ? frameTime : start)
        } catch (error) {
          report('exception', stackOf(error))
        }
      }
      if (pinned) {
        stoppedAt = pageNow()
        runningSince = null
      }
      cancelled.clear()
      if (callbacks.length > 0) frames++
      drawing.push(gpuIdle())
      while (drawing.length >= framesInFlight) await drawing.shift()
      await sleep(Math.max(0, frameInterval - (now() - start)))
    }
  }

  /* ── Page ── */

  document.write(readFileSync(fileOf(url), 'utf8'))
  // As in a browser, the page's code finds no `process`: libraries that sniff it (Emscripten builds, for one)
  // would take their Node code path otherwise.
  delete globalThis.process
  let modules = []
  const evaluated = Promise.all(
    [...document.querySelectorAll('script[type="module"]')].map((script) => {
      const src = script.getAttribute('src')
      if (!src) return report('warning', 'node-page runs module scripts with a src only; skipped an inline one')
      const file = fileOf(new URL(src, location.href))
      return import(moduleUrlOf(file)).catch((error) => report('exception', stackOf(error)))
    }),
  ).then((namespaces) => (modules = namespaces.filter(Boolean)))
  run()

  const withTimeout = async (promise, ms, message) => {
    let timer
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** Animation frames run so far. */
    get frames() {
      return frames
    },

    /** A function called as each animation frame starts, before the page's callbacks, or null. */
    set onFrame(callback) {
      frameHook = callback
    },

    /** The exports of the page's module scripts that have run, in the page's order. */
    get modules() {
      return modules
    },

    /** Resolves once the module scripts have finished running and nothing has loaded for `idle` ms. */
    async load({ timeout = 120_000, idle = 200 } = {}) {
      const deadline = now() + timeout
      await withTimeout(evaluated, timeout, `Module scripts still running after ${timeout / 1000} s`)
      while (!isNetworkIdle(idle)) {
        if (now() > deadline) throw new Error(`Still loading after ${timeout / 1000} s`)
        await sleep(50)
      }
    },

    /** Resolves once `predicate()` returns true, checked between frames. */
    async waitFor(predicate, { timeout = 60_000 } = {}) {
      const deadline = now() + timeout
      while (!predicate()) {
        if (now() > deadline) throw new Error(`Timed out after ${timeout / 1000} s waiting for ${predicate}`)
        await sleep(Math.min(16, frameInterval))
      }
    },

    wait: sleep,

    close() {
      open = false
      if (pinned) delete performance.now
    },
  }
}
