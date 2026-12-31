---
title: Recording Sessions
description: Record terminal sessions, play them back, animate them as GIF/SVG/APNG, and compare across backends.
---

# Recording Sessions

A [Recording](../concepts/recording) is a captured terminal session. This guide
covers the everyday how-to: capture one with **record**, replay it with **play**,
animate it with **view**, and diff it across backends with **compare**.

For the underlying mental model — the three tracks, the formats — see the
[Recording concept page](../concepts/recording).

## Quick Start

Install `@termless/cli` (under Node, `npm install -D @termless/cli node-pty` and run `npx termless`; on Bun, `bun add -d @termless/cli` and `bunx termless`, or one-shot `bunx --package @termless/cli termless …` without `node-pty`). Substitute your own command after `--`:

::: code-group

```bash [npm]
# Record a command — no -o → out.gif in the cwd
npx termless record -- <your-command>

# A folder bundle — out.{ttyz,gif,cast,tape}
npx termless record -o demos/ -- <your-command>

# Play a recording back and render a GIF
npx termless play demo.tape -o demo.gif

# Native recordings prefer commands, then disclose an io fallback
npx termless play ./session.ttyz
npx termless play --source=io ./session.tty

# Compare across backends — same recording, two emulators
npx termless compare demo.tape -b vterm,ghostty --mode side-by-side
```

```bash [bun]
bunx termless record -- <your-command>
bunx termless record -o demos/ -- <your-command>
bunx termless play demo.tape -o demo.gif
bunx termless compare demo.tape -b vterm,ghostty --mode side-by-side
```

:::

## Record

`termless record` captures a [Terminal](../concepts/terminal) into a Recording.
Alias: `termless rec`.

### One output flag — `-o`

`record` has exactly one output flag. The _shape_ of each `-o` value picks the
mode — there is no separate format flag and no separate screenshot flag:

```bash
# No -o → a single out.gif in the cwd
npx termless record -- <your-command>

# A trailing slash → a folder bundle: out.ttyz, out.gif, out.cast, out.tape
npx termless record -o demos/ -- <your-command>

# An extension → that single file. -o is repeatable.
npx termless record -o demo.gif -o demo.cast -- <your-command>

# A single still PNG
npx termless record -o shot.png -- <your-command>
```

The extension picks the format: `.gif` / `.apng` / `.png` are raster (they
consult the renderer — see below), `.svg` is vector (1 frame produces a static
SVG; more than 1 frame produces an animated SVG with CSS keyframes), `.html` is
a scrubbable browser viewer, and `.ttyz` / `.tty` / `.tape` / `.cast` are
recording data.

### Bare `record` — the help gate

Run `termless record` with **no command** and it shows a short help panel —
what is about to be recorded, that it spawns a live `$SHELL`, how to stop it
(`exit` or Ctrl+D) — and waits for **Enter**. Only on Enter does the recording
start and the shell spawn. The help is never part of the recording.

```bash
# Shows the help gate, then records $SHELL on Enter
npx termless record
```

`record -- <cmd>` with an explicit command shows no gate — recording starts
immediately and the command's own exit ends it.

### Live chrome

While the recording runs, the captured grid is shown on your host terminal
**centered inside a chrome frame** — title bar, border, traffic-light dots —
so it's obvious where the recorded screen ends and your host terminal begins.
Because the live view renders the headless terminal's cell grid (not raw
bytes), TUI programs that use absolute cursor positioning (`vim`, `htop`,
anything emitting `\x1b[H`) stay inside the frame.

`--live-chrome` picks the style — same vocabulary as `--chrome`:

```bash
npx termless record -- <your-command>                        # default: macos chrome
npx termless record --live-chrome windows -- <your-command>
npx termless record --live-chrome none -- <your-command>     # raw stdout pipe
```

`--live-chrome none` falls back to the pre-chrome behavior — the recorded
bytes pipe straight to the host terminal at the top-left, with no frame.
Useful in narrow hosts, in pipes-to-file, and when the host terminal doesn't
render border glyphs well.

The live frame is **preview only** — the recording artifact (`.ttyz` / `.gif`
/ `.png` / `.svg`) is byte-identical regardless of `--live-chrome`. The
output's window chrome is controlled by `--chrome`.

### The renderer

Raster output (`.png` / `.gif` / `.apng`) is rasterized by a **renderer**:

- **`swash`** — pure-Rust cell-grid renderer with bundled fonts and full-colour emoji.
- **`resvg`** — `@resvg/resvg-js` SVG rasterizer. Cross-platform fallback.
- **`canvas`** — `@napi-rs/canvas` SVG rasterizer. Niche; prefer `resvg`.
- **`browser`** — opt-in headless Chromium (Playwright) for browser-exact shaping and emoji. Never chosen by `auto`.
- **`auto`** (default) — resolves `swash`, falling back to `resvg`, then `canvas`. Never `browser`.

The common case never touches `--renderer`.

```bash
# Force the resvg renderer
npx termless record --renderer resvg -o demo.gif -- <your-command>
```

### Scripted recording

Use inline tape commands with `-t` for reproducible, non-interactive recordings:

```bash
# Inline commands (newlines via \n)
npx termless rec -t 'Type "hello world"\nEnter\nSleep 1s\nScreenshot' -- bash

# With an output file
npx termless rec -t 'Type "ls -la"\nEnter\nScreenshot' -o listing.png -- bash
```

### Key-press stills

For a quick one-shot capture — send keys, then capture a still — use `--keys`
with an image `-o` (`--keys` always captures a single frame, so `.svg` output is
a static SVG):

```bash
# Run a TUI, navigate, capture a still
npx termless record --keys j,j,Enter -o /tmp/app.svg -- <your-command>

# Wait for specific text before pressing keys
npx termless record --wait-for "ready>" --keys Enter -o /tmp/out.png -- my-app

# Just capture text output
npx termless record --text -- ls -la
```

### Compat capture (macOS)

`termless record --compat` records against the **peekaboo** backend — it spawns
your real desktop terminal app (Ghostty / kitty / iTerm / Terminal.app), runs the
command after `--`, screenshots the window, and cleans up. Pixel-perfect for that
terminal, with your font and theme.

```bash
npx termless record --compat -- <your-command>
npx termless record --compat --terminal ghostty --cols 140 --rows 40 -o c.png -- <your-command>
```

Compat capture is macOS-only and needs a GUI session plus Screen Recording
permission. For routine visual iteration, plain `record` (`auto` renderer:
`swash` with `resvg` fallback) is faster and pops no window.

### Multiple outputs

`-o` is repeatable — record once, write several files:

```bash
npx termless record -o demo.gif -o demo.cast -- <your-command>
```

### Record options

| Option                   | Description                                                                         | Default                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `-o, --output <path...>` | Output path — extension picks the format, trailing `/` a folder bundle (repeatable) | `out.gif`                                                                  |
| `--renderer <kind>`      | Raster renderer: `swash`, `resvg`, `canvas`, `browser`, or `auto`                   | `auto`                                                                     |
| `-t, --tape <commands>`  | Inline tape commands (scripted mode)                                                | --                                                                         |
| `-b, --backend <name>`   | Terminal emulator backend for scripted mode (`-t`/`--tape`, `--keys`)               | `vterm` (scripted); live always uses `ghostty` (needs `@termless/ghostty`) |
| `--cols <n>`             | Terminal columns                                                                    | `80`                                                                       |
| `--rows <n>`             | Terminal rows                                                                       | `30`                                                                       |
| `--scale <n>`            | Raster resolution multiplier for `.gif`/`.apng`/`.png` — `1` native, `2` retina     | `2`                                                                        |
| `--timeout <ms>`         | Interactive duration cap; with `--keys` or `--wait-for`, wait bound                 | Unbounded interactive; `5000` for waits                                    |
| `--keys <keys>`          | Comma-separated key names to press, then capture a still                            | --                                                                         |
| `--wait-for <text>`      | Interactive: stop on text; `--keys`: wait before keys (default: `content`)          | --                                                                         |
| `--text`                 | Print terminal text to stdout                                                       | off                                                                        |
| `--raw`                  | Preserve terminal protocol responses (skip filtering)                               | off                                                                        |
| `--show-keys`            | Overlay keystroke badges on image frames                                            | off                                                                        |
| `--frames-dir <path>`    | Frame trace sidecar directory for `.tape` output                                    | `<tape>.frames`                                                            |
| `--no-frames`            | Do not write a `.frames` sidecar next to `.tape` output                             | off                                                                        |
| `--theme <name>`         | Color theme for screenshots (e.g. `dracula`, `nord`, `monokai`)                     | --                                                                         |
| `--chrome <style>`       | Window chrome on rendered output: `none`, `macos`, or `windows`                     | `none`                                                                     |
| `--live-chrome <style>`  | Live preview chrome: `macos`, `windows`, or `none`                                  | `macos` (bare); follows `--chrome`                                         |
| `--title <text>`         | Title text in the window chrome bar                                                 | the command                                                                |
| `--compat`               | Compat capture in a real desktop terminal app                                       | off                                                                        |
| `--terminal <name>`      | Compat terminal app (with `--compat`)                                               | auto-detect                                                                |
| `--cwd <path>`           | Working directory for the recorded command (with `--compat`)                        | --                                                                         |

A live recording always uses `ghostty` (install `@termless/ghostty` alongside `@termless/cli`); a scripted recording (`-t`/`--tape`, `--keys`) defaults to `vterm` (included with `@termless/cli`), or whatever `-b` names. Other defaults yield a README-droppable artifact: `80×30`, ~12 fps, and a ~300-frame cap.

## Play

`termless play` re-executes a Recording into a Terminal. It accepts `.cast`, `.tty`/`.ttyz`, `.tape`, and `-` (stdin):

```bash
# Play a recording (prints terminal text)
npx termless play demo.tape
npx termless play demo.cast

# Generate a screenshot
npx termless play demo.tape -o screenshot.png

# Generate an animated GIF
npx termless play demo.tape -o demo.gif

# Generate an animated SVG (CSS keyframes when >1 frame; static SVG for 1 frame)
npx termless play demo.tape -o demo.svg

# Generate an APNG
npx termless play demo.tape -o demo.apng
```

### Play options

| Option                   | Description                                                         | Default |
| ------------------------ | ------------------------------------------------------------------- | ------- |
| `-o, --output <path...>` | Output file(s), format detected from extension (repeatable)         | --      |
| `-b, --backend <name>`   | Backend(s), comma-separated; use `all` for every ready backend      | `vterm` |
| `--compare <mode>`       | Comparison mode: `side-by-side`, `diff`, `separate`, `grid`         | --      |
| `--cols <n>`             | Override terminal columns                                           | --      |
| `--rows <n>`             | Override terminal rows                                              | --      |
| `--show-keys`            | Overlay keystroke badges on frames                                  | off     |
| `--theme <name>`         | Color theme for screenshots (e.g. `dracula`, `nord`, `monokai`)     | --      |
| `--padding <n>`          | Padding between content and SVG edge in px                          | --      |
| `--border-radius <n>`    | Border radius for the SVG in px                                     | --      |
| `--window-bar <style>`   | Window bar style: `none`, `rings`, `colorful`                       | --      |
| `--window-bar-size <n>`  | Window bar height in px                                             | `40`    |
| `--margin <n>`           | Outer margin in px                                                  | --      |
| `--margin-fill <color>`  | Outer margin fill color (e.g. `#1a1a2e`)                            | --      |
| `--speed <n>`            | Playback speed multiplier (e.g. `2` for 2x)                         | --      |
| `--source <track>`       | Native source: `auto`, `commands`, or `io`                          | `auto`  |
| `--framerate <n>`        | Output framerate in FPS                                             | --      |
| `--frame-replay`         | Replay the tape's recorded `.frames` sidecar without spawning a PTY | off     |

For `.tty` bundle directories and `.ttyz` archives, `--source=auto` prefers a
non-empty `commands` track. If commands are absent or empty, it replays `io`
and prints `replaying from io (no commands present)`. Forcing `commands` or
`io` refuses with a remedy when that track is absent; it never silently changes
the requested source. Other input formats reject `--source` instead of silently
ignoring it.

## View

`termless view` presents a recording — by default it writes a self-contained,
scrubbable `viewer.html` next to the recording; with `--format gif` it animates
the recording's frames into a GIF. See
[Tracing Visual Bugs](./tracing-visual-bugs) for the scrubbable viewer.

```bash
# Scrub a recording in the browser
npx termless view ./mysession.ttyz

# Animate a recording to a GIF
npx termless view ./trace --format gif -o demo.gif
```

To embed a recording in browser docs, use the
[web player](./web-player) (`@termless/web-player`).

## Compare

`termless compare` plays one recording across two or more backends and diffs the
results — "does my TUI look the same in every terminal?" Pass at least two
backends with `-b` (or `-b all` for every ready backend); omitting `-b` or
passing only one backend exits with an error.

```bash
# Side-by-side comparison (default mode)
npx termless compare demo.tape -b vterm,ghostty --mode side-by-side -o comparison.png

# Separate screenshots per backend
npx termless compare demo.tape -b vterm,ghostty,xtermjs --mode separate -o ./out/

# Every installed, ready backend (legacy SVG grid)
npx termless compare demo.tape -b all --mode grid -o all-backends.svg

# Diff mode — pixel-diff overlays against the baseline backend
npx termless compare demo.tape -b vterm,ghostty --mode diff -o diff.png
```

`compare` is also reachable as `play --compare <mode>` — a thin alias.

### Comparison modes

| Mode           | Description                                                    |
| -------------- | -------------------------------------------------------------- |
| `separate`     | Individual screenshots per backend                             |
| `side-by-side` | Two backends side by side in one image                         |
| `grid`         | All backends in a grid layout                                  |
| `diff`         | Screenshots plus pixel-diff overlays against the first backend |

## Output Formats

Recordings render to multiple output formats — no Chromium by default (optional with `--renderer browser`), no ffmpeg:

| Format     | Extension | Type                                    | Dependencies           |
| ---------- | --------- | --------------------------------------- | ---------------------- |
| PNG        | `.png`    | Single frame                            | `@resvg/resvg-js`      |
| SVG        | `.svg`    | Single frame (1 frame) or animated (>1) | None (CSS keyframes)   |
| GIF        | `.gif`    | Multi-frame                             | `gifenc` (pure JS)     |
| APNG       | `.apng`   | Multi-frame                             | `upng-js` (pure JS)    |
| Web player | browser   | Interactive                             | `@termless/web-player` |

For `.svg`, frame count picks still versus animated automatically: 1 captured frame (including `--keys`) writes a static SVG, while 2 or more frames write an animated SVG with CSS keyframes.

The on-disk recording **formats** — `.tape`, `.cast`, `.tty`/`.ttyz` — are
documented under [Recording Formats](../reference/formats/).

## Programmatic Recording API

The public library reads both native encodings into the same Recording model:

```typescript
import { readRecording, trackAuthority } from "@termless/core"

const recording = readRecording("session.ttyz") // `.tty` has the same result
const authority = trackAuthority(recording)
// { intent: "commands" | null, observation: "io" | null }
```

## See Also

- [Recording](../concepts/recording) -- the concept and its three tracks.
- [Tracing Visual Bugs](./tracing-visual-bugs) -- the frames projection + scrubbable viewer.
- [Recording Formats](../reference/formats/) -- the `.tape`, `.cast`, and `.tty`/`.ttyz` specs.
- [Web Player](./web-player) -- embed a recording in browser docs.
- [Screenshots](./screenshots) -- single-frame SVG and PNG capture.
- [Multi-Backend Testing](./multi-backend) -- backend comparison in Vitest.
