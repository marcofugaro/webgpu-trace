/**
 * The report's notes and warnings, and each effect's details, from a trace's summary (trace.js summarizeTrace) and the
 * GPU's clock (summarizeGpu).
 */

/** The report's line on the GPU's clock: summarizeGpu's summary, `{ error }`, or null without powermetrics. */
export function gpuClockNote(gpu) {
  if (!gpu) return 'GPU clock not measured: powermetrics runs only as root, through sudo.'
  if (gpu.error) return `GPU clock not measured: ${gpu.error}`
  const parts = [`active ${gpu.residency.toFixed(0)}% of the trace`]
  if (Number.isFinite(gpu.frequency)) {
    const of = Number.isFinite(gpu.maxFrequency) ? ` of up to ${gpu.maxFrequency.toFixed(0)} MHz` : ''
    parts.push(`at ${gpu.frequency.toFixed(0)} MHz${of} while active`)
  }
  if (Number.isFinite(gpu.power)) parts.push(`drawing ${(gpu.power / 1000).toFixed(2)} W`)
  return `GPU clock (powermetrics, ${gpu.samples} samples): ${parts.join(', ')}.`
}

/**
 * An effect's details for its report row: its rounds, or its interval where it didn't settle; its cost in GPU cycles;
 * and how the clock moved between its frames off and on.
 */
export function effectDetails(effect, summary) {
  const details = [
    effect.settled
      ? `${effect.rounds} rounds`
      : Number.isFinite(effect.interval)
        ? `±${effect.interval.toFixed(2)} ms after ${effect.rounds} rounds`
        : `${effect.rounds} round${effect.rounds === 1 ? '' : 's'}, too few for an interval`,
  ]
  if (Number.isFinite(effect.cyclesMs)) {
    details.push(`${effect.cyclesMs.toFixed(2)} ms in cycles at ${summary.clock.mhz.toFixed(0)} MHz`)
  }
  if (effect.clockMoved > 0) {
    const { on, off } = effect.clock
    if (Number.isFinite(on.mhz) && Number.isFinite(off.mhz)) {
      details.push(`clock ${off.mhz.toFixed(0)} → ${on.mhz.toFixed(0)} MHz`)
    } else if (on.state !== off.state) details.push(`${off.state} → ${on.state} state`)
  }
  return details
}

/** The report's line on recordings past the first: until the effects settled, or which didn't. Null for one. */
export function recordingsNote(summary) {
  if (summary.recordings < 2) return null
  const unsettled = summary.effects.filter((effect) => !effect.settled).map((effect) => effect.name)
  const recorded = `Instruments recorded ${summary.recordings} times, adding rounds`
  if (unsettled.length === 0) return `${recorded} until the effects settled within ±${summary.tolerance} ms.`
  return `${recorded} up to ${summary.rounds}: ${unsettled.join(', ')} didn't settle within ±${summary.tolerance} ms.`
}

/** The report's warning on effects whose frames off and on ran at different GPU clocks, or null. */
export function clockWarning(summary) {
  const moved = summary.effects.filter((effect) => effect.clockMoved > 0)
  if (moved.length === 0) return null
  const names = moved.map((effect) => `${effect.name} (${effect.clockMoved} of ${effect.rounds})`).join(', ')
  const correction = moved.every((effect) => Number.isFinite(effect.cyclesMs))
    ? 'their costs in cycles correct that to first order'
    : 'under sudo, powermetrics measures the clock and costs them in cycles too'
  return `The GPU's clock moved between the frames off and on in rounds of ${names}: their costs include the clock change, and ${correction}.`
}
