/**
 * One frame of the page's GPU work captured to a Metal .gputrace, which Xcode's Metal Debugger opens, and profiled with
 * gpudebug where it runs: macOS's GPU debugger replays the frame and costs each shader on an Apple GPU from the M3 on.
 * gpudebug works through gputoolsserviced, which runs only in a GUI login session.
 *
 *   const profiling = profilingAvailable()
 *   await captureInChild({ page: 'index.html', output: '/tmp/page.gputrace', … }) // capture-page.js's options
 *   const { shaders, note } = await profileFrame('/tmp/page.gputrace') // where profiling.available
 *
 * The capture comes from MTLCaptureManager, through a small addon (metal-capture.m) built with Xcode's clang the first
 * time, into `cache`. It runs in a child process, which runs its main run loop as a Mac app does (pumpRunLoop), so the
 * run that times the page never has capture on.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = fileURLToPath(new URL('./metal-capture.m', import.meta.url))
const CHILD = fileURLToPath(new URL('./capture-page.js', import.meta.url))
// the page deletes the global `process` when it opens: import this module before
const nodeProcess = globalThis.process
const SHADER_SHARE = 0.9 // the costliest shaders that add up to this share of the frame are reported
const MOST_SHADERS = 12

/**
 * Whether gpudebug can profile shaders here, `{ available, reason }`: an Apple GPU from the M3 on, and gputoolsserviced
 * in reach. `reason` says what keeps it from running.
 */
export function profilingAvailable() {
  let chip = ''
  try {
    chip = execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' })
  } catch {}
  const generation = Number(/\bApple M(\d+)/.exec(chip)?.[1] ?? 0)
  if (generation < 3) {
    return { available: false, reason: "gpudebug profiles shaders on an Apple M3 or later, so this Mac's weren't." }
  }
  // gpudebug tells whether it reaches gputoolsserviced before it reads the trace, so an empty one does
  const folder = mkdtempSync(join(tmpdir(), 'webgpu-trace-'))
  const empty = join(folder, 'empty.gputrace')
  mkdirSync(empty)
  try {
    const check = ['--oneshot', '-q', '-t', empty, '-c', 'status']
    const { error, stdout = '', stderr = '' } = spawnSync('gpudebug', check, { encoding: 'utf8', timeout: 30_000 })
    if (error?.code === 'ENOENT') {
      return { available: false, reason: "This macOS has no gpudebug, which comes with macOS 27, to profile shaders." }
    }
    if (error?.code === 'ETIMEDOUT') {
      const reason =
        "gpudebug didn't answer in 30 s, so the shaders weren't profiled: a replay session cut short can hold its " +
        `replayer for hours. To free it, ${RECOVERY}.`
      return { available: false, reason }
    }
    if (error) return { available: false, reason: `gpudebug failed, so no shaders were profiled: ${error.message}.` }
    if (/cannot connect to gputoolsserviced/i.test(stdout + stderr)) {
      const reason =
        "gpudebug can't reach gputoolsserviced, which runs only in a GUI login session: run webgpu-trace from a " +
        'terminal there to cost each shader.'
      return { available: false, reason }
    }
    return { available: true, reason: null }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * Captures one frame of a page into a .gputrace in a child process, capture-page.js, with Metal capture on there only,
 * and resolves once it has exited. `options` are capture-page.js's; the child may take `timeout` ms for each of
 * loading, settling and capturing.
 */
export function captureInChild(options) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeProcess.execPath, [CHILD, JSON.stringify(options)], {
      env: { ...nodeProcess.env, MTL_CAPTURE_ENABLED: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let said = ''
    child.stderr.setEncoding('utf8').on('data', (text) => (said += text))
    const timer = setTimeout(() => child.kill('SIGKILL'), 4 * options.timeout)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return resolve()
      const last = said.trim().split('\n').at(-1)
      const late = `its process didn't finish in ${(4 * options.timeout) / 1000} s`
      reject(new Error(signal ? late : last || `exit ${code}`))
    })
  })
}

// The capture addon, built into `cache` once for each version of its source, and loaded once.
let loaded = null
export function addon(cache) {
  if (loaded) return loaded
  const source = readFileSync(SOURCE)
  const built = join(cache, `metal-capture-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.node`)
  if (!existsSync(built)) {
    mkdirSync(cache, { recursive: true })
    const frameworks = ['Metal', 'Foundation', 'CoreFoundation'].flatMap((name) => ['-framework', name])
    const flags = ['-dynamiclib', '-fobjc-arc', '-O2', ...frameworks, '-undefined', 'dynamic_lookup']
    execFileSync('xcrun', ['clang', ...flags, '-o', built, SOURCE], { stdio: ['ignore', 'ignore', 'pipe'] })
  }
  const module = { exports: {} }
  nodeProcess.dlopen(module, built)
  loaded = module.exports
  return loaded
}

/**
 * Runs this process's main run loop every 5 ms, as a Mac app runs it: Metal capture's link to gputoolsserviced goes
 * through it, and a capture-enabled process that never runs it, as Node never does, leaves gputoolsserviced answering
 * no one, gpudebug included, until the Mac restarts. Start it before the first Metal device; returns what stops it.
 */
export function pumpRunLoop(cache) {
  const timer = setInterval(addon(cache).pumpRunLoop, 5)
  return () => clearInterval(timer)
}

/**
 * Captures one of the page's frames to the .gputrace `output`, between two pauses of the page, and leaves it running.
 * MTL_CAPTURE_ENABLED=1 must have been set before the page requested its adapter.
 */
export async function captureFrame(page, output, { cache, timeout = 120_000 }) {
  if (existsSync(output)) throw new Error(`${output} already exists`)
  const { startCapture, stopCapture } = addon(cache)
  await page.pause()
  try {
    startCapture(output)
    // Dawn makes each next command buffer as it submits the last, before the capture started: submitting nothing
    // makes the next one inside it
    for (const device of page.devices) device.queue.submit([])
    // the frame that starts next pauses the page as it ends, and the GPU's work for it with it
    let parked = null
    page.onFrame = () => {
      page.onFrame = null
      parked = page.pause()
    }
    page.resume()
    await page.waitFor(() => parked !== null, { timeout })
    await parked
  } finally {
    page.onFrame = null
    stopCapture()
    page.resume()
  }
}

/**
 * The frame in the .gputrace `trace`, replayed and profiled with gpudebug, which writes the profile into the trace, as
 * `{ shaders, note }`. `shaders` are its costliest, adding up to SHADER_SHARE of the frame's GPU time, at most
 * MOST_SHADERS, from the costliest. Each is `{ name, stage, share, registers, spilled, instructions }`: its pipeline's
 * label, as three.js's or the page's own, its stage, its share of the frame from 0 to 1, its temporary registers, the
 * bytes a thread spills and its instructions, as compiled. Pipelines of the same name add up. `note` is null, or says
 * how to end a session gpudebug kept, which a failed profile's error also says. `gpudebug` is the program to run.
 */
export async function profileFrame(trace, { gpudebug = 'gpudebug' } = {}) {
  const call = (args, timeout) => run(gpudebug, args, timeout)
  let shaders
  try {
    shaders = await profileSession(trace, call)
  } catch (thrown) {
    const note = await endSessions(call)
    if (note && thrown instanceof Error) thrown.message += `. ${note}`
    throw thrown
  }
  return { shaders, note: await endSessions(call) }
}

// profileFrame's shaders, from a session it opens and leaves to endSessions
async function profileSession(trace, call) {
  const opened = await call(['-t', trace, '--timeout', '900', '-c', 'status'], STEP_MS.open)
  const id = /Session (\d+) created/.exec(opened)?.[1]
  if (!id) throw new Error(`gpudebug opened no session: ${opened.trim().split('\n')[0]}`)
  const session = (commands, timeout = STEP_MS.query) =>
    call(['-s', id, '--json', ...commands.flatMap((command) => ['-c', command])], timeout)
  // the replayer loads the trace in the background
  const loading = Date.now() + STEP_MS.open
  while (/"state"\s*:\s*"loading"/.test(await session(['status']))) {
    if (Date.now() > loading) throw new Error("gpudebug's replayer was still loading the frame")
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  const ran = jsonValues(await session(['profile run --embed'], STEP_MS.run)).find((value) => 'success' in value)
  if (!ran?.success) throw new Error(`gpudebug's profile run failed: ${ran?.notification ?? 'no result'}`)
  // a run's profile fills /performance once loaded by its index
  await session(['profile load 0'], STEP_MS.load)
  const listed = jsonValues(await session(['go /performance/shaders', 'list --all']))
  const listing = listed.findLast((value) => value.children)
  const shaders = (listing?.children ?? [])
    .map(({ name, values }) => ({ node: name, pipeline: values?.[1]?.value ?? '', share: values?.[2]?.value / 100 }))
    .filter((shader) => shader.share > 0)
    .sort((a, b) => b.share - a.share)
  // the details of the costliest, as many as could add up to SHADER_SHARE once same-named ones merge
  let sum = 0
  const costliest = shaders.filter((shader) => (sum += shader.share) - shader.share < SHADER_SHARE).slice(0, 40)
  for (const shader of costliest) {
    const values = jsonValues(await session(['go /performance/shaders', `info ${shader.node} --all`]))
    const details = values.findLast((value) => !value.children) ?? {}
    Object.assign(shader, {
      name: shaderName(shader.pipeline),
      stage: String(details.Stage ?? STAGES[shader.node.replace(/\d+$/, '')] ?? ''),
      registers: count(details['Temp registers']),
      spilled: count(details['Spilled bytes']),
      instructions: count(details.Instructions),
    })
  }
  return mergeShaders(costliest)
}

/**
 * Ends every gpudebug session, an earlier run's too, as the Mac replays one at a time and one left over blocks the
 * next. Resolves with null once gpudebug lists none, or with a note on how to end them.
 */
async function endSessions(call) {
  await call(['--terminate', 'all'], STEP_MS.query).catch(() => {})
  const listed = await call(['--list-sessions'], STEP_MS.query).catch((thrown) => thrown.message)
  if (/^No active sessions\.?$/m.test(listed)) return null
  const said = listed.trim().split('\n')[0]
  return `gpudebug may still hold a replay session, which blocks the next profile ("${said}"): ${RECOVERY}.`
}

// How long each of gpudebug's steps may take: a hung one fails the profile, not the run.
const STEP_MS = { open: 60_000, run: 300_000, load: 120_000, query: 30_000 }
// what frees gpudebug's replayer from a session that outlives its run
const RECOVERY = 'run `gpudebug --terminate all`, then `pkill -9 -f GPUToolsReplayService`'

/**
 * Runs gpudebug, `program`, with `args` and resolves with what it printed, or rejects after `timeout` ms. Its input is
 * a pipe, closed at once: with one left open, or /dev/null, gpudebug waits for commands there.
 */
function run(program, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: 'pipe' })
    child.stdin.end()
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    const timer = setTimeout(() => child.kill(), timeout)
    const fail = (said) => reject(new Error(`gpudebug's ${args.at(-1)} failed: ${said}`))
    child.on('error', (error) => {
      clearTimeout(timer)
      fail(error.message)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return resolve(stdout)
      const said = (stdout || stderr).trim().split('\n')[0]
      fail(signal ? `no answer in ${timeout / 1000} s` : said || `exit ${code}`)
    })
  })
}

// the stages gpudebug's shader names start with
const STAGES = { vert: 'vertex', frag: 'fragment', comp: 'compute', mesh: 'mesh', obj: 'object', tile: 'tile' }

// a whole number gpudebug printed, with its digits grouped by the locale or not
const count = (text) => Number(String(text ?? '0').replace(/\D/g, '') || 0)

/**
 * Each JSON value gpudebug printed, in order: its lists take a line each, its details several, and its errors are
 * plain text, left out.
 */
function jsonValues(text) {
  const values = []
  let depth = 0
  let start = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (char === '"' && depth > 0) quoted = true
    else if (char === '{' || char === '[') {
      if (depth++ === 0) start = i
    } else if ((char === '}' || char === ']') && depth > 0 && --depth === 0) {
      try {
        values.push(JSON.parse(text.slice(start, i + 1)))
      } catch {}
    }
  }
  return values
}

/**
 * A shader's name from its pipeline as gpudebug lists it, `@rps24 "Dawn_RenderPipeline_<label> (2)"`: the page's
 * label, three.js's material or compute node from its own labels, or the pipeline's kind and number without one.
 */
function shaderName(pipeline) {
  const label = /"(.*)"/.exec(pipeline)?.[1] ?? ''
  const name = label
    .replace(/ \(\d+\)$/, '')
    .replace(/^Dawn_(Render|Compute)Pipeline_?/, '')
    // three.js labels its pipelines renderPipeline_<material>_<id> and computePipeline_compute_<node>
    .replace(/^renderPipeline_(.+)_\d+$/, '$1')
    .replace(/^computePipeline_compute_(.+)$/, '$1')
  if (name) return name
  const [, kind, number] = /@(rps|cps)(\d+)/.exec(pipeline) ?? []
  return kind ? `${kind === 'rps' ? 'render' : 'compute'} pipeline ${number}` : pipeline
}

// Shaders of the same name and stage as one, from the costliest, as many as add up to SHADER_SHARE.
function mergeShaders(shaders) {
  const merged = new Map()
  for (const shader of shaders) {
    const key = `${shader.name}\0${shader.stage}`
    const other = merged.get(key)
    if (!other) merged.set(key, { ...shader })
    else {
      other.share += shader.share
      for (const field of ['registers', 'spilled', 'instructions']) other[field] = Math.max(other[field], shader[field])
    }
  }
  const sorted = [...merged.values()].sort((a, b) => b.share - a.share)
  let sum = 0
  return sorted
    .filter((shader) => (sum += shader.share) - shader.share < SHADER_SHARE)
    .slice(0, MOST_SHADERS)
    .map(({ name, stage, share, registers, spilled, instructions }) => ({
      name,
      stage,
      share,
      registers,
      spilled,
      instructions,
    }))
}
