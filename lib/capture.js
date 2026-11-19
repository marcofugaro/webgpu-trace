/**
 * One frame of the page's GPU work captured to a Metal .gputrace, which Xcode's Metal Debugger opens, and profiled with
 * gpudebug where it runs: macOS's GPU debugger replays the frame and costs each shader on an Apple GPU from the M3 on.
 * gpudebug works through gputoolsserviced, which runs only in a GUI login session, and needs Developer Mode.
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
const SHADER_SHARE = 0.9 // the costliest shaders that add up to this share of the shaders' GPU time are reported
const MOST_SHADERS = 12

/**
 * Whether gpudebug can profile shaders here, `{ available, reason }`: an Apple GPU from the M3 on, Developer Mode, and
 * gputoolsserviced in reach. `reason` says what keeps it from running.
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
  if (!developerMode()) {
    const reason =
      "Developer Mode is off for this user, so the shaders weren't profiled: the GPU tools would wait on a password " +
      "dialog a terminal can't show, and stay stuck until it's answered. Turn it on with `sudo DevToolsSecurity " +
      '-enable`, as an admin or a member of _developer.'
    return { available: false, reason }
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
    // the empty trace leaves a session that never loads, until its idle timeout, even with --oneshot
    spawnSync('gpudebug', ['--terminate', 'all'], { timeout: 30_000 })
    return { available: true, reason: null }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * Whether the GPU tools reach this user's processes without a password: Developer Mode on, and the user an admin or a
 * member of _developer. Otherwise the capture asks for one in a dialog on the Mac's screen, and gputoolsserviced
 * answers no one until it's dismissed.
 */
function developerMode() {
  try {
    const status = execFileSync('/usr/sbin/DevToolsSecurity', ['-status'], { encoding: 'utf8', timeout: 10_000 })
    const groups = execFileSync('id', ['-Gn'], { encoding: 'utf8' }).split(/\s+/)
    return /\benabled\b/.test(status) && (groups.includes('admin') || groups.includes('_developer'))
  } catch {
    return false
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
 * `{ shaders, note }`. `shaders` are its costliest, adding up to SHADER_SHARE of their GPU time, at most MOST_SHADERS,
 * from the costliest. Each is `{ name, stage, ms, how, registers, spilled, instructions }`: its pipeline's label, as
 * three.js's or the page's own, its stage, its GPU time in a frame and how it was timed (anchorTimes), its temporary
 * registers, the bytes a thread spills and its instructions, as compiled. Pipelines of the same name add up. `passes`
 * are summarizeTrace's, which give the shaders their time, and `group` merges a pass label into its row, as they do.
 * `note` is null, or says how to end a session gpudebug kept, which a failed profile's error also says. `gpudebug` is
 * the program to run.
 */
export async function profileFrame(trace, { passes = [], group = (label) => label, gpudebug = 'gpudebug' } = {}) {
  const call = (args, timeout) => run(gpudebug, args, timeout)
  let shaders
  try {
    shaders = await profileSession(trace, call, { passes, group })
  } catch (thrown) {
    const note = await endSessions(call)
    if (note && thrown instanceof Error) thrown.message += `. ${note}`
    throw thrown
  }
  return { shaders, note: await endSessions(call) }
}

// profileFrame's shaders, from a session it opens and leaves to endSessions
async function profileSession(trace, call, { passes, group }) {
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
  // the GPU's clocks held high, and its passes one at a time: with the default clocks, each pass's time varies by
  // half from run to run, while held high it stays within 1%, a few % from Instruments'. A frame's first profile runs
  // cold, a pass sometimes ten times slower, so a second one is read.
  const profile = 'profile run --gpu-state high --exec serial --embed'
  for (let run = 0; run < 2; run++) {
    const ran = jsonValues(await session([profile], STEP_MS.run)).find((value) => 'success' in value)
    if (!ran?.success) throw new Error(`gpudebug's profile run failed: ${ran?.notification ?? 'no result'}`)
  }
  // a run's profile fills /performance once loaded by its index, the last one listed, as a trace profiled before keeps
  // its earlier ones; `profile load` without one says the profile is loaded and leaves /performance empty
  const plain = (commands) => call(['-s', id, ...commands.flatMap((command) => ['-c', command])], STEP_MS.query)
  const embedded = [...(await plain(['profile list'])).matchAll(/^\s*\[(\d+)\]/gm)].map(([, index]) => Number(index))
  await session([`profile load ${embedded.length ? Math.max(...embedded) : 0}`], STEP_MS.load)
  const times = anchorTimes(await replayedEncoders(session, plain), passes, group)
  const total = [...times.values()].reduce((sum, { ms }) => sum + ms, 0)
  const listed = jsonValues(await session(['go /performance/shaders', 'list --all']))
  const listing = listed.findLast((value) => value.children)
  const shaders = (listing?.children ?? [])
    .map(({ name, values }) => {
      const pipeline = values?.[1]?.value ?? ''
      const time = times.get(`${pipelineId(pipeline)} ${STAGES[name.replace(/\d+$/, '')]}`)
      return { node: name, pipeline, ms: time?.ms ?? 0, how: time?.how }
    })
    .filter((shader) => shader.ms > 0)
    .sort((a, b) => b.ms - a.ms)
  // the details of the costliest, as many as could add up to SHADER_SHARE once same-named ones merge
  let sum = 0
  const costliest = shaders.filter((shader) => (sum += shader.ms) - shader.ms < SHADER_SHARE * total).slice(0, 40)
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
  return mergeShaders(costliest, total)
}

/**
 * The replayed frame's encoders, as `{ label, cells }`: the encoder's label as Metal has it, like
 * `Dawn_ComputePassEncoder_sim pass`, and its replayed time in each stage, split among the pipelines of its commands,
 * as `{ pipeline, stage, ms }`. gpudebug's Cost is a share of the instructions the GPU ran, which a shader of few
 * instructions in a long loop barely registers, so it only splits an encoder's time among its commands, evenly where
 * they have none. `session` and `plain` send commands to the session, with JSON output and without.
 */
async function replayedEncoders(session, plain) {
  // the JSON listing's values come without their columns' names, which the plain listing's header has
  const plainListing = await plain(['go /performance/encoders', 'list --all'])
  const header = plainListing.split('\n').find((line) => /^Name\s/.test(line))
  const columns = (header ?? '').trim().split(/\s{2,}/).slice(1, -1).map((column) => column.toLowerCase())
  const stages = new Set(Object.values(STAGES))
  const listed = jsonValues(await session(['go /performance/encoders', 'list --all']))
  const encoders = listed.findLast((value) => value.children)?.children ?? []
  if (!encoders.length || !columns.some((column) => stages.has(column))) {
    throw new Error("gpudebug's profile has no encoder times")
  }
  // go lists the node it goes to, maybe in part, then list lists all of it: two listings an encoder, the second whole
  const listings = jsonValues(
    await session(encoders.flatMap(({ name }) => [`go /performance/encoders/${name}/commands`, 'list --all'])),
  ).filter((value) => value.children)
  if (listings.length !== 2 * encoders.length) throw new Error("gpudebug didn't list every encoder's commands")
  const commands = listings.filter((_, i) => i % 2 === 1)
  return encoders.map((encoder, i) => {
    const pipelines = commands[i].children.map(({ values }) => ({
      pipeline: pipelineId(values?.[1]?.value),
      cost: Number(values?.[2]?.value) || 0,
    }))
    const cost = pipelines.reduce((sum, { cost }) => sum + cost, 0)
    const cells = new Map()
    columns.forEach((stage, column) => {
      const ms = stages.has(stage) ? duration(encoder.values?.[column]?.value) : 0
      if (!ms) return
      for (const { pipeline, cost: part } of pipelines) {
        const key = `${pipeline} ${stage}`
        const cell = cells.get(key) ?? { pipeline, stage, ms: 0 }
        cell.ms += ms * (cost > 0 ? part / cost : 1 / pipelines.length)
        cells.set(key, cell)
      }
    })
    return { label: String(encoder.values?.[0]?.value ?? '').replace(/^"|"$/g, ''), cells: [...cells.values()] }
  })
}

// the GPU channel Instruments times each stage on
const CHANNEL_OF = {
  vertex: 'Vertex',
  object: 'Vertex',
  mesh: 'Vertex',
  fragment: 'Fragment',
  tile: 'Fragment',
  compute: 'Compute',
}
// how a shader was timed, from the most sure
const HOW = ['measured', 'split', 'replay']

/**
 * Each pipeline's GPU time in each stage, as a Map from `<pipeline> <stage>`, like `@cps1 compute`, to `{ ms, how }`.
 * A replayed encoder whose label names one of Instruments' `passes` (summarizeTrace's, merged by `group`) gets a part
 * of that pass's time: each of the pass's channels goes to the pipelines that ran on it, by their replayed time. `how`
 * is 'measured' for a pipeline that had a channel of a pass to itself, 'split' for one that shared it, and 'replay'
 * for one whose encoder names no pass, which keeps its replayed time.
 */
export function anchorTimes(encoders, passes, group) {
  const rows = new Map(passes.map((pass) => [pass.label, { pass, cells: [] }]))
  // a row of passes Dawn ran in one encoder, `light pass + heavy pass`, also takes each of them, where the capture
  // ran them in encoders of their own; a pass named in more than one row takes none
  const rowsOfPart = new Map()
  for (const row of rows.values()) {
    for (const part of row.pass.label.split(' + ')) rowsOfPart.set(part, [...(rowsOfPart.get(part) ?? []), row])
  }
  const rowOf = (key) => {
    if (rows.has(key)) return rows.get(key)
    const only = (part) => (rowsOfPart.get(part)?.length === 1 ? rowsOfPart.get(part)[0] : null)
    const found = new Set(key.split(' + ').map(only))
    return found.size === 1 && !found.has(null) ? [...found][0] : undefined
  }
  const times = new Map()
  const add = ({ pipeline, stage }, ms, how) => {
    const key = `${pipeline} ${stage}`
    const time = times.get(key) ?? { ms: 0, how: HOW[0] }
    time.ms += ms
    if (HOW.indexOf(how) > HOW.indexOf(time.how)) time.how = how
    times.set(key, time)
  }
  for (const { label, cells } of encoders) {
    const row = rowOf(passOf(label, group))
    if (row) row.cells.push(...cells)
    else for (const cell of cells) add(cell, cell.ms, 'replay')
  }
  const keyOf = ({ pipeline, stage }) => `${pipeline} ${stage}`
  const replayed = (cells) => cells.reduce((sum, cell) => sum + cell.ms, 0)
  for (const { pass, cells } of rows.values()) {
    if (!cells.length) continue
    // the pass's channels, scaled to add up to its time, as medians don't add up
    const channels = Object.entries(pass.channels ?? {})
    const sum = channels.reduce((total, [, ms]) => total + ms, 0)
    let left = sum > 0 ? 0 : pass.ms
    for (const [channel, ms] of channels) {
      const real = sum > 0 ? (ms * pass.ms) / sum : 0
      const own = cells.filter((cell) => CHANNEL_OF[cell.stage] === channel)
      if (replayed(own) <= 0) {
        left += real
        continue
      }
      const how = new Set(own.map(keyOf)).size === 1 ? 'measured' : 'split'
      for (const cell of own) add(cell, (real * cell.ms) / replayed(own), how)
    }
    // a channel's time that no replayed pipeline ran on goes to all of the pass's, by their replayed time
    if (left > 0 && replayed(cells) > 0) {
      const how = new Set(cells.map(keyOf)).size === 1 ? 'measured' : 'split'
      for (const cell of cells) add(cell, (left * cell.ms) / replayed(cells), how)
    }
  }
  return times
}

/**
 * The pass an encoder is, as summarizeTrace's passes name it, by its label: Dawn labels a pass's encoder
 * Dawn_<kind>PassEncoder_<label>, and runs consecutive compute passes in one, their labels joined by ' & '.
 */
function passOf(label, group) {
  const parts = label.split(' & ').map((part) => part.replace(/^Dawn_(Render|Compute)PassEncoder_?/, ''))
  return [...new Set(parts.map(group))].join(' + ')
}

// a pipeline's id in gpudebug's listings, like @cps1 in `@cps1 "Dawn_ComputePipeline_spill"`
const pipelineId = (text) => /@[a-z]+\d+/.exec(String(text ?? ''))?.[0] ?? ''

// a time gpudebug printed, like `17.8278 ms` or `71.96µs`, in ms; 0 where there's none
function duration(text) {
  const [, number, unit] = /([\d.,]+)\s*(µs|us|ms|s)\b/.exec(String(text ?? '')) ?? []
  if (!number) return 0
  // a decimal comma where the locale has one, and no grouping
  const value = Number(number.includes('.') ? number.replace(/,/g, '') : number.replace(',', '.'))
  return value * { µs: 1e-3, us: 1e-3, ms: 1, s: 1e3 }[unit]
}

/**
 * Ends every gpudebug session, an earlier run's too, as the Mac replays one at a time and one left over blocks the
 * next. Resolves with null once gpudebug lists none, or with a note on how to end them. A terminated session stays
 * listed for a moment, in an error state, and `--terminate all` can leave one of several running while it says it
 * ended them all, so it's sent again until the list empties, for up to END_MS.
 */
async function endSessions(call) {
  const until = Date.now() + END_MS
  let listed
  do {
    await call(['--terminate', 'all'], STEP_MS.query).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 500))
    listed = await call(['--list-sessions'], STEP_MS.query).catch((thrown) => thrown.message)
    if (/^No active sessions\.?$/m.test(listed)) return null
  } while (Date.now() < until)
  // the first session's row, under the list's header
  const lines = listed.trim().split('\n')
  const said = (/^ID\s/.test(lines[0]) ? lines[1] : lines[0])?.replace(/\s+/g, ' ') ?? ''
  return `gpudebug may still hold a replay session, which blocks the next profile ("${said}"): ${RECOVERY}.`
}

// how long a terminated session may stay listed
const END_MS = 10_000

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

// Shaders of the same name and stage as one, from the costliest, as many as add up to SHADER_SHARE of `total` ms.
function mergeShaders(shaders, total) {
  const merged = new Map()
  for (const shader of shaders) {
    const key = `${shader.name}\0${shader.stage}`
    const other = merged.get(key)
    if (!other) merged.set(key, { ...shader })
    else {
      other.ms += shader.ms
      if (HOW.indexOf(shader.how) > HOW.indexOf(other.how)) other.how = shader.how
      for (const field of ['registers', 'spilled', 'instructions']) other[field] = Math.max(other[field], shader[field])
    }
  }
  const sorted = [...merged.values()].sort((a, b) => b.ms - a.ms)
  let sum = 0
  return sorted
    .filter((shader) => (sum += shader.ms) - shader.ms < SHADER_SHARE * total)
    .slice(0, MOST_SHADERS)
    .map(({ name, stage, ms, how, registers, spilled, instructions }) => ({
      name,
      stage,
      ms,
      how,
      registers,
      spilled,
      instructions,
    }))
}
