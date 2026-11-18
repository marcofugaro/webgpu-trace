<h1 align="center"><img src="media/header.svg" width="900" alt="webgpu-trace"></h1>

Measures a WebGPU page's frames on a Mac's GPU with Instruments: the GPU time per frame (vertex, fragment and
compute), the frames a second the page ran at, each pass's share of the GPU time, and what each effect costs,
switching it off and on. It works with any WebGPU page,
raw WebGPU or any library's, and with three.js's `WebGPURenderer` names the passes after their scenes and render
targets.

## Requirements

- macOS with Xcode, for Instruments' `xctrace` (the Command Line Tools alone don't have it), selected and its license
  accepted:

  ```sh
  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
  sudo xcodebuild -license accept
  ```

- Node.js 22.15 or newer.
- A project whose pages render with WebGPU, laid out as Vite serves it (pages and `public/` at its root), with its
  `npm install` done. A built site works too, run in its build folder (`dist/`).

## Install

In your project:

```sh
npm install --save-dev webgpu-trace
```

Or skip this: `npx` downloads webgpu-trace the first time it runs.

## Usage

Run it in the project's folder, with the page's path in the project:

```sh
npx webgpu-trace index.html
npx webgpu-trace examples/physics.html --click=Start
npx webgpu-trace examples/sky.html --toggle=Bloom/Enabled --hide=Trees
```

The page loads from the project's files, so no dev server is needed. It runs in Node without a browser, on Dawn
(Chrome's WebGPU) on the Metal GPU, at a steady 60 frames a second, with happy-dom as its DOM. Its
`requestAnimationFrame` callbacks make the frames. The report prints in the terminal, and the recording is saved as a
`.trace` file to open in Instruments, beside a screenshot of the page's canvas as the recording started.

The page's scripts run as in a browser: classic scripts first, in the global scope, then module scripts, inline or
not, with bare imports from the project's `node_modules` or from the page's import map, and `https:` imports
downloaded once. `DOMContentLoaded` and `load` fire after them. CSS isn't loaded and nothing is laid out: every
element measures as big as the window, unless its inline style sets its size in pixels, so a canvas sized from its
`clientWidth`, `getBoundingClientRect()` or a `ResizeObserver` fills the window, and an `IntersectionObserver` sees
it in view. 2D canvases draw nothing, and workers have no WebGPU: a page that renders from a worker, through an
`OffscreenCanvas`, can't be timed.

The page's code runs as Node code, without a browser's sandbox, so webgpu-trace opens only local pages: run it on code
you trust.

Passes drawn by three.js's `WebGPURenderer`, from any copy of three, bundled or not, are named after their scenes and
render targets. Other pages' passes go by the labels they give `beginRenderPass` and `beginComputePass`, or else by
their order in the frame: `render pass 1`, `compute pass 1`.

For steady numbers, close other GPU work first, and compare timings only from the same Mac. A Mac that's warm, or
fanless under a long load, lowers its GPU's clock, and the page draws fewer frames a second. To see it, run with
`--gpu-clock`: `powermetrics` then samples the GPU's clock as root, through sudo, which asks for your password once.
The report shows the clock, warns when the GPU set the pace below its top clock, and flags the effects whose frames off
and on ran at different clocks.

## The report

The GPU time section's heading gives the frames a second the page ran at, counted just before the recording, which
costs CPU time: a page short of CPU runs slower while it records. Its Frame bar is how long the GPU was busy with a
frame, the median one, split by pass. Each section's bars share a scale with │ at the 16.67 ms of a 60 fps frame: it
runs 30% to 50% past it, more the wider the bars, and further to fit the longest. The Vertex, Fragment and Compute
bars below it divide that time between the GPU's channels: geometry, pixels and compute shaders.

Channels, passes and consecutive frames run at once: the time they overlap is split between them, so it counts once.
The channels and the passes then add up to the frame, a pass's pieces across the channels add up to its own time, and
the frames add up to the time the GPU was busy: when the GPU sets the pace, a frame takes as long as the time between
frames. Instruments shows each pass's full time instead, more where it overlaps others.

## Effects

Besides the GPU time of each frame and render pass, webgpu-trace costs effects: it switches each off and on while it
records, and reports how much the frame's time changes either way, ± its 95% margin of error where that's wider than
`--tolerance`. An effect that makes the frame faster, as one that lowers the resolution can, shows what it saves, as a
time like any other; one that seems to only by less than its margin shows 0, as that's noise. It finds the effects in
three ways.

The page's module script can export them as `effects`, each a switch, to cost them on every run:

```js
export const effects = {
  Bloom: (enabled) => {
    bloomPass.enabled = enabled
  },
  Fog: { set: setFog, enabled: false }, // starts off
}
```

Nothing reads it in a browser. Effects set up in another module are exported from the page's script all the same:
`export { effects } from './post.js'`. A Vite build drops the page script's exports: in a build, use `--toggle`.

`--toggle` clicks the page's checkboxes, from any GUI, by their label (`--toggle=Bloom`) or with the titles of the
folders they're in (`--toggle=Bloom/Enabled`).

On a three.js page, `--hide=Trees,Water` costs the visibility of the objects with those names.

## Flags

| Flag | Default | |
| ---- | ------- | --- |
| `--click=text` | | Clicks the element with that text first, to get past a start screen. |
| `--toggle=name,folder/name` | the exported effects | The effects to cost instead: exported ones or checkboxes, by name. `none` costs none. |
| `--hide=name,name` | | Also costs the visibility of the three.js objects with these names. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. By default, the main screen less its menu bar, Dock and 110 px of browser UI. |
| `--pixel-ratio=n` | the screen's | The page's `devicePixelRatio`. |
| `--settle=ms` | 3000 | Animation before the recording, and again after `--click`. |
| `--frames=n` | 30 | At least this many frames per settle. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--rounds=n` | 3 | Times each effect is switched off and on, in one recording. |
| `--max-rounds=n` | the `--rounds` | Most times: more recordings add two rounds of each effect whose cost hasn't settled, up to this. |
| `--tolerance=ms` | 0.1 | An effect settles once its cost's 95% interval is within ±tolerance. |
| `--frames-in-flight=n` | 2 | Frames the GPU may still draw when the next starts: 2 as in Chrome, 1 waits for each. |
| `--clock=real` | pinned | The page's clock. |
| `--out=file` | `/tmp/<page>-<date>.trace` | The trace document, for Instruments, and beside it the screenshot, as a `.png`. |
| `--gpu-clock` | off | Measures the GPU's clock with `powermetrics`, through sudo. |
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Shows the flags, as a run without arguments does. |
