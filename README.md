<h1 align="center"><img src=".github/header.svg" width="900" alt="webgpu-trace"></h1>

> Profile your WebGPU scenes, with Xcode

## Requirements

You will need:

- **macOS** with **Xcode** installed, needed for Instruments' `xctrace`. Install it from the
  [App Store](https://apps.apple.com/app/xcode/id497799835), then open it once to accept the license.
- **Node.js** 22.15 or newer.

## Usage

Run it in your project's folder, with the page's path:

```sh
npx webgpu-trace index.html
```

If your demo has a "Start" button:

```sh
npx webgpu-trace examples/physics.html --click=Start
```

You can also make it toggle some effects on/off from your GUI of choice:

```sh
npx webgpu-trace examples/sky.html --toggle=Bloom/Enabled
```

No dev server is needed. It will record a trace and print a report directly in the console:

![The report webgpu-trace prints in the terminal](.github/screenshot.png)

### Limits

After timing the frames, webgpu-trace records a few more with the GPU's performance counters. For each pass that takes
3% of the frame or more, it shows the GPU units the pass keeps busiest, as a share of their peak: F32 or F16 math,
integer math, control flow, the L1 or last level cache, texture reads and writes, device memory. It also shows its
occupancy, the share of the shader cores its threads hold. A unit near 100% is the pass's bottleneck. Low numbers all
round, with low occupancy, mean the GPU mostly waits: on memory, or for more work. A pass whose shaders spill
registers to memory gets a ▲ with the bytes each thread spills. On an M1 or M2, a compute pass whose kernels use so many
registers that a threadgroup can't hold the GPU's 1024 threads gets a ▲ with the most it holds: fewer of its threads then
run at once. From the M3 on, the GPU gives threads their registers as they run, so this never limits them.

The report also warns when the GPU split a render pass during the run, as its geometry overflowed the tile buffer,
which writes the pass to memory and reads it back, and when it recovered from a hang or fault.

### GPU memory

The report adds up the GPU memory the page's textures, render targets and buffers hold as the run ends, and lists the
largest by their labels, three.js's texture names, with their size, mips and format. A texture is one the page wrote
from the CPU, as an image it loaded; a render target one only the GPU wrote, drawing or computing it. Each is sized as
WebGPU creates it, so Metal's own padding and compression aren't in it, and one the page dropped without destroying
it counts, as a bind group or view may still keep it. With `--shaders`, Metal's sizes from the captured frame show beside them, as
`gpudebug` lists what Metal allocated: each kind's, and each resource's, found by its size and format, as Metal often
keeps no label for a texture.

### Sharing the GPU

Two runs timing the GPU at once would slow each other down. webgpu-trace waits, for as long as it takes, while another
of its runs uses the GPU, or any other job that takes the same lock, and says which job it waits for. It takes a lock
over only once its owner has exited. The lock is the folder `/tmp/gpu-lock/gpu.lock`, made with `mkdir`, whose `owner`
file holds its owner's pid, start time and command, and waiters queue in `/tmp/gpu-lock/queue`. A run started with
`GPU_LOCK_HELD` set to the lock owner's pid runs inside that owner's lock.

### Shaders

`--shaders` captures one frame of the page and replays it with macOS's `gpudebug`, which tells which shaders each pass
runs: the report lists the costliest, with the registers each thread uses and the bytes it spills. Their times are
the passes' own, from Instruments: a shader that runs alone in a pass gets the pass's time on its GPU channel, and
shaders that share a pass split it by their times in the replay, marked `~`. A shader in a pass that matches none of
the Passes rows keeps its time in the replay, marked `*`.

Under each shader, a line says what holds it back, from the GPU's counters over the time it ran in the replay. It is
ALU-bound, control-flow-bound or memory-bound when its busiest unit of that kind runs at 50% of its peak or more.
Otherwise it is waiting: its threads mostly wait, on memory or for more work, and its occupancy tells which. Meters
show its busiest ALU unit, its control flow and its busiest memory unit, then its occupancy against the most the GPU
allowed it, `░`, with what lowered that: register pressure, L1 cache pressure, memory request stalls or texture
decompression stalls. Last come its draws or dispatches and the instructions they ran. A shader that ran beside
others, as draws in one render pass do, shares their counters, marked `≈`. Which lines of a shader cost the most, only
Xcode tells: open a `--gputrace` capture in its Metal Debugger.

Heatmaps show where on screen the longest render passes spent their fragment shaders' time: their cost, split into ALU
and non-ALU, how long their SIMD groups took, their thread divergence, instructions and overdraw, and which draw drew
each pixel. They're saved beside the trace, a folder per pass, and the report previews the cost, ALU, non-ALU and
latency maps of the three longest in the terminal, with [terminal-image](https://github.com/sindresorhus/terminal-image).
Deeper red is costlier; gray tiles ran on GPU cores the replay didn't sample, and the previews leave them out where
they can.

It needs an M3 or later, macOS 27, a terminal in a GUI login session, and Developer Mode
(`sudo DevToolsSecurity -enable`): without it, the GPU tools wait on a password dialog the terminal can't show.

`--gputrace` captures one frame of the page beside the trace, to open in Xcode's Metal Debugger on any Apple silicon
Mac: its shader profiler costs each shader, and each line of it.

### Effects

webgpu-trace will switch each effect you specify off and on while it records, with the others as the demo starts, and reports what it costs. There are three ways to give it effects:

- Export an `effects` object from the page's module script, one switch per effect the demo starts with on:

  ```js
  export const effects = {
    Bloom: (enabled) => {
      params.bloom = enabled
      buildPostProcessing()
    },
    'Ambient Occlusion': (enabled) => {
      params.ao = enabled
      buildPostProcessing()
    },
  }
  ```

  A Vite build drops this export, so use `--toggle` on a build.

- `--toggle=Bloom` clicks the page's checkbox labelled "Bloom", from lil-gui or any HTML. `--toggle=Bloom/Enabled`
  picks the "Enabled" checkbox in the "Bloom" folder.
- `--hide=Trees,Water` costs the visibility of the three.js objects with those names.

### Flags

| Flag | Default | |
| ---- | ------- | --- |
| `--settle=s` | 3 | Seconds of animation before recording, and again after `--click`. |
| `--click=text` | | Clicks the element with this text first, to get past a start screen. |
| `--toggle=name,folder/name` | the exported effects | The effects to cost instead, exported ones or checkboxes. `none` costs none. |
| `--toggle-rounds=n` | 3 | Times each effect is switched off and on in one recording. |
| `--hide=name,name` | | Also costs the visibility of these three.js objects. |
| `--out=file` | `/tmp/<page>-<date>.trace` | Where to save the trace, with the screenshot beside it as a `.png`, and the heatmaps of `--shaders` as a `.heatmaps` folder. |
| `--gpu-clock` | off | Samples the GPU's clock with `powermetrics`, through sudo, which asks for your password once. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. |
| `--pixel-ratio=n` | the screen's DPI | The page's `devicePixelRatio`. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--toggle-tolerance=s` | 0.0005 | An effect has settled once its cost's 95% interval is within ± this. One that hasn't gets 2 more rounds, in a second recording, if they would settle it. |
| `--shaders` | off | Profiles a frame's shaders with `gpudebug`: the costliest, with their registers, their spills and what holds each back. Needs an M3 or later, Developer Mode, and a terminal in a GUI login session. |
| `--gputrace` | off | Also saves a frame of the page as a `.gputrace` beside the trace, to open in Xcode's Metal Debugger. |
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Lists the flags. |

