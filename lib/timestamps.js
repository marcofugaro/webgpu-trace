/**
 * The GPU's own timing of a page's passes from WebGPU timestamp queries, where Instruments doesn't run: Dawn on D3D12
 * on Windows, on Vulkan on Linux. It gives each recording in the shape of trace.js' readTrace, so the same summary,
 * report and Chrome trace follow.
 *
 *   const timer = installTimer() // before watchMemory, and before the page requests its adapter
 *   const { summary, missing, gpu, work } = await timeEffects(page, toggles, { timer, label, group: passGroup })
 *
 * Every render and compute pass the page begins while the timer runs gets `timestampWrites`, in place of any the page
 * gives it, into the next two slots of a ring: one query set per device, WebGPU's largest. Each submit resolves its
 * passes' slots and reads them back in a command buffer of the timer's, submitted right after the page's.
 *
 * The timestamps run on the GPU's clock. They're put on Node's hrtime with the tightest offset that puts every command
 * buffer's first pass at or after its submit: the passes keep their durations and gaps, and their frames come from
 * when the page submitted them, as with Instruments. Render passes run on one channel, `Render`: timestamps don't
 * split them into vertex and fragment work. Other processes' GPU work, copies and Dawn's own passes go untimed.
 */
import { globals } from 'webgpu'
import { BASELINE_FRAMES, intervalAfter, logFrames, recordFrames, summarizeTrace, workOf } from './trace.js'

// the page deletes the global `process` when it opens: import this module before
const nodeProcess = globalThis.process
const CHANNELS = ['Render', 'Compute']
const QUERIES = 4096 // the ring's slots, two a pass: a pass's are written over 2048 passes later
const PASSES = QUERIES / 2
const ALIGN = 256 // resolveQuerySet's destination offsets
const BYTES = QUERIES * 8 + ALIGN // a submit's resolved slots, in two ranges where they wrap
const LABEL = 'webgpu-trace timestamps'

/**
 * Starts adding timestamp queries to every device's passes, which then record between `start()` and `stop()`.
 * `supported` tells whether the page's device has them, null before it has a device, and `gpus` names its GPUs.
 */
export function installTimer() {
  const { GPUAdapter, GPUDevice, GPUCommandEncoder, GPUQueue, GPUBufferUsage, GPUMapMode } = globals
  const { requestDevice } = GPUAdapter.prototype
  const { createCommandEncoder, createBuffer, createQuerySet } = GPUDevice.prototype
  const { finish } = GPUCommandEncoder.prototype
  const { submit } = GPUQueue.prototype
  const devices = new WeakMap() // device or queue → its state
  const encoderState = new WeakMap() // command encoder → its device's state
  const encoderPasses = new WeakMap() // command encoder → its passes
  const bufferPasses = new WeakMap() // command buffer → its encoder's passes
  const gpus = new Set()
  let session = null // the recording, while the timer runs
  let encoders = 0
  let commandBuffers = 0
  let supported = null

  // the ring and its resolve buffer, made as the device is, so a device that can't make them leaves its passes as
  // they are
  const ringOf = async (device) => {
    device.pushErrorScope('out-of-memory')
    device.pushErrorScope('validation')
    const ring = {
      querySet: createQuerySet.call(device, { type: 'timestamp', count: QUERIES, label: LABEL }),
      resolve: createBuffer.call(device, {
        size: BYTES,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        label: LABEL,
      }),
    }
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()])
    return errors.some(Boolean) ? null : ring
  }

  GPUAdapter.prototype.requestDevice = async function (descriptor = {}) {
    const can = this.features?.has?.('timestamp-query') ?? false
    const features = [...(descriptor?.requiredFeatures ?? [])]
    if (can && !features.includes('timestamp-query')) features.push('timestamp-query')
    const device = await requestDevice.call(this, { ...descriptor, requiredFeatures: features })
    const ring = device.features.has('timestamp-query') ? await ringOf(device) : null
    // `seen` holds each slot's last value read: a pass whose slots still hold it wasn't timed
    const state = { device, ring, next: 0, reads: [], seen: new BigUint64Array(QUERIES) }
    supported = Boolean(supported || ring)
    const gpu = adapterName(this)
    if (gpu) gpus.add(gpu)
    devices.set(device, state)
    devices.set(device.queue, state)
    return device
  }

  GPUDevice.prototype.createCommandEncoder = function (...args) {
    const encoder = createCommandEncoder.apply(this, args)
    const state = devices.get(this)
    if (state) encoderState.set(encoder, state)
    return encoder
  }

  for (const [name, kind] of [
    ['beginRenderPass', 'Render'],
    ['beginComputePass', 'Compute'],
  ]) {
    const original = GPUCommandEncoder.prototype[name]
    GPUCommandEncoder.prototype[name] = function (descriptor = {}) {
      if (!session) return original.call(this, descriptor)
      const state = encoderState.get(this)
      if (!encoderPasses.has(this)) encoderPasses.set(this, [])
      // untimed, the pass still counts, so the page's passes match in order
      const pass = { encoder: ++encoders, kind, number: null }
      encoderPasses.get(this).push(pass)
      if (!state?.ring) return original.call(this, descriptor)
      pass.number = state.next++
      const slot = (pass.number % PASSES) * 2
      const timestampWrites = {
        querySet: state.ring.querySet,
        beginningOfPassWriteIndex: slot,
        endOfPassWriteIndex: slot + 1,
      }
      return original.call(this, { ...descriptor, timestampWrites })
    }
  }

  GPUCommandEncoder.prototype.finish = function (...args) {
    const buffer = finish.apply(this, args)
    const passes = encoderPasses.get(this)
    if (passes) bufferPasses.set(buffer, passes)
    return buffer
  }

  GPUQueue.prototype.submit = function (buffers) {
    const time = nodeProcess.hrtime.bigint()
    const result = submit.call(this, buffers)
    const state = devices.get(this)
    const own = session
    if (!state || !own) return result
    const timed = []
    for (const buffer of buffers ?? []) {
      // command buffers without passes count too: the page's copies run in them
      const commandBuffer = ++commandBuffers
      own.commits.push({ time: Number(time - own.epoch), commandBuffer, state })
      for (const pass of bufferPasses.get(buffer) ?? []) {
        own.encoders.push({ encoder: pass.encoder, commandBuffer, label: pass.kind })
        if (pass.number !== null) timed.push({ ...pass, commandBuffer })
      }
    }
    if (timed.length === 0) return result
    // the slots from the first pass to the last, those of a pass begun a ring ago written over, in two ranges where
    // they wrap
    const last = Math.max(...timed.map((pass) => pass.number))
    const kept = timed.filter((pass) => pass.number > last - PASSES)
    const first = Math.min(...kept.map((pass) => pass.number))
    const start = (first % PASSES) * 2
    const count = (last - first + 1) * 2
    const head = Math.min(count, QUERIES - start)
    const tail = count - head
    const tailOffset = Math.ceil((head * 8) / ALIGN) * ALIGN
    const bytes = tail > 0 ? tailOffset + tail * 8 : head * 8
    const usage = GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    const read = state.reads.pop() ?? createBuffer.call(state.device, { size: BYTES, usage, label: LABEL })
    const encoder = createCommandEncoder.call(state.device, { label: LABEL })
    encoder.resolveQuerySet(state.ring.querySet, start, head, state.ring.resolve, 0)
    if (tail > 0) encoder.resolveQuerySet(state.ring.querySet, 0, tail, state.ring.resolve, tailOffset)
    encoder.copyBufferToBuffer(state.ring.resolve, 0, read, 0, bytes)
    submit.call(this, [finish.call(encoder)])
    const done = read.mapAsync(GPUMapMode.READ, 0, bytes).then(() => {
      const values = new BigUint64Array(read.getMappedRange(0, bytes).slice(0))
      read.unmap()
      state.reads.push(read)
      // a slot's place in what was read
      const at = (index) => (index < head ? index : tailOffset / 8 + index - head)
      for (const { encoder, kind, number, commandBuffer } of kept) {
        const index = (number - first) * 2
        const [begin, end] = [values[at(index)], values[at(index + 1)]]
        const slot = (number % PASSES) * 2
        // a driver writes 0, or a time before the start, for a pass it didn't time
        if (begin === 0n || end < begin || begin === state.seen[slot]) continue
        state.seen.set([begin, end], slot)
        own.raw.push({ commandBuffer, encoder, channel: kind, begin, end, state })
      }
    })
    // a read that fails, as when the device is lost, fails the recording once it stops
    own.pending.push(done.catch((error) => (own.error ??= error)))
    return result
  }

  return {
    get supported() {
      return supported
    },
    get gpus() {
      return [...gpus]
    },
    start() {
      if (session) throw new Error('the timer already runs')
      session = { epoch: nodeProcess.hrtime.bigint(), commits: [], encoders: [], raw: [], pending: [], error: null }
    },
    // Stops timing and resolves, once the last timestamps are read, with the recording as readTrace gives one, times
    // in ns from its start, and the `error` a read failed with.
    async stop() {
      const own = session
      session = null
      if (!own) throw new Error("the timer doesn't run")
      await Promise.all(own.pending)
      const firsts = new Map() // command buffer → its first pass's begin
      for (const { commandBuffer, begin } of own.raw) {
        if (!(firsts.get(commandBuffer) <= begin)) firsts.set(commandBuffer, begin)
      }
      const offsets = new Map() // device state → the recording's ns minus the GPU's
      for (const { time, commandBuffer, state } of own.commits) {
        if (!firsts.has(commandBuffer)) continue
        const offset = BigInt(time) - firsts.get(commandBuffer)
        if (!(offsets.get(state) >= offset)) offsets.set(state, offset)
      }
      const intervals = own.raw
        .map(({ commandBuffer, encoder, channel, begin, end, state }) => ({
          commandBuffer,
          encoder,
          channel,
          start: Number(begin + offsets.get(state)),
          end: Number(end + offsets.get(state)),
        }))
        .sort((a, b) => a.start - b.start)
      return {
        epochs: [own.epoch],
        channels: CHANNELS,
        commits: own.commits.map(({ time, commandBuffer }) => ({ time, commandBuffer })),
        encoders: own.encoders,
        intervals,
        others: [],
        spills: [],
        thermal: [],
        tables: new Map(),
        failures: new Map(),
        error: own.error,
      }
    },
  }
}

// The adapter's GPU as Dawn names it, like `nvidia-geforce-rtx-4070`, or null: its description names the driver.
function adapterName(adapter) {
  const { device, vendor, architecture, description } = adapter.info ?? {}
  return device || [vendor, architecture].filter(Boolean).join(' ') || description || null
}

/**
 * trace.js' traceEffects with `timer`'s timestamps in place of Instruments: the same rounds, recordings and summary.
 * Each recording is read as it ends, so the page pauses only for its last timestamps. Returns
 * `{ summary, missing, gpu, work }`, `missing` empty and `gpu` null: the GPU's clock isn't sampled.
 */
export async function timeEffects(page, toggles, options) {
  const { timer, label, group, timeout = 120_000, log = () => {} } = options
  const { minRounds = 3, maxRounds = minRounds, tolerance = 0.1 } = options
  if (timer.supported === false) {
    throw new Error(`${timer.gpus.join(', ') || 'The GPU'} has no timestamp queries, which time the passes here`)
  }
  const chunks = []
  let pending = toggles
  let round = 0
  for (;;) {
    const first = chunks.length === 0
    const rounds = first ? Math.min(minRounds, maxRounds) : Math.min(2, maxRounds - round)
    page.resume()
    timer.start()
    const labels = label()
    const frameLog = logFrames(page, labels)
    let trace
    try {
      const baselineFrames = first ? BASELINE_FRAMES : 0
      await recordFrames(page, pending, frameLog, { rounds, firstRound: round, baselineFrames, timeout })
    } finally {
      frameLog.stop()
      labels.dispose()
      log('Reading the timestamps')
      await Promise.race([page.pause(), new Promise((resolve) => setTimeout(resolve, 2000))])
      trace = await timer.stop()
    }
    if (trace.error) throw new Error(`the GPU's timestamps couldn't be read: ${trace.error.message}`)
    if (trace.intervals.length === 0) throw new Error("the GPU wrote no timestamps for the page's passes")
    chunks.push({ trace, log: frameLog, passes: labels.passes, gpu: null })
    round += rounds
    const summary = summarizeTrace(chunks, { group, tolerance })
    const more = Math.min(2, maxRounds - round)
    // the toggles more rounds can settle, if their rounds stay as spread out
    pending = toggles.filter((toggle) => {
      const effect = summary.effects.find((other) => other.name === toggle.name)
      return !effect || (!effect.settled && intervalAfter(effect, more) <= tolerance)
    })
    if (pending.length === 0 || more <= 0) {
      page.resume()
      return { summary, missing: [], gpu: null, work: workOf(chunks, group) }
    }
    log(`Recording ${more} more rounds of ${pending.map((toggle) => toggle.name).join(', ')}`, { still: true })
  }
}
