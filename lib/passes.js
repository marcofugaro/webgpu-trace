/**
 * The passes a page runs, in order, as `{ kind, label }`, to match them in the trace: a three.js renderer's named after
 * its scenes and render targets, any other page's by their own WebGPU labels. Compute passes also have `pipelines`, the
 * set of pipelines they run.
 *
 *   const labels = labelPasses(page, renderer) // labels.passes grows as the page renders
 *   labels.dispose()
 */

// Wraps methods, `target[name] = make(original)`, until `dispose()`.
function wrapper() {
  const restores = []
  const wrap = (target, name, make) => {
    const original = target?.[name]
    if (typeof original !== 'function') return
    const own = Object.prototype.hasOwnProperty.call(target, name)
    target[name] = make(original)
    restores.push(() => {
      if (own) target[name] = original
      else delete target[name]
    })
  }
  const dispose = () => {
    for (const restore of restores.reverse()) restore()
  }
  return { wrap, dispose }
}

// Gives `pass` the pipelines its compute pass `encoder` sets, through its prototype's setPipeline, wrapped by `wrap`
// once for each prototype.
function pipelinesOf(wrap) {
  const passOf = new WeakMap() // compute pass encoder → its pass
  const wrapped = new WeakSet()
  return (encoder, pass) => {
    pass.pipelines = new Set()
    passOf.set(encoder, pass)
    const prototype = Object.getPrototypeOf(encoder)
    if (!prototype || wrapped.has(prototype)) return
    wrapped.add(prototype)
    wrap(
      prototype,
      'setPipeline',
      (original) =>
        function (pipeline) {
          passOf.get(this)?.pipelines.add(pipeline)
          return original.call(this, pipeline)
        },
    )
  }
}

/**
 * Catches the first three.js WebGPURenderer the page makes, from whatever copy of three it loads, bundled or not: its
 * constructor sets `this.isWebGPURenderer = true`, which a setter on Object.prototype catches once. `onScene(scene)`
 * sees each scene it renders. Returns `{ renderer }`, null until the page makes one: set it up before the page loads.
 */
export function catchRenderer(onScene = () => {}) {
  const caught = { renderer: null }
  Object.defineProperty(Object.prototype, 'isWebGPURenderer', {
    configurable: true,
    set(value) {
      delete Object.prototype.isWebGPURenderer
      this.isWebGPURenderer = value
      if (value !== true) return
      caught.renderer = this
      const { render } = this
      this.render = function (scene, ...rest) {
        onScene(scene)
        return render.call(this, scene, ...rest)
      }
    },
  })
  return caught
}

/** The passes `renderer` (three.js), or else the page, runs; `dispose()` removes the wrappers. */
export const labelPasses = (page, renderer) => (renderer ? threePasses(renderer) : webgpuPasses(page))

/**
 * Every pass the page begins, `{ kind, label }`, listed as its command buffer is submitted: the GPU's order, which
 * matches the trace's encoders one to one. `name(kind, descriptor)` labels a pass as it begins, and its encoder carries
 * the label, so a captured frame's encoders name their passes too. `watch` gives compute passes their pipelines.
 */
function submittedPasses(wrap, encoderPrototype, queuePrototype, name, watch) {
  const passes = []
  const pending = new WeakMap() // a command encoder, then its command buffer → the passes begun on it
  for (const [method, kind] of [
    ['beginRenderPass', 'render'],
    ['beginComputePass', 'compute'],
  ]) {
    wrap(
      encoderPrototype,
      method,
      (original) =>
        function (descriptor) {
          const pass = { kind, label: name(kind, descriptor) }
          if (!pending.has(this)) pending.set(this, [])
          pending.get(this).push(pass)
          const labelled = pass.label === descriptor?.label ? descriptor : { ...descriptor, label: pass.label }
          const encoder = original.call(this, labelled)
          if (kind === 'compute' && encoder) watch(encoder, pass)
          return encoder
        },
    )
  }
  wrap(
    encoderPrototype,
    'finish',
    (original) =>
      function (...args) {
        const buffer = original.apply(this, args)
        if (pending.has(this)) pending.set(buffer, pending.get(this))
        return buffer
      },
  )
  wrap(
    queuePrototype,
    'submit',
    (original) =>
      function (buffers) {
        const list = [...(buffers ?? [])]
        for (const buffer of list) passes.push(...(pending.get(buffer) ?? []))
        return original.call(this, list)
      },
  )
  return passes
}

// Each pass as its descriptor labels it, else by its kind and number among the frame's unlabelled ones of that kind.
function webgpuPasses(page) {
  const { wrap, dispose } = wrapper()
  let frame = null
  let counts = {}
  const name = (kind, descriptor) => {
    if (page.frames !== frame) [frame, counts] = [page.frames, { render: 0, compute: 0 }]
    return descriptor?.label || `${kind} pass ${++counts[kind]}`
  }
  const passes = submittedPasses(wrap, GPUCommandEncoder.prototype, GPUQueue.prototype, name, pipelinesOf(wrap))
  return { passes, dispose }
}

// Each pass after the scene and render target three is rendering, or the kernel it computes. three also begins passes
// of its own: a render's later passes, as a framebuffer copy splits it or it draws layers, which take the render's
// name; mipmaps, after their texture; and clears, after their target.
function threePasses(renderer) {
  const { backend, inspector } = renderer
  const { wrap, dispose } = wrapper()
  const contexts = new Map() // render context → its label, from three's beginRender to its finishRender
  const sceneStack = []
  const names = [] // the labels of the passes three is beginning, innermost last
  // `make(...args)` names the passes `target[method]` begins while it runs
  const naming = (target, method, make) =>
    wrap(
      target,
      method,
      (original) =>
        function (...args) {
          names.push(make(...args))
          try {
            return original.apply(this, args)
          } finally {
            names.pop()
          }
        },
    )

  // three renders shadow maps inside the scene's pass: the inspector's calls nest the same way
  wrap(
    inspector,
    'beginRender',
    (original) =>
      function (...args) {
        sceneStack.push(sceneLabel(args[1], args[3]))
        return original.apply(this, args)
      },
  )
  wrap(
    inspector,
    'finishRender',
    (original) =>
      function (...args) {
        sceneStack.pop()
        return original.apply(this, args)
      },
  )
  naming(backend, 'beginRender', (context) => {
    contexts.set(context, sceneStack.at(-1) ?? 'render')
    return contexts.get(context)
  })
  naming(backend, 'copyFramebufferToTexture', (texture, context) => contexts.get(context) ?? 'render')
  naming(backend, 'finishRender', (context) => {
    const label = contexts.get(context) ?? 'render'
    contexts.delete(context)
    return label
  })
  naming(backend, 'beginCompute', (group) =>
    Array.isArray(group) && group.length > 1 ? `compute (${group.length} kernels)` : kernelLabel(group),
  )
  naming(backend.textureUtils, 'generateMipmaps', (texture) => `mipmaps → ${textureName(texture)}`)
  naming(backend, 'clear', (color, depth, stencil, context) => `clear → ${targetName(context?.renderTarget)}`)

  const encoderPrototype = Object.getPrototypeOf(backend.device.createCommandEncoder())
  const queuePrototype = Object.getPrototypeOf(backend.device.queue)
  const name = (kind, descriptor) => names.at(-1) ?? (descriptor?.label || `three.js ${kind} pass`)
  const passes = submittedPasses(wrap, encoderPrototype, queuePrototype, name, pipelinesOf(wrap))
  return { passes, dispose }
}

const targetName = (renderTarget) =>
  renderTarget
    ? renderTarget.texture?.name || renderTarget.depthTexture?.name || `${renderTarget.width}×${renderTarget.height}`
    : 'canvas'

const textureName = (texture) =>
  texture?.name || (texture?.image?.width ? `${texture.image.width}×${texture.image.height}` : 'texture')

function sceneLabel(scene, renderTarget) {
  const source = scene?.isQuadMesh
    ? scene.material?.name || scene.material?.type || 'quad'
    : scene?.name || scene?.type || 'scene'
  return `${source} → ${targetName(renderTarget)}`
}

function kernelLabel(computeNode) {
  if (Array.isArray(computeNode)) return kernelLabel(computeNode[0])
  return computeNode?.name || `kernel #${computeNode?.id} (${computeNode?.count} threads)`
}

// Passes into one effect's render targets share a row: `Bloom_mip1 → Bloom.mip1` counts as `Bloom`. A compute group's
// dispatch count can change from frame to frame (a sim's substeps), so `compute (85 kernels)` counts as `compute`.
const COMPUTE_GROUP = /^compute \(\d+ kernels\)$/
export function passGroup(label) {
  if (COMPUTE_GROUP.test(label)) return 'compute'
  const target = label.split(' → ')[1]
  return target?.includes('.') ? target.split('.')[0] : label
}
