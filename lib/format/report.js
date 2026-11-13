/**
 * The trace's report: GPU time per frame and per channel, each split by pass, then per pass and per effect, as bars on
 * the 16.67 ms of a 60 fps frame, then its warnings and notes, fitted to the terminal's width.
 *
 *   console.log(formatTrace(summary, { title, notes, warnings }))
 */
import { effectDetails } from './notes.js'
import { COLUMNS, chalk, heading, item, widthOf } from './style.js'

const BUDGET_MS = 1000 / 60
const INDENT = '    '
const CHANNELS = ['Vertex', 'Fragment', 'Compute']
const OWN_FILLS = 6 // the largest passes, each in a fill of its own; the rest share one
// each fill draws `count` cells: with color a ▆ in it, which leaves a gap between rows, or a checker for the rest of
// the passes, as they are many; without color a pattern (▒ marks a row past the budget). Its swatch marks it in a
// legend
const COLORS = [chalk.cyan, chalk.magenta, chalk.yellow, chalk.blue, chalk.green, chalk.white, chalk.gray]
const PATTERNS = ['█', '▓', '░', '▌', '▄', '▀', '▚']
const FILLS = COLORS.map((color, i) => {
  const [bar, swatch] =
    chalk.level === 0 ? [PATTERNS[i], PATTERNS[i].repeat(2)] : i === OWN_FILLS ? ['▚', '▚'] : ['▆', '■']
  return Object.assign((count) => color(bar.repeat(count)), { swatch: color(swatch) })
})
const EFFECT_FILL = (count) => chalk.magenta('▆'.repeat(count))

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
 * `parts` end to end, scaled to add up to `total` ms: `track` columns to the budget line, then past it as far as
 * `room` columns allow, with its share of the budget, then `after`.
 */
function stackedBar(total, parts, { track, room, after = '' }) {
  const sum = parts.reduce((all, part) => all + Math.max(part.ms, 0), 0)
  const cells = []
  let end = 0
  for (const part of parts) {
    const start = Math.round((track * end) / BUDGET_MS)
    end += sum > 0 ? (total * Math.max(part.ms, 0)) / sum : 0
    for (let cell = start; cell < Math.round((track * end) / BUDGET_MS); cell++) cells.push(part.fill)
  }
  const edge = chalk.dim
  const tail = after && `  ${after}`
  if (cells.length <= track) return `${edge('▕')}${draw(cells)}${' '.repeat(track - cells.length)}${edge('▏')}${tail}`
  const over = `${chalk.red(`${((total / BUDGET_MS) * 100).toFixed(0)}%`)}${tail}`
  const space = Math.max(1, room - widthOf(over) - 2)
  const past = cells.slice(track)
  const shown = past.length > space ? `${draw(past.slice(0, space - 1))}›` : draw(past)
  return `${edge('▕')}${draw(cells.slice(0, track))}${edge('│')}${shown}  ${over}`
}

export function formatTrace(summary, { title = '', notes = [], warnings = [] } = {}) {
  const signed = (value) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(2)}`
  const ms = (value) => `${value.toFixed(2).padStart(6)} ms`
  const share = (value) => `${((value / BUDGET_MS) * 100).toFixed(0).padStart(4)}%`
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
    {
      label: 'Frame',
      ms: summary.frameMs,
      parts: split((pass) => pass.ms),
      after: Number.isFinite(summary.fps) ? chalk.bold(`${summary.fps.toFixed(0)} fps`) : '',
    },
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
  const track = Math.max(10, Math.min(60, Math.round((COLUMNS - graphStart - 2) * 0.6)))
  const room = COLUMNS - graphStart - track - 3
  const graph = ({ label, ms: value, parts, after }) => {
    const filled = parts.some((part) => part.ms > 0) ? parts : [{ ms: value, fill: FILLS[0] }]
    const bar = stackedBar(value, filled, { track, room, after })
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
  const overlap = 'overlap, so they add up to more than the frame'

  const passRows = passes.map((pass) => ({ ...pass, bar: pass.fill }))
  const effects = summary.effects
    .filter((effect) => Number.isFinite(effect.ms))
    .map((effect) => ({
      label: effect.name,
      ms: effect.ms,
      bar: EFFECT_FILL,
      details: [
        ...effectDetails(effect, summary),
        ...effect.moved.slice(0, 3).map((pass) => `${pass.label} ${signed(pass.ms)}`),
      ].join(' · '),
    }))

  // label, ms and share, then the bar to the budget line and what runs past it: on the same line when it fits
  const width = Math.max(0, ...[...passRows, ...effects].map((row) => clip(row.label).length))
  const lead = INDENT.length + width + 19
  const inline = COLUMNS - lead - 8 >= 10
  const start = inline ? lead : INDENT.length
  const bar = Math.max(10, Math.min(40, COLUMNS - start - 8))
  const roomPast = Math.max(1, COLUMNS - start - bar - 2)
  const units = (value) => Math.round((bar * Math.max(value, 0)) / BUDGET_MS)
  const row = ({ label, ms: value, bar: fill, details }) => {
    const inside = Math.min(units(value), bar)
    const past = units(value) - inside
    const shown = Math.min(past, roomPast - 1)
    const numbers = `${INDENT}${clip(label).padEnd(width)}  ${chalk.bold(ms(value))} ${chalk.dim(share(value))}`
    const line = [
      inline ? `${numbers}  ` : `${numbers}\n${INDENT}`,
      fill(inside),
      ' '.repeat(bar - inside),
      chalk.dim('│'),
      chalk.red('▒'.repeat(shown) + (past > shown ? '›' : '')),
    ].join('')
    return details ? `${line}\n${item('', details, { indent: INDENT.length + 2, style: chalk.dim })}` : line
  }

  const out = []
  if (title) out.push('', title)
  out.push(
    '',
    heading('GPU time', `the GPU's own timing of ${summary.frames} frames, the median · │ marks 16.67 ms, 60 fps`),
    ...graph(graphs[0]),
    ...(legendLines.length > 0 ? ['', ...legendLines] : []),
    '',
    ...graphs.slice(1).flatMap(graph),
    item('', passes.length > 0 ? `Each channel splits by pass · the channels ${overlap}` : `The channels ${overlap}`, {
      indent: underBar,
      style: chalk.dim,
    }),
  )
  if (passRows.length > 0) {
    out.push(
      '',
      heading('Passes', "each pass's share of the frame: passes that run at once split it"),
      ...passRows.map(row),
    )
  }
  if (effects.length > 0) {
    const detail = `the median frame with each on minus with it off, in rounds of ${summary.blockFrames} frames, until within ±${summary.tolerance} ms`
    out.push('', heading('Effects', detail), ...effects.map(row))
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
