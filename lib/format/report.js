/**
 * The trace's report: GPU time per frame, then per pass and per effect, as bars on the 16.67 ms of a 60 fps frame,
 * then its warnings and notes, fitted to the terminal's width.
 *
 *   console.log(formatTrace(summary, { title, notes, warnings }))
 */
import { effectDetails } from './notes.js'
import { COLUMNS, chalk, heading, item } from './style.js'

const BUDGET_MS = 1000 / 60
const INDENT = '    '

export function formatTrace(summary, { title = '', notes = [], warnings = [] } = {}) {
  const signed = (value) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(2)}`
  const ms = (value) => `${value.toFixed(2).padStart(6)} ms`
  const share = (value) => `${((value / BUDGET_MS) * 100).toFixed(0).padStart(4)}%`

  const channels = ['Vertex', 'Fragment', 'Compute']
    .map((channel) => `${channel.toLowerCase()} ${summary.channels[channel].toFixed(2)} ms`)
    .join(' · ')
  const frame = {
    label: 'Frame',
    ms: summary.frameMs,
    bar: summary.frameMs > BUDGET_MS ? chalk.red : chalk.green,
    details: `${channels}: the channels overlap, so they add up to more than the frame`,
  }
  const passes = summary.passes.map((pass) => ({ ...pass, bar: chalk.cyan }))
  const effects = summary.effects
    .filter((effect) => Number.isFinite(effect.ms))
    .map((effect) => ({
      label: effect.name,
      ms: effect.ms,
      bar: chalk.magenta,
      details: [
        ...effectDetails(effect, summary),
        ...effect.moved.slice(0, 3).map((pass) => `${pass.label} ${signed(pass.ms)}`),
      ].join(' · '),
    }))

  // label, ms and share, then the bar to the budget line and what runs past it, as the width allows
  const maxLabel = Math.max(16, Math.min(48, COLUMNS - 56))
  const clip = (label) => (label.length > maxLabel ? `${label.slice(0, maxLabel - 1)}…` : label)
  const width = Math.max(...[frame, ...passes, ...effects].map((row) => clip(row.label).length))
  const lead = INDENT.length + width + 19
  const bar = Math.max(10, Math.min(40, COLUMNS - lead - 8))
  const room = Math.max(1, COLUMNS - lead - bar - 2)
  const units = (value) => Math.round((bar * Math.max(value, 0)) / BUDGET_MS)
  const row = ({ label, ms: value, bar: color, details }) => {
    const inside = Math.min(units(value), bar)
    const past = units(value) - inside
    const shown = Math.min(past, room - 1)
    const line = [
      `${INDENT}${clip(label).padEnd(width)}  ${chalk.bold(ms(value))} ${chalk.dim(share(value))}  `,
      color('█'.repeat(inside)),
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
    row(frame),
  )
  if (passes.length > 0) {
    out.push(
      '',
      heading('Passes', "each pass's share of the frame: passes that run at once split it"),
      ...passes.map(row),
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
