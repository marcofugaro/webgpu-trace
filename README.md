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

After timing the frames, webgpu-trace records a few more with the GPU's performance counters. Each pass that takes 3%
of the frame or more gets a row in two tables, laid out as the Shaders below. The first has its time and what holds it
back: math when a math unit runs at 50% of its peak or more, branching when its control flow does, or the name of the
memory unit that does, like texture cache. Otherwise it is waiting: on memory, or for more work. The second has the
numbers, a column per unit, each its load as a share of its peak (F32, F16, integer or complex math, branching, the L1
or last level cache, texture reads and writes, device memory), bright from 50%, then its occupancy, the share of the
GPU's thread slots its threads hold. A unit gets a column when it's a row's busiest of its kind or at 10% or more. A
glossary under the tables explains each word.

A pass whose shaders spill registers to memory gets a ▲ under spills, with the bytes each thread spills. On an M1 or M2,
a compute pass whose kernels use so many registers that a threadgroup can't hold the GPU's 1024 threads gets a ▲ under
threads a group, with the most it holds: fewer of its threads then run at once. From the M3 on, the GPU gives threads
their registers as they run, so this never limits them.

The report also warns when the GPU split a render pass during the run, as its geometry overflowed the tile buffer,
which writes the pass to memory and reads it back, and when it recovered from a hang or fault.

### GPU memory

The report adds up the GPU memory the page's textures, render targets and buffers hold as the run ends, and lists the
largest by their labels, three.js's texture names, with their size, mips and format. A texture is one the page wrote
from the CPU, as an image it loaded; a render target one only the GPU wrote, drawing or computing it. Each is sized as
WebGPU creates it, so Metal's own padding and compression aren't in it, and one the page dropped without destroying it
counts, as a bind group or view may still keep it. Where the shaders are profiled, Metal's sizes from the captured frame
show beside them, as `gpudebug` lists what Metal allocated: each kind's, and each resource's, found by its size and
format, as Metal often keeps no label for a texture.

### Sharing the GPU

Two runs timing the GPU at once would slow each other down. webgpu-trace waits, for as long as it takes, while another
of its runs uses the GPU, or any other job that takes the same lock, and says which job it waits for. It takes a lock
over only once its owner has exited. The lock is the folder `/tmp/gpu-lock/gpu.lock`, made with `mkdir`, whose `owner`
file holds its owner's pid, start time and command, and waiters queue in `/tmp/gpu-lock/queue`. A run started with
`GPU_LOCK_HELD` set to the lock owner's pid runs inside that owner's lock.

### Shaders

webgpu-trace captures one frame of the page and replays it with macOS's `gpudebug`, which tells which shaders each pass
runs: the report lists the costliest in two tables, a row each. The first has its stage, its GPU time a frame with a
bar, what holds it back, its draws or dispatches, the instructions they ran, the registers each thread uses and the
bytes it spills to slower memory, marked `▲`. Their times are the passes' own, from Instruments: shaders that share a
pass split its time by their times in the replay, marked `~`, and a shader in a pass that matches none of the Passes
rows keeps its time in the replay, marked `*`. gpudebug needs an M3 or later, Developer Mode and a terminal in a GUI
login session; without them, the notes say why the shaders weren't profiled.

What holds a shader back comes from the GPU's counters over the time it ran in the replay: math when its math units ran
at 50% of their peak or more, branching when its control flow did, or the name of the memory unit that did, like texture
reads. Otherwise it is waiting: its threads mostly waited, on memory or for more work. The second table has those
numbers, as the Limits' does: each unit's load as a share of its peak, and its occupancy (the share of the GPU's thread
slots its threads held, of the most the GPU allowed, with a footnote for what lowered that). Shaders drawn in one render
pass share its counters, as gpudebug can't measure them apart: a footnote on their names says which pass. A glossary
under the tables explains each word. A terminal too narrow for a table gets its columns in more tables, each with the
names. Which lines of a shader cost the most, only Xcode tells: open the `.gputrace` capture in its Metal Debugger.

Heatmaps show where on screen the longest render passes spent their fragment shaders' time: their cost, split into ALU
and non-ALU, how long their SIMD groups took, their thread divergence, instructions and overdraw, and which draw call
shaded each pixel. They're saved beside the trace, a folder per pass, and the report previews the longest one's cost
map in the terminal, as large as it fits, with [terminal-image](https://github.com/sindresorhus/terminal-image). Deeper
red is costlier. Under it come four more maps, one under another, each with its file above it, and a line for each
that's flat. The maps take 90% of the terminal's width, and the page's screenshot at the top of the report 75%, or all
of it in a terminal of 125 columns or fewer, about 1000 px:

- **Draw calls**, which one shaded each pixel, colored by its share of the pass's cost, as d3's
  `interpolateCubehelixLong("purple", "yellow")` would: purple for the cheapest, through blue and green, to yellow for
  the costliest. The draw calls are listed under it with their shares, by their shaders' names (three.js's material
  names), then those whose pixels cost more than the average, by how much: which object to work on.
- **Overdraw**, how many layers each pixel was shaded: wasted shading, which a depth prepass, sorting front to back or
  fewer transparent layers saves.
- **Divergence**, the lanes of a SIMD group that branches left idle: an `if`, a loop or a `discard` that splits
  neighbouring pixels.
- **Instructions**, the instructions run per pixel: where the shader runs more code than elsewhere, which a simpler
  shader or a cheaper level of detail there saves. Where the cost is high and they're few, the cost comes from costly
  instructions, like texture reads, rather than many.

Each of the four is on its own scale, up to its top 1%. gpudebug's cost map is its ALU
map, and its non-ALU map has a scale of its own, so the two don't split one cost into shares. gpudebug samples the
counters on only some GPU cores, and grays the tiles the others ran, about three in four: the saved maps keep them
gray, and the preview estimates them from the draw that covered each pixel and its overdraw, which gpudebug maps in
full.

It needs an M3 or later, macOS 27, a terminal in a GUI login session, and Developer Mode
(`sudo DevToolsSecurity -enable`): without it, the GPU tools wait on a password dialog the terminal can't show.

### Captures

Beside the trace, for Instruments, each run saves:

- a `.gputrace` of one frame of the page as the recording starts, captured in a process of its own while xctrace saves
  the trace, to open in Xcode's Metal Debugger on any Apple silicon Mac: its shader profiler costs each shader, and
  each line of it.
- a Chrome trace of the recordings, as a `.json`, to open in Chrome DevTools' Performance panel or in
  [Perfetto](https://ui.perfetto.dev): the page's frames inside the blocks each effect ran on or off in, each GPU
  channel's work named after its passes, and other processes' GPU work, which the report leaves frames out for.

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
| `--out=file` | `/tmp/<page>-<date>.trace` | Where to save the trace, with a Chrome trace beside it as a `.json`, a frame as a `.gputrace`, the screenshot as a `.png`, and the heatmaps of its shaders, where they're profiled, as a `.heatmaps` folder. |
| `--gpu-clock` | off | Samples the GPU's clock with `powermetrics`, through sudo, which asks for your password once. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. |
| `--pixel-ratio=n` | the screen's DPI | The page's `devicePixelRatio`. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--toggle-tolerance=s` | 0.0005 | An effect has settled once its cost's 95% interval is within ± this. One that hasn't gets 2 more rounds, in a second recording, if they would settle it. |
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Lists the flags. |

