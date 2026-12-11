<h1 align="center"><a href="https://marcofugaro.github.io/webgpu-trace/"><img src=".github/header.svg" width="900" alt="webgpu-trace"></a></h1>

## Requirements

- **macOS** with **Xcode**, for Instruments' `xctrace`. Install it from the [App Store](https://apps.apple.com/app/xcode/id497799835), then open it once to accept its license.
- Or **Windows**, or **Linux** with a Vulkan driver, where WebGPU timestamp queries time the passes, without the Shaders, Limits and Heatmaps sections.
- **Node.js** 22.15 or newer.
- For the Shaders and Heatmaps sections: an M3 chip or later, macOS 27 and Developer Mode enabled  (`sudo DevToolsSecurity -enable`).

## Usage

Run it in your project's folder, with the page's path:

```sh
npx webgpu-trace index.html
```

No dev server is needed. It times the GPU with Instruments, or WebGPU timestamp queries on Windows and Linux, and prints the report in your terminal:

<img width="600" src=".github/screenshot.png" alt="The report webgpu-trace prints in the terminal">

### Agent skill

Or give your coding agent the skill to run webgpu-trace and act on its report:

```sh
npx skills add https://github.com/marcofugaro/webgpu-trace
```

Then just ask:

```text
Use webgpu-trace to optimize the performance of index.html
```

### Captures

Each run saves the report as a page, a `.html` with full heatmaps and interactive graphs inside, to open in any browser.

<img width="500" src=".github/report.webp" alt="The report webgpu-trace saves as an HTML page">

Beside it:

- on macOS, a `.trace`, to open in Instruments.
- on macOS, a `.gputrace` to open in Xcode's Metal Debugger: its  shader profiler costs each shader, and each line of it.
- a Chrome trace, a `.json` to open in Chrome DevTools' Performance panel or in [Perfetto](https://ui.perfetto.dev).
- the page's screenshot, a `.png`, and if the shaders are profiled, their heatmaps, in a `.heatmaps` folder.

### Effects

webgpu-trace switches each effect **off and on** while it records, and reports what
each one costs. Declare the effects in one of three ways:

- Export an `effects` object from the page's module script, a switch for each effect the page starts with on:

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

- `--toggle=Bloom` clicks the page's checkbox labelled "Bloom", from lil-gui or any HTML. `--toggle=Bloom/Enabled` picks the "Enabled" checkbox in the "Bloom" folder.
- `--hide=Trees,Water` costs the visibility of the three.js objects with those names.

### Flags

| Flag | Default | |
| ---- | ------- | --- |
| `--settle=s` | 3 | Seconds of animation before recording, and again after `--click`. |
| `--click=text` | | Clicks the element with this text first, to get past a start screen. |
| `--toggle=name,folder/name` | the exported effects | The effects to cost instead: exported ones, or checkboxes by label. `none` costs none. |
| `--toggle-rounds=n` | 3 | Times each effect is switched off and on in one recording. |
| `--hide=name,name` | | Also costs the visibility of these three.js objects. |
| `--out=file` | `/tmp/<page>-<date>.trace` | Where to save the trace, with the captures beside it. None of them may exist yet. |
| `--gpu-clock` | off | macOS only. Samples the GPU's clock with `powermetrics`, through sudo, which asks for your password once. The report then warns when the clock held the fps back. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. |
| `--pixel-ratio=n` | the screen's | The page's `devicePixelRatio`. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--toggle-tolerance=s` | 0.0005 | An effect has settled once its cost's 95% interval is within ± this. One that hasn't gets 2 more rounds, in a second recording, if they would settle it. |
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Lists the flags. |
