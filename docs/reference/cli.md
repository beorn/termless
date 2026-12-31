---
title: CLI Reference
description: The Termless CLI — the four recording-domain verbs (record, view, play, compare) plus the config and diagnostic surfaces.
---

# CLI Reference

The `@termless/cli` package is a command-line tool built around the four
[recording-domain verbs](../concepts/overview#the-four-verbs) — **`record`**,
**`view`**, **`play`**, **`compare`** — plus the config and diagnostic surfaces
`backends`, `doctor`, `themes`, and the `mcp` server.

For the MCP server tool list, see the [MCP Reference](./mcp).

## Installation

::: code-group

```bash [npm]
npm install -D @termless/cli node-pty
npx termless --help
```

```bash [bun]
bun add -d @termless/cli
bunx termless --help
```

```bash [pnpm]
pnpm add -D @termless/cli node-pty
pnpm exec termless --help
```

```bash [yarn]
yarn add -D @termless/cli node-pty
yarn termless --help
```

:::

Under Node.js, `record`, `play`, and `mcp` spawn a PTY and require `node-pty` alongside `@termless/cli`. Bun has built-in PTY support and does not need `node-pty`.

With a local dev dependency, run the CLI as `npx termless …` (npm) or `bunx termless …` (Bun). Install globally (`npm install -g @termless/cli`) if you want bare `termless` on your `PATH`.

Or run one-shot without installing locally (substitute your own command after `--`; under Node, commands that spawn a PTY still need `node-pty` installed):

::: code-group

```bash [npm]
npx -y --package @termless/cli termless backends
```

```bash [bun]
bunx --package @termless/cli termless backends
# Live `record` also needs @termless/ghostty:
bunx --package @termless/cli --package @termless/ghostty termless record -o demo.gif -- <your-command>
```

:::

Examples below use `termless …` as shorthand — prefix with `npx` (or `bunx`) when installed locally.

## `termless record` {#record}

Capture a terminal session into a [Recording](../concepts/recording) and write
it to one or more output files. Alias: `termless rec`.

`record` has exactly **one output flag — `-o`**. The _shape_ of each `-o`
value picks the mode; there is no separate format flag and no separate
screenshot flag.

| Invocation                             | Output                                                             |
| -------------------------------------- | ------------------------------------------------------------------ |
| `termless record -- <cmd>` (no `-o`)   | `out.gif` — a single file in the cwd                               |
| `termless record -o demos/ -- <cmd>`   | `demos/` folder — `out.ttyz` · `out.gif` · `out.cast` · `out.tape` |
| `termless record -o a.gif -o b.cast`   | exactly `a.gif` + `b.cast` (`-o` is repeatable)                    |
| `termless record -o shot.png -- <cmd>` | a single still PNG                                                 |
| `termless record` (no command)         | shows a help gate, then records a live `$SHELL` on Enter           |

The `-o` extension picks the format; the format decides whether a renderer
is involved:

| Extension                      | Format                                                     | Renderer                          |
| ------------------------------ | ---------------------------------------------------------- | --------------------------------- |
| `.gif` `.apng`                 | raster animation                                           | the renderer — `auto` (see below) |
| `.png`                         | raster still                                               | the renderer — `auto` (see below) |
| `.svg`                         | vector (1 frame → static SVG; >1 frame → animated CSS SVG) | none (vector)                     |
| `.html`                        | scrubbable browser viewer                                  | none server-side                  |
| `.ttyz` `.tty` `.tape` `.cast` | recording data                                             | none                              |

For `.svg`, frame count picks static versus animated automatically: a single captured frame (including `--keys`) writes a still SVG, while 2 or more frames write an animated SVG.

### Renderers

A **renderer** rasterizes captured frames into pixels. `--renderer` picks one;
the default is `auto`.

| Renderer  | How it works                                                                                                                                                                                                                               | Use it for                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `swash`   | Renders the **cell grid directly** (no SVG) via the pure-Rust `swash` crate — composites **full-colour emoji** from their native colour tables. Bundled font chain: JetBrains Mono + Noto Sans Symbols 2 + Symbols Nerd Font + Noto Emoji. | The default — highest fidelity.                                                |
| `resvg`   | Renders each frame's SVG via `@resvg/resvg-js`, handed the same bundled fonts. Clean glyph coverage; no native build.                                                                                                                      | Cross-platform fallback.                                                       |
| `canvas`  | Rasterizes the SVG through `@napi-rs/canvas`. Its `drawImage` path ignores registered fonts, so some glyphs tofu.                                                                                                                          | Niche; prefer `resvg`.                                                         |
| `browser` | Rasterizes each frame's SVG in **headless Chromium** (Playwright) — a real browser text engine for Chrome-identical shaping, font fallback, ligatures, and colour emoji. **Absolute-max fidelity.**                                        | Premium opt-in: marketing assets + a fidelity oracle against `swash`/`canvas`. |
| `auto`    | Resolves to `swash`, falling back to `resvg` then `canvas`. Never `browser`.                                                                                                                                                               | The default.                                                                   |

`auto` prefers `swash` — it consumes the cell grid directly, so colour emoji,
Nerd Font icons and box-drawing all render faithfully. Where the swash native
binding is unavailable it falls back to `resvg`, which renders the SVG path
with the same bundled fonts.

### `browser` — the premium opt-in tier

`browser` is the **highest-fidelity** renderer: it hosts each frame's SVG in a
headless-Chromium page and screenshots it, so output matches Chrome exactly
(shaping, fallback, ligatures, colour emoji). It is **opt-in only** and never
chosen by `auto` — Chromium is a hundreds-of-MB dependency, too heavy for a
default or CI. Reach for it for one-off README/blog assets, or as a correctness
**oracle** (render the same frame via `browser` and `swash`, diff them).

Playwright is an **optional** dependency — a default install omits it and
`swash`/`resvg`/`canvas` are unaffected. Install it before using `--renderer
browser`:

::: code-group

```bash [npm]
npm install -D playwright
npx playwright install chromium
```

```bash [bun]
bun add -d playwright
bunx playwright install chromium
```

:::

Without playwright, `--renderer browser` fails fast with that exact install
hint.

```bash
# Bare record — shows a help gate, then records a live $SHELL on Enter
$ termless record

# Record a command — no -o → out.gif in the cwd (substitute your command after --)
$ termless record -- <your-command>

# Folder bundle — a trailing slash writes out.{ttyz,gif,cast,tape}
$ termless record -o demos/ -- <your-command>

# Named files — -o is repeatable; the extension picks the format
$ termless record -o demo.gif -o demo.cast -- <your-command>

# A single still PNG
$ termless record -o shot.png -- <your-command>

# Force the resvg renderer (the common case never touches --renderer)
$ termless record --renderer resvg -o demo.gif -- <your-command>

# Native raster resolution; default is crisp 2x
$ termless record --scale 1 -o demo.gif -- <your-command>

# Compat capture: record in a real desktop terminal app (macOS)
$ termless record --compat -o c.png -- <your-command>
```

### Options

| Option                   | Description                                                                         | Default                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `-o, --output <path...>` | Output path — extension picks the format, trailing `/` a folder bundle (repeatable) | `out.gif`                                                                  |
| `--renderer <kind>`      | Raster renderer: `resvg`, `swash`, `canvas`, `browser`, or `auto`                   | `auto`                                                                     |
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
| `--chrome <style>`       | Window chrome on rendered output: `none`, `macos`, `windows`                        | `none`                                                                     |
| `--live-chrome <style>`  | Window chrome on the live recorder preview: `none`, `macos`, `windows`              | `macos` (bare); follows `--chrome`                                         |
| `--title <text>`         | Title text in the window chrome bar                                                 | the command                                                                |
| `--compat`               | Compat capture — record in a real desktop terminal app                              | off                                                                        |
| `--terminal <name>`      | Compat terminal app: `ghostty`, `kitty`, `iterm`, `terminal`                        | auto-detect                                                                |
| `--cwd <path>`           | Working directory for the recorded command (with `--compat`)                        | --                                                                         |

A live recording always uses `ghostty` (install `@termless/ghostty` alongside `@termless/cli`); a scripted recording (`-t`/`--tape`, `--keys`) defaults to `vterm` (included with `@termless/cli`), or whatever `-b` names. Other defaults are tuned for a README-droppable artifact: `80×30` (GitHub renders README images at ~880px content width), ~12 fps, and a ~300-frame cap so a long session never produces a 50 MB GIF. Power users override every default.

`--scale` controls raster resolution for `.gif`, `.apng`, and `.png` output.
The default `2` writes retina-size artifacts that downscale cleanly in GitHub
READMEs. Use `--scale 1` for native resolution and smaller files.

### Window chrome {#chrome}

`--chrome` wraps the rendered output in a window frame — the finishing touch
for a README or blog image. It composites uniformly across PNG, SVG, and GIF
output (the frame is baked into every captured frame).

| Style     | Look                                                                              |
| --------- | --------------------------------------------------------------------------------- |
| `none`    | No chrome — the bare terminal grid (default; byte-identical to omitting the flag) |
| `macos`   | Rounded top corners, three traffic-light dots, a soft drop shadow, a small margin |
| `windows` | A flat title bar with minimize / maximize / close glyphs                          |

The bar background is derived from the terminal theme (a touch lighter on dark
themes, darker on light ones). `--title` sets the bar's title text; it defaults
to the recorded command. The macOS preset centers the title, the Windows preset
left-aligns it.

```bash
# A framed GIF, ready to drop into a README
$ termless record --chrome macos -o demo.gif -- <your-command>

# A Windows-style framed still, with a custom title
$ termless record --chrome windows --title "My App" \
    --keys "j,j,Enter" -o shot.png -- <your-command>
```

### Compat capture (macOS) {#compat}

`termless record --compat` records against the **peekaboo** backend — it spawns
the user's real desktop terminal app (Ghostty / kitty / iTerm / Terminal.app),
runs the command after `--`, screenshots the window, and cleans up. Pixel-perfect
for that terminal plus the user's font and theme.

```bash
$ termless record --compat -- <your-command>
$ termless record --compat --terminal ghostty --cols 140 --rows 40 -o c.png -- <your-command>
```

The program gets its words as you typed them. To run a shell line, name the shell:
`-- bash -c 'cd app && npm start'`.

Compat capture is macOS-only and needs a GUI session plus Screen Recording
permission. For routine visual iteration use plain `record` (`auto` renderer:
`swash` with `resvg` fallback) — the compat path is slow and pops a real window.

See [Recording Sessions](../guide/recording-sessions) for detailed usage.

## `termless view` {#view}

Present a recording — a sealed `.ttyz` archive or a `.tty` bundle directory. By
default `view` writes a self-contained, scrubbable `viewer.html` alongside the
recording; with `--format gif` it animates the recording's frames into a GIF.

```bash
# Scrub a recording in the browser (writes viewer.html next to it)
$ termless view ./mysession.ttyz

# Animate a recording to a GIF
$ termless view ./trace --format gif -o demo.gif
```

### Options

| Option                | Description                            | Default |
| --------------------- | -------------------------------------- | ------- |
| `-o, --output <path>` | Output file for `--format`             | --      |
| `--format <type>`     | Animate the recording to a file: `gif` | scrub   |

Writing a GIF is not a separate "export" command — it is `view` with an
animation format and a file sink. See
[Tracing Visual Bugs](../guide/tracing-visual-bugs) for the scrubbable viewer.

## `termless play` {#play}

Re-execute a recording into a terminal. Accepts `.cast`, `.tty`/`.ttyz`, `.tape`,
and `-` (stdin). Produce terminal text, screenshots, or animated output.

```bash
# Play a recording (prints terminal text)
$ termless play demo.tape
$ termless play demo.cast
$ termless play demo.ttyz
$ termless play --source=io demo.tty

# Generate an animated GIF
$ termless play demo.tape -o demo.gif

# Generate an animated SVG (static for 1 frame, animated for >1 frame)
$ termless play demo.tape -o demo.svg
```

### Options

| Option                   | Description                                                                        | Default |
| ------------------------ | ---------------------------------------------------------------------------------- | ------- |
| `-o, --output <path...>` | Output file(s), format detected from extension (repeatable)                        | --      |
| `-b, --backend <name>`   | Backend(s), comma-separated; use `all` for every ready backend                     | `vterm` |
| `--compare <mode>`       | Comparison mode: `side-by-side`, `diff`, `separate`, `grid` (delegates to compare) | --      |
| `--cols <n>`             | Override terminal columns                                                          | --      |
| `--rows <n>`             | Override terminal rows                                                             | --      |
| `--show-keys`            | Overlay keystroke badges on frames                                                 | off     |
| `--theme <name>`         | Color theme for screenshots (e.g. `dracula`, `nord`, `monokai`)                    | --      |
| `--padding <n>`          | Padding between content and SVG edge in px                                         | --      |
| `--border-radius <n>`    | Border radius for the SVG in px                                                    | --      |
| `--window-bar <style>`   | Window bar style: `none`, `rings`, `colorful`                                      | --      |
| `--window-bar-size <n>`  | Window bar height in px                                                            | `40`    |
| `--margin <n>`           | Outer margin in px                                                                 | --      |
| `--margin-fill <color>`  | Outer margin fill color (e.g. `#1a1a2e`)                                           | --      |
| `--speed <n>`            | Playback speed multiplier (e.g. `2` for 2x)                                        | --      |
| `--source <track>`       | Native source: `auto`, `commands`, or `io`                                         | `auto`  |
| `--framerate <n>`        | Output framerate in FPS                                                            | --      |
| `--frame-replay`         | Replay the tape's recorded `.frames` sidecar without spawning a PTY                | off     |

For `.tty` and `.ttyz`, auto prefers non-empty commands. If none exist, play
prints `replaying from io (no commands present)` and replays the io track.
Forcing `commands` or `io` refuses when the requested track is absent or empty.
Other input formats reject `--source` instead of silently ignoring it.

A recording may type into the terminal and set its size, looks and speed. It may
not start a program (`Set Shell`) or choose where files go (`Set Frames`, a
`Screenshot` with a path): `play` refuses it. Use your own `.tape` for that, and
play only tapes you trust. Outside `.cast`, `.tty`, and `.ttyz`, `play` and
`compare` only parse `.tape` files or stdin (`-`) as tapes; files with an
unknown extension are refused.

## `termless compare` {#compare}

Play one recording across two or more backends and diff the results — "does my
TUI look the same in every terminal?" `compare` shares its execution core with
`play`; `play --compare <mode>` is a thin alias for it. `-b` is required with
at least two backends (or `-b all`); omitting `-b` or passing a single backend
exits with an error.

```bash
# Side-by-side comparison (default mode)
$ termless compare demo.tape -b vterm,ghostty -o comparison.png

# Compare every installed, ready backend (legacy SVG grid)
$ termless compare demo.tape -b all --mode grid -o all-backends.svg

# Diff mode — pixel-diff overlays against the baseline backend
$ termless compare demo.tape -b vterm,ghostty --mode diff -o diff.png
```

### Options

| Option                 | Description                                                                | Default        |
| ---------------------- | -------------------------------------------------------------------------- | -------------- |
| `-b, --backend <name>` | Backends, comma-separated (at least two; or `all` for every ready backend) | _(required)_   |
| `--mode <mode>`        | Comparison mode: `side-by-side`, `diff`, `separate`, `grid`                | `side-by-side` |
| `-o, --output <path>`  | Output file, format by extension (`.png` / `.gif` / `.svg`) or directory   | --             |
| `--cols <n>`           | Override terminal columns                                                  | --             |
| `--rows <n>`           | Override terminal rows                                                     | --             |

See [Recording Sessions](../guide/recording-sessions) for the comparison modes.

## Backend Management {#backends}

Manage backend installation with Playwright-inspired commands. Backend versions
are pinned in `backends.json` — upgrading termless upgrades all backends together.

### `termless backends`

List all available backends with their type, install status, and version.
`termless backends list` is the same command.

```bash
$ termless backends
$ termless backends list
```

### `termless backends install`

Install backends. With no arguments, installs the default set (xtermjs, ghostty,
vt100).

```bash
$ termless backends install
$ termless backends install ghostty
$ termless backends install ghostty alacritty
```

### `termless backends update`

Check upstream registries (npm, crates.io, GitHub) for newer backend versions,
compared against the versions pinned in `backends.json`.

```bash
$ termless backends update           # dry run
$ termless backends update --apply   # apply to backends.json
```

## `termless doctor` {#doctor}

Check installation health: verify installed backends load correctly, detect
version mismatches, and report missing dependencies.

```bash
$ termless doctor
```

## `termless themes` {#themes}

List the color themes available for recording screenshots and animations.

```bash
$ termless themes
```

Use a theme with `termless play demo.tape --theme dracula`, or `Set Theme "dracula"`
inside a `.tape` file.

## `termless mcp` {#mcp}

Start a stdio MCP server for AI agents (Claude Code, etc.).

```bash
$ termless mcp
```

The full tool list and Claude Code integration are documented in the
[MCP Reference](./mcp).

## Session Manager (Programmatic)

The session manager is also available as a library:

```typescript
import { createSessionManager } from "@termless/cli"

const manager = createSessionManager()

const { id, terminal } = await manager.createSession({
  command: ["my-app"],
  cols: 120,
  rows: 40,
  waitFor: "ready>",
  timeout: 5000,
})

terminal.press("ArrowDown")
await terminal.waitForStable()
console.log(terminal.getText())

await manager.stopSession(id)
// or: await manager.stopAll()
```

### `createSession(options?)`

| Option    | Type                              | Default     | Description                  |
| --------- | --------------------------------- | ----------- | ---------------------------- |
| `command` | `string[]`                        | --          | Command to spawn             |
| `env`     | `Record<string, string>`          | --          | Additional env vars          |
| `cwd`     | `string`                          | --          | Working directory            |
| `cols`    | `number`                          | `120`       | Terminal columns             |
| `rows`    | `number`                          | `40`        | Terminal rows                |
| `waitFor` | `string \| "content" \| "stable"` | `"content"` | What to wait for after spawn |
| `timeout` | `number`                          | `5000`      | Wait timeout in ms           |

### `getSession(id)`

Get a Terminal instance by session ID. Throws if not found.

### `listSessions()`

Returns an array of `{ id, command, cols, rows, alive }` for all sessions.

### `stopSession(id)` / `stopAll()`

Close the terminal and kill the process for one or all sessions.

## Key Names

Keys use the same format as `terminal.press()`:

- Single characters: `a`, `1`, `/`
- Named keys: `Enter`, `Tab`, `Backspace`, `Delete`, `Escape`, `Space`
- Arrow keys: `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`
- Navigation: `Home`, `End`, `PageUp`, `PageDown`
- Function keys: `F1` through `F12`
- With modifiers: `Ctrl+c`, `Shift+Tab`, `Alt+x`
