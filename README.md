<h1 align="center"><img src=".github/header.svg" width="900" alt="webgpu-trace"></h1>

> A GPU profiler for WebGPU pages on the Mac: how long each frame, pass and effect takes.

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
| `--out=file` | `/tmp/<page>-<date>.trace` | Where to save the trace, with the screenshot beside it as a `.png`. |
| `--gpu-clock` | off | Samples the GPU's clock with `powermetrics`, through sudo, which asks for your password once. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. |
| `--pixel-ratio=n` | the screen's DPI | The page's `devicePixelRatio`. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--toggle-tolerance=s` | 0.0001 | An effect has settled once its cost's 95% interval is within ± this. One that hasn't gets 2 more rounds, in a second recording. |
| `--shaders` | off | Profiles a frame's shaders with `gpudebug`: the costliest, with their registers and spills. Needs an M3 or later, Developer Mode, and a terminal in a GUI login session. |
| `--gputrace` | off | Also saves a frame of the page as a `.gputrace` beside the trace, to open in Xcode's Metal Debugger. |
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Lists the flags. |

