/**
 * The trace's report: GPU time per frame and each channel's share of it, split by pass, then per pass and per effect,
 * as bars on a scale that fits the longest, with │ at the 16.67 ms of a 60 fps frame, then its warnings and notes,
 * fitted to the terminal's width.
 *
 *   console.log(formatTrace(summary, { title, fps, notes, warnings }))
 *
 * `fps` is the page's frames a second without the recording, which costs CPU time; summary.fps, with it, shows too
 * where the two differ. `clockBound` marks it as held back by the GPU's clock.
 */
import { COLUMNS, chalk, heading, item, widthOf } from './style.js'

const BUDGET_MS = 1000 / 60
const INDENT = '    '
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
const SAVING_FILL = (count) => chalk.green('▆'.repeat(count))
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
 * A scale of `width` columns for `values` in ms: the budget's, or the largest value's when longer. `cells(parts)` lays
 * `parts`, `{ ms, fill }`, end to end; `track(cells, end)` draws them with │ at the budget and `end` after them, which
 * stands for the budget's │ when the budget ends the scale.
 */
function scale(values, width) {
  const ms = Math.max(BUDGET_MS, ...values.filter(Number.isFinite))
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
  const track = (filled, end) => {
    const padded = [...filled, ...Array(width - filled.length).fill(BLANK)]
    if (budget >= width) return `${draw(padded)}${end ?? chalk.dim('│')}`
    return `${draw(padded.slice(0, budget))}${chalk.dim('│')}${draw(padded.slice(budget))}${end ?? ''}`
  }
  return { cells, track }
}

/**
 * An effect's cost as shown: what it saves when the frame is surely faster with it on, and none when it's faster
 * only by less than its interval, which is noise. Without an interval, the cost is taken as measured.
 */
function costOf(effect) {
  const { ms, interval } = effect
  if (ms >= 0) return { ms, saves: false }
  if (!Number.isFinite(interval) || ms + interval < 0) return { ms: -ms, saves: true }
  return { ms: 0, saves: false }
}

export function formatTrace(
  summary,
  { title = '', fps = Number.NaN, clockBound = false, notes = [], warnings = [] } = {},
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
  const graphScale = scale(graphs.map((graph) => graph.ms), Math.max(10, Math.min(80, COLUMNS - graphStart - 3)))
  const graph = ({ label, ms: value, parts }) => {
    // parts scaled to add up to the graph's time
    const sum = parts.reduce((all, part) => all + Math.max(part.ms, 0), 0)
    const scaled =
      sum > 0 ? parts.map((part) => ({ ...part, ms: (value * part.ms) / sum })) : [{ ms: value, fill: FILLS[0] }]
    const bar = `${chalk.dim('▕')}${graphScale.track(graphScale.cells(scaled), chalk.dim('▏'))}`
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
      const cost = costOf(effect)
      const spread = !Number.isFinite(effect.interval)
        ? '±?'
        : effect.interval > summary.tolerance
          ? `±${effect.interval.toFixed(2)}`
          : ''
      return {
        label: clip(effect.name),
        saves: cost.saves,
        ms: cost.ms,
        fill: cost.saves ? SAVING_FILL : COST_FILL,
        spread,
      }
    })

  // label, ms and its interval, then the bar: on the same line when it fits
  const rows = [...passRows, ...effects]
  const labelOf = (row) => (row.saves ? `${row.label} ${chalk.green('saves')}` : row.label)
  const width = Math.max(0, ...rows.map((row) => widthOf(labelOf(row))))
  const spreadWidth = Math.max(0, ...rows.map((row) => row.spread.length))
  const lead = INDENT.length + width + 11 + (spreadWidth > 0 ? spreadWidth + 1 : 0) + 2
  const inline = COLUMNS - lead - 1 >= 10
  const barWidth = Math.max(10, Math.min(50, COLUMNS - (inline ? lead : INDENT.length) - 1))
  const rowScale = scale(rows.map((row) => row.ms), barWidth)
  const row = ({ ms: value, fill, spread, ...named }) => {
    const label = labelOf(named)
    const number = named.saves ? chalk.bold.green(ms(value)) : chalk.bold(ms(value))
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
  if (effects.length > 0) {
    const detail = 'the frame with each on minus with it off, ± its 95% interval'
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
