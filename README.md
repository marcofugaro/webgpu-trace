<h1 align="center"><img src=".github/header.svg" width="900" alt="webgpu-trace"></h1>

A GPU profiler for WebGPU pages on the Mac: how long each frame, pass and effect takes.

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
npx webgpu-trace examples/sky.html --toggle=Bloom/Enabled --hide=Trees
```

No dev server is needed. It will record a trace and print a report directly in the console:

![The report webgpu-trace prints in the terminal](.github/screenshot.png)

### Effects

webgpu-trace switches each effect off and on while it records, with the others as the demo starts, and reports what it
costs. There are three ways to give it effects:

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
| `--logs` | off | Shows the page's console output. Its errors and warnings are listed at the end either way. |
| `--help` | | Lists the flags. |

