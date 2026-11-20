/**
 * The trace's report: GPU time per frame and each channel's share of it, split by pass, then per pass and per effect,
 * as bars on a scale that runs past the 16.67 ms of a 60 fps frame, marked │, and fits the longest, then its warnings
 * and notes, fitted to the terminal's width.
 *
 *   console.log(formatTrace(summary, { title, fps, notes, warnings }))
 *
 * `fps` is the page's frames a second without the recording, which costs CPU time; summary.fps, with it, shows too
 * where the two differ. `clockBound` marks it as held back by the GPU's clock. `limits`, trace.js traceCounters' Map,
 * adds what keeps each pass busiest, with the registers its shaders spill, and `threads`, registers.js's Map, the
 * compute passes whose kernels' registers hold a threadgroup to fewer threads. `shaders` and `heatmaps`, capture.js
 * profileFrame's, add the costliest shaders and where on screen the longest render passes spend their time, and
 * `memory`, memory.js's, the GPU memory the page's resources hold.
 */
import { BOUND, KINDS, boundOf, kindOf } from '../limiters.js'
import { COLUMNS, chalk, heading, item, widthOf } from './style.js'

const BUDGET_MS = 1000 / 60
const INDENT = '    '
const LIMIT_SHARE = 0.03 // the share of the frame a pass takes to get a line on what limits it
const OWN = "copies and Dawn's own passes"
const CHANNELS = ['Vertex', 'Fragment', 'Compute']
const OWN_FILLS = 6 // the largest passes, each in a fill of its own; the rest share one
// each fill draws `count` cells: with color a ▆ in it, which leaves a gap between rows, without it a pattern; its
// swatch marks it in a legend. The rest of the passes share a terracotta, a color used nowhere else
const COLORS = [chalk.cyan, chalk.magenta, chalk.yellow, chalk.blue, chalk.green, chalk.white, chalk.ansi256(173)]
const PATTERNS = ['█', '▓', '░', '▌', '▄', '▀', '∙']
const FILLS = COLORS.map((color, i) => {
  const [bar, swatch] = chalk.level === 0 ? [PATTERNS[i], PATTERNS[i].repeat(2)] : ['▆', '■']
  return Object.assign((count) => color(bar.repeat(count)), { swatch: color(swatch) })
})
const COST_FILL = (count) => chalk.magenta('▆'.repeat(count))
const BLANK = (count) => ' '.repeat(count)

// `cells`, a fill each, drawn a run of the same fill at a time
function draw(cells) {
  let out = ''
  for (let i = 0; i < cells.length;) {
    let j = i
    while (j < cells.length && cells[j] === cells[i]) j++
    out += cells[i](j - i)
    i = j
  }
  return out
}

/**
 * A scale of `width` columns for `values` in ms: past the budget by 30% in 20 columns or fewer up to 50% in 80 or more,
 * or the largest value's when longer. `cells(parts)` lays `parts`, `{ ms, fill }`, end to end; `track(cells)` draws
 * them with │ at the budget.
 */
function scale(values, width) {
  const headroom = 1.3 + 0.2 * Math.min(Math.max((width - 20) / 60, 0), 1)
  const ms = Math.max(BUDGET_MS * headroom, ...values.filter(Number.isFinite))
  const budget = Math.round((width * BUDGET_MS) / ms)
  const cells = (parts) => {
    const out = []
    let end = 0
    for (const part of parts) {
      const start = Math.round((width * end) / ms)
      end += Math.max(part.ms, 0)
      for (let cell = start; cell < Math.min(width, Math.round((width * end) / ms)); cell++) out.push(part.fill)
    }
    return out
  }
  const track = (filled) => {
    const padded = [...filled, ...Array(width - filled.length).fill(BLANK)]
    return `${draw(padded.slice(0, budget))}${chalk.dim('│')}${draw(padded.slice(budget))}`
  }
  return { cells, track }
}

/**
 * How much an effect changes the frame's time, either way: none when it's faster only by less than its interval, which
 * is noise. Without an interval, the change is taken as measured.
 */
function changeOf(effect) {
  const { ms, interval } = effect
  if (ms >= 0) return ms
  if (!Number.isFinite(interval) || ms + interval < 0) return -ms
  return 0
}

/**
 * A line per pass that takes LIMIT_SHARE of the frame, or spills, from the longest: its busiest units and their share
 * of their peak, as many as fit in `columns` from `indent`, its occupancy, its spill and the threads its registers
 * allow a threadgroup, lined up in columns.
 */
function limitLines(summary, limits, threads, { indent, columns, clip }) {
  const large = (pass) =>
    pass.ms >= LIMIT_SHARE * summary.frameMs && (limits?.has(pass.label) || threads?.has(pass.label))
  const passes = summary.passes.filter((pass) => pass.label !== OWN && (pass.spill > 0 || large(pass)))
  if (passes.length === 0) return []
  const width = Math.max(...passes.map((pass) => widthOf(clip(pass.label))))
  const percent = (value) => `${value.toFixed(0)}%`
  const bytes = (count) => (count < 1024 ? `${count} B` : `${(count / 1024).toFixed(1)} KB`)
  const rowsFor = (shown) =>
    passes.map((pass) => {
      const { limiters = [], occupancy = Number.NaN } = limits?.get(pass.label) ?? {}
      const cells = limiters.slice(0, shown).map(({ name, value }, i) => {
        const text = `${name} ${percent(value)}`
        return { text, styled: i === 0 ? chalk.bold(text) : text }
      })
      const occupied = Number.isFinite(occupancy) ? `occupancy ${percent(occupancy)}` : ''
      const held = threads?.get(pass.label)
      const spill = [
        pass.spill > 0 ? `spills ${bytes(pass.spill)} a thread` : '',
        held ? `registers allow ${held} threads a group` : '',
      ]
        .filter(Boolean)
        .join(', ')
      return { label: clip(pass.label), cells, occupied, spill }
    })
  // each column as wide as its widest cell
  const layout = (rows) => {
    const cellWidths = rows.reduce((all, row) => {
      row.cells.forEach((cell, i) => (all[i] = Math.max(all[i] ?? 0, cell.text.length)))
      return all
    }, [])
    const occupiedWidth = Math.max(0, ...rows.map((row) => row.occupied.length))
    const lineOf = (row) => {
      const cells = cellWidths.map((cellWidth, i) => {
        const cell = row.cells[i]
        return cell ? cell.styled + ' '.repeat(cellWidth - cell.text.length) : ' '.repeat(cellWidth)
      })
      const occupied = chalk.dim(row.occupied.padEnd(occupiedWidth))
      const spill = row.spill ? chalk.yellow(`▲ ${row.spill}`) : ''
      return [...cells, occupied, spill].join('   ').trimEnd()
    }
    return rows.map((row) => ({ label: row.label, line: lineOf(row) }))
  }
  // beside the labels when two limiters fit there, else under them; as many limiters as fit, up to three
  const fits = (lines, start) => lines.every(({ line }) => start + widthOf(line) <= columns)
  const lead = indent + width + 3
  const inline = fits(layout(rowsFor(2)), lead)
  const start = inline ? lead : indent + 2
  const lines = [3, 2].map((shown) => layout(rowsFor(shown))).find((laid) => fits(laid, start)) ?? layout(rowsFor(1))
  return lines.map(({ label, line }) => {
    if (!inline) return `${' '.repeat(indent)}${label}\n${' '.repeat(start)}${line}`
    return `${' '.repeat(indent)}${label}${' '.repeat(width - widthOf(label))}   ${line}`
  })
}

// how a shader's time was taken, as capture.js anchorTimes says, marked before it: a pass's own time has no mark
const HOW_MARKS = {
  split: ['~', "shares its pass's time with other shaders: its part of it comes from gpudebug's replay"],
  replay: ['*', "ran in a pass that matches none of the Passes rows, so its time is gpudebug's replay of the frame"],
}

const SHARED_MARK = ['≈', "ran beside other shaders in gpudebug's replay, so its units' numbers are partly theirs"]
const METER_CELLS = 5
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
const TARGET_SHOWN = 90 // an occupancy target below this, in %, shows, with what lowered it
const INFLUENCE_SHOWN = 10 // an influence on the occupancy target from this, in %, names what lowered it

/**
 * `value`, a share in %, as a bar of METER_CELLS cells on a dim track, which shows ░ up to `allowed`, the most it
 * could have been.
 */
function meter(value, allowed = value) {
  const eighths = (share) => Math.round((Math.min(Math.max(share, 0), 100) / 100) * METER_CELLS * 8)
  const filled = '█'.repeat(Math.floor(eighths(value) / 8)) + EIGHTHS[eighths(value) % 8]
  const room = Math.max(0, Math.round(eighths(allowed) / 8) - filled.length)
  return filled + '░'.repeat(room) + chalk.dim('·'.repeat(METER_CELLS - filled.length - room))
}

// `count` in few digits, like 8.5 G or 451 M
function short(count) {
  const [size, unit] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k']].find(([size]) => count >= size) ?? [1, '']
  const value = count / size
  return `${unit ? value.toFixed(value >= 10 ? 0 : 1) : value.toFixed(0)}${unit ? ` ${unit}` : ''}`
}

/**
 * The lines to go under each shader's own, lined up: what holds it back in gpudebug's replay, then its busiest ALU and
 * memory units and its control flow as meters, then its occupancy, of the most the GPU allowed it and what lowered
 * that, with its draws or dispatches and the instructions they ran. The units' names show, and the occupancy lines
 * line up under the meters, where every line fits in `columns`.
 */
function detailRows(shaders, { indent, columns }) {
  const marked = shaders.some((shader) => shader.limits?.shared)
  const rows = shaders.map(({ stage, calls, executed, limits }) => {
    const call = stage === 'compute' ? ['dispatch', 'dispatches'] : ['draw', 'draws']
    const work = [
      calls > 0 ? `${calls} ${call[calls === 1 ? 0 : 1]}` : '',
      executed > 0 ? `${short(executed)} instructions run` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const bound = limits ? boundOf(limits.limiters) : null
    if (!bound) return { work }
    const groups = KINDS.map((kind) => {
      const limiter = limits.limiters.find((other) => kindOf(other.name) === kind)
      // a unit named as its kind shows no name
      const unit = limiter?.name === kind ? '' : (limiter?.name ?? '')
      return { label: kind, value: limiter?.value, unit, on: bound === kind }
    })
    // averaged over the same samples, the occupancy can read a hair over its target
    const occupancy = limits.occupancy
    const target = Math.max(limits.target, occupancy)
    const lowered =
      target < TARGET_SHOWN ? limits.influences.find((influence) => influence.value >= INFLUENCE_SHOWN) : null
    const percent = (value) => `${value.toFixed(0)}%`.padStart(4)
    const occupied = Number.isFinite(occupancy)
      ? `occupancy ${meter(occupancy, Number.isFinite(target) ? target : occupancy)} ${percent(occupancy)}` +
        (target < TARGET_SHOWN ? ` of ${percent(target).trim()}` : '') +
        (lowered ? ` (${lowered.name})` : '')
      : ''
    const mark = marked ? `${limits.shared ? SHARED_MARK[0] : ' '} ` : ''
    const verdict = `${mark}${bound === 'waiting' ? 'waiting' : `${bound.replaceAll(' ', '-')}-bound`}`
    return { verdict, groups, occupied, waiting: bound === 'waiting', work }
  })
  const bounded = rows.filter((row) => row.verdict)
  const verdictWidth = Math.max(0, ...bounded.map((row) => row.verdict.length))
  const unitWidths = KINDS.map((_, i) => Math.max(0, ...bounded.map((row) => row.groups[i].unit.length)))
  const occupiedWidth = Math.max(0, ...bounded.map((row) => widthOf(row.occupied)))
  const meters = (row, units) =>
    row.groups.map(({ label, value, unit, on }, i) => {
      const known = Number.isFinite(value)
      // the last unit ends the line, so it isn't padded
      const padded = i < row.groups.length - 1 ? unit.padEnd(unitWidths[i]) : unit
      const named = units && unitWidths[i] > 0 ? ` ${padded}` : ''
      const percent = known ? `${value.toFixed(0)}%`.padStart(4) : '    '
      const text = `${label} ${known ? meter(value) : ' '.repeat(METER_CELLS)} ${percent}${named}`
      return on ? text : chalk.dim(text)
    })
  const pad = ' '.repeat(indent + 2)
  const linesOf = (row, { units, under }) => {
    if (!row.verdict) return row.work ? [`${pad}${chalk.dim(row.work)}`] : []
    const verdict = chalk.bold(row.verdict.padEnd(verdictWidth))
    const occupied = row.occupied + ' '.repeat(occupiedWidth - widthOf(row.occupied))
    const second = [row.waiting ? occupied : chalk.dim(occupied), row.work ? chalk.dim(row.work) : '']
    return [
      `${pad}${[verdict, ...meters(row, units)].join('  ')}`.trimEnd(),
      `${pad}${' '.repeat(under ? verdictWidth + 2 : marked ? 2 : 0)}${second.filter(Boolean).join('   ')}`.trimEnd(),
    ]
  }
  // the richest layout every line fits in
  const layouts = [
    { units: true, under: true },
    { units: false, under: true },
    { units: false, under: false },
  ]
  const fits = (layout) => rows.every((row) => linesOf(row, layout).every((line) => widthOf(line) <= columns))
  const layout = layouts.find(fits) ?? layouts.at(-1)
  return rows.map((row) => linesOf(row, layout))
}

/**
 * Lines per shader of capture.js profileFrame's `shaders`, from the costliest: its name, its stage, its time, marked
 * by how it was taken, a bar to the costliest, its registers and the bytes a thread spills, lined up, then what holds
 * it back in gpudebug's replay and the work it did (detailRows). Then a line for each mark used.
 */
function shaderLines(shaders, { indent, columns, clip }) {
  if (!shaders?.length) return []
  const rows = shaders.map((shader) => ({
    ...shader,
    label: clip(shader.name),
    time: `${`${HOW_MARKS[shader.how]?.[0] ?? ''}${shader.ms.toFixed(2)}`.padStart(7)} ms`,
    registers: shader.registers > 0 ? `${shader.registers} registers` : '',
    spill: shader.spilled > 0 ? `▲ spills ${shader.spilled} B a thread` : '',
  }))
  const widest = (key) => Math.max(...rows.map((row) => widthOf(row[key])))
  const [label, stage, registers, spill] = ['label', 'stage', 'registers', 'spill'].map(widest)
  const fixed = indent + label + 2 + stage + 2 + 10 + 2 + 2 + registers + (spill > 0 ? 3 + spill : 0)
  const width = Math.max(10, Math.min(30, columns - fixed - 1))
  const most = Math.max(...rows.map((row) => row.ms))
  const marks = Object.entries(HOW_MARKS).filter(([how]) => shaders.some((shader) => shader.how === how))
  if (shaders.some((shader) => shader.limits?.shared)) marks.push(['shared', SHARED_MARK])
  const legend = marks.map(([, [mark, text]]) => item(chalk.dim(mark), text, { indent, style: chalk.dim }))
  if (shaders.some((shader) => shader.limits)) {
    const bounds =
      `Bound: the busiest unit of that kind ran at ${BOUND}% of its peak or more in gpudebug's replay. Waiting: none ` +
      'did, so its threads mostly waited, on memory or for work. ░: the occupancy the GPU allowed, and what lowered it.'
    legend.unshift(item('', bounds, { indent, style: chalk.dim }))
  }
  const details = detailRows(shaders, { indent, columns })
  return rows
    .flatMap((row, i) => {
      const cells = Math.max(1, Math.round((width * row.ms) / most))
      const line = [
        `${' '.repeat(indent)}${row.label}${' '.repeat(label - widthOf(row.label))}`,
        chalk.dim(row.stage.padEnd(stage)),
        chalk.bold(row.time),
        `${COST_FILL(cells)}${' '.repeat(width - cells)}`,
        chalk.dim(row.registers.padStart(registers)),
        row.spill ? ` ${chalk.yellow(row.spill)}` : '',
      ]
      return [line.join('  ').trimEnd(), ...details[i]]
    })
    .concat(legend)
}

/**
 * Lines per render pass of capture.js profileFrame's `heatmaps`: its label, its time as `passes` have it and the
 * folder of its maps, then its `preview`, format/heatmaps.js', where it has one, under the maps' files' names.
 */
function heatmapLines(heatmaps, passes, { indent, clip }) {
  if (!heatmaps?.length) return []
  const pad = ' '.repeat(indent)
  const rows = heatmaps.map((heatmap) => ({
    ...heatmap,
    label: clip(heatmap.pass),
    ms: passes.find((pass) => pass.label === heatmap.pass)?.ms,
  }))
  const width = Math.max(...rows.map((row) => widthOf(row.label)))
  const lines = []
  for (const row of rows) {
    const time = Number.isFinite(row.ms) ? chalk.bold(`${row.ms.toFixed(2).padStart(6)} ms`) : ' '.repeat(9)
    // a preview stands apart from the rows around it
    if (row.preview && lines.length > 0 && lines.at(-1) !== '') lines.push('')
    lines.push(`${pad}${row.label}${' '.repeat(width - widthOf(row.label))}  ${time}  ${chalk.cyan(row.folder)}`)
    if (row.preview) {
      const captions = row.preview.captions.reduce((line, { name, at }) => `${line.padEnd(at)}${name}`, '')
      lines.push(`${pad}${chalk.dim(captions)}`, ...row.preview.lines.map((line) => `${pad}${line}`), '')
    }
  }
  const legend = "Deeper red is costlier. Gray tiles ran on GPU cores the replay didn't sample."
  return [...lines, item('', legend, { indent, style: chalk.dim })]
}

const MOST_RESOURCES = 10 // the largest resources listed
const MEMORY_KINDS = [
  ['texture', 'Textures'],
  ['render target', 'Render targets'],
  ['buffer', 'Buffers'],
]

// `bytes` in few digits, like 12.4 MB
function bytesOf(bytes) {
  const [size, unit] = [[2 ** 30, 'GB'], [2 ** 20, 'MB'], [2 ** 10, 'KB']].find(([size]) => bytes >= size) ?? [1, 'B']
  const value = bytes / size
  return `${unit === 'B' ? value : value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
}

// a texture format as WebGPU and Metal both name it, like rgba8unormsrgb: Apple GPUs store depth24plus as Depth32Float
const formatKey = (format) =>
  String(format ?? '')
    .toLowerCase()
    .replace(/[-_]/g, '')
    .replace(/^depth24plus/, 'depth32float')

/**
 * Each of the page's resources, memory.js's `memory`, and its own in Metal, capture.js's `metal`, as a Map: a texture
 * of the same width, height and format, a buffer of the same label, and either about as big, the closest of those
 * not taken by a larger one. Metal keeps no label for a texture the capture only has views of.
 */
function matchMetal(memory, metal) {
  const free = [...(metal ?? [])]
  const matches = new Map()
  const close = (resource, other) => other.bytes >= 0.75 * resource.bytes && other.bytes <= 1.5 * resource.bytes + 256
  const alike = (resource, other) =>
    resource.kind === 'buffer'
      ? other.kind === 'buffer' && other.label === resource.label
      : other.kind !== 'buffer' &&
        other.width === resource.width &&
        other.height === resource.height &&
        formatKey(other.format) === formatKey(resource.format)
  for (const resource of [...memory].sort((a, b) => b.bytes - a.bytes)) {
    let best = -1
    free.forEach((other, i) => {
      if (!alike(resource, other) || !close(resource, other)) return
      if (best < 0 || Math.abs(other.bytes - resource.bytes) < Math.abs(free[best].bytes - resource.bytes)) best = i
    })
    if (best >= 0) matches.set(resource, free.splice(best, 1)[0])
  }
  return matches
}

/**
 * Lines for the page's live resources, memory.js's `memory`: each kind's bytes with a bar to the largest kind, and how
 * many there are, then the total and the largest resources, those of the same kind, label and shape as one. `metal`,
 * capture.js's resources, adds Metal's sizes beside them (matchMetal): each kind's, Metal's resources the page's match
 * of their kind and the others of the kind Metal's usage gives, and each of the largest whose resources all matched.
 */
function memoryLines(memory, metal, { indent, clip }) {
  if (!memory?.length) return []
  const pad = ' '.repeat(indent)
  const sumOf = (resources) => resources.reduce((sum, resource) => sum + resource.bytes, 0)
  const inMetal = (bytes) => (metal?.length ? chalk.dim(`${bytesOf(bytes).padStart(8)} in Metal`) : '')
  const matches = matchMetal(memory, metal)
  const kindInMetal = new Map([...matches].map(([resource, other]) => [other, resource.kind]))
  const kinds = MEMORY_KINDS.map(([kind, name]) => {
    const of = memory.filter((resource) => resource.kind === kind)
    const metalBytes = sumOf(metal?.filter((other) => (kindInMetal.get(other) ?? other.kind) === kind) ?? [])
    return { name, count: of.length, bytes: sumOf(of), metalBytes }
  }).filter((kind) => kind.count > 0 || kind.metalBytes > 0)
  const most = Math.max(...kinds.map((kind) => kind.bytes))
  const width = Math.max(...kinds.map((kind) => kind.name.length), 'Total'.length)
  const countWidth = Math.max(...kinds.map((kind) => String(kind.count).length))
  const lines = kinds.map(({ name, count, bytes, metalBytes }) => {
    const cells = most > 0 && bytes > 0 ? Math.max(1, Math.round((30 * bytes) / most)) : 0
    const amount = chalk.bold(bytesOf(bytes).padStart(8))
    const bar = `${COST_FILL(cells)}${' '.repeat(30 - cells)}`
    const counted = chalk.dim(String(count).padEnd(countWidth))
    return `${pad}${name.padEnd(width)}  ${amount}  ${bar}  ${counted}  ${inMetal(metalBytes)}`.trimEnd()
  })
  const total = `${pad}${'Total'.padEnd(width)}  ${chalk.bold(bytesOf(sumOf(memory)).padStart(8))}`
  lines.push(`${total}${' '.repeat(36 + countWidth)}${inMetal(sumOf(metal ?? []))}`.trimEnd())
  // the largest, alike ones as one
  const alike = new Map()
  for (const resource of memory) {
    const key = `${resource.kind}\0${resource.label}\0${resource.shape}`
    const group = alike.get(key) ?? { ...resource, bytes: 0, members: [] }
    group.bytes += resource.bytes
    group.members.push(resource)
    alike.set(key, group)
  }
  const metalOf = ({ members }) =>
    members.every((resource) => matches.has(resource))
      ? inMetal(sumOf(members.map((resource) => matches.get(resource))))
      : ''
  const largest = [...alike.values()].sort((a, b) => b.bytes - a.bytes).slice(0, MOST_RESOURCES)
  const names = largest.map((resource) => clip(resource.label || `unnamed ${resource.kind}`))
  const nameWidth = Math.max(...names.map(widthOf))
  const metals = largest.map(metalOf)
  const shapes = largest.map(
    ({ shape, kind, members }) => `${shape || kind}${members.length > 1 ? ` ×${members.length}` : ''}`,
  )
  const shapeWidth = Math.max(...shapes.map((shape) => shape.length))
  lines.push(
    '',
    ...largest.map((resource, i) => {
      const name = `${names[i]}${' '.repeat(nameWidth - widthOf(names[i]))}`
      const amount = chalk.bold(bytesOf(resource.bytes).padStart(8))
      const shape = chalk.dim(metals[i] ? shapes[i].padEnd(shapeWidth) : shapes[i])
      return `${pad}${name}  ${amount}  ${shape}  ${metals[i]}`.trimEnd()
    }),
  )
  return lines
}

export function formatTrace(
  summary,
  {
    title = '',
    fps = Number.NaN,
    clockBound = false,
    limits = null,
    threads = null,
    shaders = null,
    heatmaps = null,
    memory = null,
    resources = null,
    notes = [],
    warnings = [],
  } = {},
) {
  const ms = (value) => `${value.toFixed(2).padStart(6)} ms`
  const maxLabel = Math.max(16, Math.min(48, COLUMNS - 56))
  const clip = (label) => (label.length > maxLabel ? `${label.slice(0, maxLabel - 1)}…` : label)

  // the passes' fills, by size: the largest each its own, the rest one between them
  const passes = summary.passes.map((pass, i) => ({ ...pass, fill: FILLS[Math.min(i, OWN_FILLS)] }))
  const own = passes.length > OWN_FILLS + 1 ? OWN_FILLS : passes.length
  const rest = passes.slice(own)
  const split = (msOf) => {
    const parts = passes.slice(0, own).map((pass) => ({ ms: msOf(pass), fill: pass.fill }))
    if (rest.length > 0) parts.push({ ms: rest.reduce((sum, pass) => sum + msOf(pass), 0), fill: FILLS[OWN_FILLS] })
    return parts
  }
  const graphs = [
    { label: 'Frame', ms: summary.frameMs, parts: split((pass) => pass.ms) },
    ...CHANNELS.map((channel) => ({
      label: channel,
      ms: summary.channels[channel],
      parts: split((pass) => pass.channels?.[channel] ?? 0),
    })),
  ]
  // each graph's label and time, then its bar: on the same line when the terminal is wide enough
  const graphLabel = (label, value) => `${INDENT}${label.padEnd(8)}  ${chalk.bold(ms(value))}`
  const graphLead = widthOf(graphLabel('', 0)) + 2
  const sideBySide = COLUMNS - graphLead >= 48
  const graphStart = sideBySide ? graphLead : INDENT.length
  const underBar = graphStart + 1
  // a graph past the budget ends with its share of it in red, which the bars leave room for
  const over = (value) => (value > BUDGET_MS ? `${((value / BUDGET_MS) * 100).toFixed(0)}%` : '')
  const overWidth = Math.max(0, ...graphs.map((graph) => over(graph.ms)).filter(Boolean).map((text) => text.length + 2))
  const graphWidth = Math.max(10, Math.min(80, COLUMNS - graphStart - 3 - overWidth))
  const graphScale = scale(graphs.map((graph) => graph.ms), graphWidth)
  const graph = ({ label, ms: value, parts }) => {
    // parts scaled to add up to the graph's time
    const sum = parts.reduce((all, part) => all + Math.max(part.ms, 0), 0)
    const scaled =
      sum > 0 ? parts.map((part) => ({ ...part, ms: (value * part.ms) / sum })) : [{ ms: value, fill: FILLS[0] }]
    const track = `${chalk.dim('▕')}${graphScale.track(graphScale.cells(scaled))}`.trimEnd()
    const bar = over(value) ? `${track}  ${chalk.red(over(value))}` : track
    return sideBySide ? [`${graphLabel(label, value)}  ${bar}`] : [graphLabel(label, value), INDENT + bar]
  }

  // each part of the frame and its time, down then across in as few rows as fit from `start`, each column lined up
  const restMs = rest.reduce((sum, pass) => sum + pass.ms, 0)
  const legend = [
    ...passes.slice(0, own).map((pass) => ({ fill: pass.fill, label: clip(pass.label), ms: pass.ms })),
    ...(rest.length > 0 ? [{ fill: FILLS[OWN_FILLS], label: `${rest.length} more passes`, ms: restMs }] : []),
  ]
  const cell = (entry, column) => {
    const width = Math.max(...column.map((other) => other.label.length))
    return `${entry.fill.swatch} ${entry.label.padEnd(width)}  ${chalk.bold(ms(entry.ms))}`
  }
  const legendAt = (start) => {
    for (let rows = 1; ; rows++) {
      const columns = []
      for (let i = 0; i < legend.length; i += rows) columns.push(legend.slice(i, i + rows))
      const width = columns.reduce((sum, column) => sum + widthOf(cell(column[0], column)) + 4, -4)
      if (start + width < COLUMNS || columns.length <= 1) {
        return Array.from({ length: rows }, (_, row) =>
          columns
            .filter((column) => row < column.length)
            .map((column) => cell(column[row], column))
            .join('    '),
        ).map((line) => ' '.repeat(start) + line)
      }
    }
  }
  // under the bar, or from the labels when that takes two rows fewer
  const under = legend.length > 0 ? legendAt(underBar) : []
  const wide = legend.length > 0 ? legendAt(INDENT.length) : []
  const legendLines = wide.length <= under.length - 2 ? wide : under

  const passRows = passes.map((pass) => ({ label: clip(pass.label), ms: pass.ms, fill: pass.fill, spread: '' }))
  const effects = summary.effects
    .filter((effect) => Number.isFinite(effect.ms))
    .map((effect) => {
      const spread = !Number.isFinite(effect.interval)
        ? '±?'
        : effect.interval > summary.tolerance
          ? `±${effect.interval.toFixed(2)}`
          : ''
      return { label: clip(effect.name), ms: changeOf(effect), fill: COST_FILL, spread }
    })

  // label, ms and its interval, then the bar: on the same line when it fits
  const rows = [...passRows, ...effects]
  const width = Math.max(0, ...rows.map((row) => widthOf(row.label)))
  const spreadWidth = Math.max(0, ...rows.map((row) => row.spread.length))
  const lead = INDENT.length + width + 11 + (spreadWidth > 0 ? spreadWidth + 1 : 0) + 2
  const inline = COLUMNS - lead - 1 >= 10
  const barWidth = Math.max(10, Math.min(50, COLUMNS - (inline ? lead : INDENT.length) - 1))
  const rowScale = scale(rows.map((row) => row.ms), barWidth)
  const row = ({ label, ms: value, fill, spread }) => {
    const number = chalk.bold(ms(value))
    const interval = spreadWidth > 0 ? ` ${chalk.dim(spread.padStart(spreadWidth))}` : ''
    const numbers = `${INDENT}${label}${' '.repeat(width - widthOf(label))}  ${number}${interval}`
    const bar = rowScale.track(rowScale.cells([{ ms: value, fill }]))
    return (inline ? `${numbers}  ${bar}` : `${numbers}\n${INDENT}${bar}`).trimEnd()
  }

  // the page's frames a second, and while it recorded where that differs
  const shown = Number.isFinite(fps) ? fps : summary.fps
  const recording =
    Number.isFinite(fps) && Math.abs(summary.fps - fps) > 0.1 * fps ? `, ${summary.fps.toFixed(0)} while recording` : ''
  const held = clockBound ? chalk.yellow(', the GPU below its top clock') : ''
  const ran = Number.isFinite(shown)
    ? `${chalk.dim('the page ran at')} ${chalk.bold(`${shown.toFixed(0)} fps`)}${chalk.dim(recording)}${held} ${chalk.dim('·')} `
    : ''

  const out = []
  if (title) out.push('', title)
  out.push(
    '',
    item(`${chalk.bold('GPU time')} ${chalk.dim('—')}`, `${ran}${chalk.dim('│ marks 16.67 ms, 60 fps')}`),
    ...graph(graphs[0]),
    ...(legendLines.length > 0 ? ['', ...legendLines] : []),
    '',
    ...graphs.slice(1).flatMap(graph),
  )
  if (passRows.length > 0) out.push('', chalk.bold('  Passes'), ...passRows.map(row))
  const limitRows = limitLines(summary, limits, threads, { indent: INDENT.length, columns: COLUMNS, clip })
  if (limitRows.length > 0) {
    const detail = limits
      ? "each pass's busiest GPU units, as a share of their peak: one near 100% is its bottleneck"
      : 'the registers its shaders spill to memory, or that hold a threadgroup to fewer threads'
    out.push('', heading('Limits', detail), ...limitRows)
  }
  const shaderRows = shaderLines(shaders, { indent: INDENT.length, columns: COLUMNS, clip })
  if (shaderRows.length > 0) {
    const detail =
      'the costliest, with the time Instruments gave their passes, their registers, and what holds each back'
    out.push('', heading('Shaders', detail), ...shaderRows)
  }
  const heatmapRows = heatmapLines(heatmaps, summary.passes, { indent: INDENT.length, clip })
  if (heatmapRows.length > 0) {
    const detail = "where on screen each render pass's fragment shaders spent their time, in gpudebug's replay"
    out.push('', heading('Heatmaps', detail), ...heatmapRows)
  }
  if (effects.length > 0) {
    const detail = "how much each changes the frame's time, on against off · ± its margin of error, 95% sure"
    out.push('', heading('Effects', detail), ...effects.map(row))
  }
  const memoryRows = memoryLines(memory, resources, { indent: INDENT.length, clip })
  if (memoryRows.length > 0) {
    const detail = resources?.length
      ? "what the page's textures and buffers held as the run ended, as WebGPU sizes them, and in the captured " +
        'frame, as Metal allocated them'
      : "what the page's textures and buffers held as the run ended, as WebGPU sizes them"
    out.push('', heading('GPU memory', detail), ...memoryRows)
  }
  if (warnings.length > 0) {
    out.push(
      '',
      chalk.bold.yellow('  Warnings'),
      ...warnings.map((text) => item(chalk.yellow('▲'), text, { indent: 4 })),
    )
  }
  if (notes.length > 0) {
    out.push('', chalk.bold('  Notes'), ...notes.map((text) => item(chalk.dim('•'), text, { indent: 4 })))
  }
  return out.join('\n')
}
