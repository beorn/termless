---
layout: home
title: Termless -- Headless Terminal Testing
description: Like Playwright, but for terminal apps. Test TUIs with in-process emulators -- assert on cells, colors, cursor, scrollback, and modes. 12 backends, 21+ matchers.

hero:
  name: "Termless"
  text: "Headless terminal testing"
  tagline: "Terminal apps are hard to test — no DOM to inspect, just invisible escape sequences. Termless gives you a real terminal emulator in-process with full access to cells, colors, cursor, and modes. Like Playwright, but for terminals."
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: View on GitHub
      link: https://github.com/beorn/termless

features:
  - title: Terminal Internals
    details: "Access scrollback, cursor state, cell colors, terminal modes, alt screen, resize behavior — everything that's invisible to string matching."
  - title: Cross-Terminal Conformance
    details: "Run the same tests against 12 backends. Find where xterm.js and Ghostty disagree on emoji width, color palettes, key encoding, and scroll behavior."
  - title: Record, View, Play, Compare
    details: "Capture a terminal session as a Recording. Play it back, animate it as GIF / SVG / APNG, scrub it frame-by-frame, or compare it across backends — one command each, headless and multi-backend."
  - title: Composable Selectors
    details: "screen, scrollback, buffer, viewport, row, cell, range. Separate WHERE to look from WHAT to assert. 21+ matchers for text, style, cursor, modes."
  - title: SVG & PNG Screenshots
    details: "Generate terminal screenshots as SVG or PNG. Default PNG uses optional @resvg/resvg-js; browser-shaped PNGs can use optional Playwright/Chromium."
  - title: Fast & Headless
    details: "Pure in-process terminal emulation. Unit-style feed/assert tests typically run under 1ms; PTY, browser, and OS-level tests trade speed for realism. No Chromium by default, no ffmpeg."
---

## Quick Start

::: code-group

```bash [npm]
npm install -D vitest @termless/test
```

```bash [bun]
bun add -d vitest @termless/test
```

```bash [pnpm]
pnpm add -D vitest @termless/test
```

```bash [yarn]
yarn add -D vitest @termless/test
```

:::

```typescript
import { test, expect } from "vitest"
import { createTestTerminal } from "@termless/test"

// ANSI helpers — real apps use @silvery/ag-term or @silvery/ansi, these are just for test data
const BOLD = (s: string) => `\x1b[1m${s}\x1b[0m`
const GREEN = (s: string) => `\x1b[38;2;0;255;0m${s}\x1b[0m`

test("inspect what string matching can't see", () => {
  // Creates an xterm.js terminal by default. Ghostty, Alacritty, WezTerm, vt100,
  // and Peekaboo backends are also available — see Multi-Backend Testing below.
  const term = createTestTerminal({ cols: 40, rows: 3 })

  // Simulate a build pipeline — 4 lines overflow a 3-row terminal
  term.feed("Step 1: install\r\n")
  term.feed(`Step 2: ${GREEN("build ok")}\r\n`)
  term.feed(`Step 3: ${BOLD("test")}\r\n`)
  term.feed("Step 4: deploy")

  // Region selectors — screen, scrollback, buffer
  expect(term.scrollback).toContainText("install") // scrolled off, still in history
  expect(term.screen).toContainText("deploy") // visible area
  expect(term.buffer).toContainText("install") // everything (scrollback + screen)
  expect(term.row(0)).toHaveText("Step 2: build ok") // specific row

  // Cell styles — colors that getText() can't see
  expect(term.cell(0, 8)).toHaveFg("#00ff00") // "build ok" is green
  expect(term.cell(1, 8)).toBeBold() // "test" is bold

  // Scroll up, then assert on viewport
  term.backend.scrollViewport(1)
  expect(term.viewport).toContainText("install")

  // Resize — verify content survives
  term.resize(20, 3)
  expect(term.screen).toContainText("deploy")

  // Terminal state — window title, cursor, modes
  term.feed("\x1b]2;Build Pipeline\x07") // OSC 2 — set window title
  expect(term).toHaveTitle("Build Pipeline")
  expect(term).toHaveCursorAt(14, 2) // after "Step 4: deploy"
  expect(term).toBeInMode("autoWrap") // default mode
  expect(term).not.toBeInMode("altScreen") // not in alternate screen
})
```

## Recording Sessions

Capture a terminal session as a Recording, then play it back as animated output -- no ffmpeg, no Chromium by default (under Node, `npm install -D @termless/cli node-pty` and run `npx termless`; on Bun, `bun add -d @termless/cli` and `bunx termless`, or one-shot `bunx --package @termless/cli termless …` without `node-pty`):

```bash
# Record a command to a recording
$ npx termless record -o demo.tape -- ls -la

# Play it back as an animated GIF
$ npx termless play demo.tape -o demo.gif

# Compare across backends — same recording, different emulators
$ npx termless compare demo.tape -b vterm,ghostty --mode side-by-side
```

Output formats: GIF, animated SVG, APNG, PNG -- all rendered with pure JS encoders. See [Recording Sessions](/guide/recording-sessions) for full details.

## Why Not Just Assert on Strings?

String assertions on terminal output break constantly:

- **ANSI codes** make string matching fragile (`\x1b[1m` litters your test)
- **Trailing whitespace** differs between terminals and runs
- **Wide characters** (emoji, CJK) occupy 2 columns but 1 string position
- **Colors** are invisible in `getText()` — a red error looks the same as a green success

Termless gives you **structured access** to the terminal buffer. Assert on what matters:

```typescript
// Instead of fragile string matching...
expect(output).toContain("\x1b[1;31mError\x1b[0m")

// ...assert on terminal state
expect(term.screen).toContainText("Error")
expect(term.cell(0, 0)).toBeBold()
expect(term.cell(0, 0)).toHaveFg("#ff0000")
expect(term).toBeInMode("altScreen")
expect(term).toHaveTitle("my-app")
```

## Which Package Do I Need?

| You want to...                                   | Install                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Test a terminal UI in Vitest                     | `@termless/test` (bundles the default xterm.js fixture)                                          |
| Use the core Terminal API without test matchers  | `@termless/core` + a backend (`@termless/xtermjs`, etc.)                                         |
| Test against Ghostty's VT parser                 | `@termless/ghostty`                                                                              |
| Test with a zero-dependency emulator             | `@termless/vt100`                                                                                |
| Take SVG/PNG screenshots                         | Built into `@termless/core` (PNG needs `@resvg/resvg-js`; browser-shaped PNG needs `playwright`) |
| Spawn and test real processes via PTY            | Built into `@termless/core` (used via any backend)                                               |
| Automate a real terminal app (OS-level)          | `@termless/peekaboo`                                                                             |
| Embed `.cast` / `.tape` playback in browser docs | `@termless/web-player`                                                                           |
| Use the CLI or MCP server                        | `@termless/cli`                                                                                  |

Most test suites start with `@termless/test`. Add backend packages for [multi-backend testing](/guide/multi-backend), `@termless/peekaboo` for real terminal automation, or `@termless/web-player` when publishing recordings in browser docs.

## Start Here

| If you need...                   | Read                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| First install and first test     | [Getting Started](/guide/getting-started)                                                                                           |
| Locator-style terminal regions   | [Writing Tests](/guide/writing-tests#locators-region-selectors) and [Terminal API](/api/terminal)                                   |
| Assertions and matchers          | [Writing Tests](/guide/writing-tests#assertions-matchers-reference), [Matchers](/api/matchers), and [Matcher Reference](/matchers/) |
| Screenshots and visual snapshots | [Screenshots](/guide/screenshots)                                                                                                   |
| Real process / PTY tests         | [Getting Started: Spawning Real Processes](/guide/getting-started#spawning-real-processes)                                          |
| Cross-backend coverage           | [Multi-Backend Testing](/guide/multi-backend) and [Backend Capabilities](/guide/backends)                                           |
| Less flaky terminal tests        | [Best Practices](/guide/best-practices)                                                                                             |
| Full API surface                 | [Terminal](/api/terminal), [Backend](/api/backend), [Cell & Types](/api/cell)                                                       |

### Backend Management CLI

::: code-group

```bash [npm]
npm install -D @termless/cli
npx termless backends                       # List all backends and install status
npx termless backends install               # Install default backends
npx termless backends install ghostty       # Install a specific backend
npx termless doctor                         # Health check installed backends
```

```bash [bun]
bun add -d @termless/cli
bunx termless backends                      # List all backends and install status
bunx termless backends install              # Install default backends
bunx termless backends install ghostty      # Install a specific backend
bunx termless doctor                        # Health check installed backends
# One-shot without installing locally: bunx --package @termless/cli termless backends
```

:::

### Two Ways to Choose a Backend

```typescript
// 1. Factory function (explicit, sync)
import { createXtermBackend } from "@termless/xtermjs"
const term = createTerminal({ backend: createXtermBackend() })
```

```typescript
// 2. String name via registry (async — handles WASM/native init)
import { backend } from "@termless/core"
const b = await backend("ghostty")
const term = createTerminal({ backend: b })
```

## Backends

Every backend wraps a real terminal emulator and implements the same interface — write once, test everywhere:

| Backend            | Engine                                     | Highlights                                                                                    | Type   |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------- | ------ |
| **xtermjs**        | @xterm/headless 6.0                        | VS Code's terminal emulator, zero native deps.                                                | JS     |
| **ghostty**        | ghostty-web 0.4                            | Ghostty's VT parser via WASM. Kitty keyboard protocol.                                        | WASM   |
| **vt100**          | vt100.js (built-in)                        | Pure TypeScript, zero dependencies. Small footprint for CI.                                   | JS     |
| **vt220**          | vt220.js                                   | Pure TypeScript VT220 emulator library.                                                       | JS     |
| **vterm**          | vterm.js                                   | Pure TypeScript terminal emulator (`vterm.js`).                                               | JS     |
| **alacritty**      | alacritty_terminal 0.26                    | Rust parser via napi-rs (prebuilt on Linux x64; elsewhere needs Rust).                        | Native |
| **wezterm**        | tattoy-wezterm-term (fork of wezterm-term) | WezTerm's parser: sixel, semantic prompts, Kitty keyboard (prebuilt on Linux x64; else Rust). | Native |
| **peekaboo**       | (OS automation)                            | Tests against a real terminal app via OS accessibility APIs. macOS only.                      | OS     |
| **vt100-rust**     | vt100 0.18.1 (Rust)                        | Reference Rust implementation (prebuilt on Linux x64; elsewhere needs Rust).                  | Native |
| **libvterm**       | libvterm (neovim)                          | Neovim's C VT parser via prebuilt WASM (nothing to build).                                    | WASM   |
| **ghostty-native** | ghostty-vt Zig 1.3.1                       | Native Ghostty via napigen N-API (prebuilt on Linux x64; elsewhere needs Zig).                | Native |
| **kitty**          | kitty (C, GPL source)                      | Kitty's parser via installed Kitty. Only backend that decodes Kitty graphics pixels.          | Native |

See [Backend Capabilities](/guide/backends) for the full feature matrix, per-backend details, and usage examples (factory function + string name).

## Packages

| Package                    | Description                                                               |
| -------------------------- | ------------------------------------------------------------------------- |
| `@termless/core`           | Core: Terminal API, PTY, SVG/PNG screenshots, key mapping, region views   |
| `@termless/test`           | Vitest integration: 21+ matchers, fixtures, snapshot serializer           |
| `@termless/xtermjs`        | xterm.js backend via `@xterm/headless`                                    |
| `@termless/ghostty`        | Ghostty backend via `ghostty-web` WASM                                    |
| `@termless/vt100`          | Pure TypeScript VT100 emulator, zero native deps                          |
| `@termless/vt220`          | Pure TypeScript VT220 emulator, zero native deps                          |
| `@termless/vterm`          | Pure TypeScript terminal emulator (`vterm.js`)                            |
| `@termless/alacritty`      | Alacritty backend via `alacritty_terminal` (napi-rs)                      |
| `@termless/wezterm`        | WezTerm backend via `tattoy-wezterm-term` (fork of `wezterm-term`)        |
| `@termless/peekaboo`       | OS-level terminal automation (xterm.js + real app)                        |
| `@termless/web-player`     | Browser xterm.js player for `.cast` / `.tape` playback                    |
| `@termless/vt100-rust`     | Rust vt100 crate via napi-rs (reference implementation)                   |
| `@termless/libvterm`       | neovim's libvterm via Emscripten WASM                                     |
| `@termless/ghostty-native` | Native Ghostty backend via napigen N-API bindings (ghostty-vt Zig module) |
| `@termless/kitty`          | Kitty VT parser built from GPL source (not distributed)                   |
| `@termless/cli`            | CLI tools + MCP server for AI agents                                      |

## How It Compares

| Feature               | Termless                                    | Manual string testing | Playwright     |
| --------------------- | ------------------------------------------- | --------------------- | -------------- |
| Speed                 | &lt;1ms/unit-style test (in-memory, no PTY) | &lt;1ms/test          | ~100ms+/test   |
| Terminal internals    | Scrollback, cursor, modes, cell attrs       | None                  | N/A            |
| ANSI awareness        | Full (colors, bold, cursor)                 | None                  | N/A            |
| Multi-backend         | 12 terminal emulators                       | N/A                   | 3 browsers     |
| Protocol capabilities | Kitty, sixel, OSC 8, reflow                 | None                  | N/A            |
| Wide char support     | Cell-level width tracking                   | Broken                | N/A            |
| Screenshots           | SVG + PNG; optional browser PNG             | None                  | PNG (Chromium) |
| PTY support           | Spawn real processes                        | Manual                | N/A            |

## See Also

Termless is part of the terminal tools ecosystem:

- **[vterm.js](https://github.com/beorn/vterm)** — pure TypeScript terminal emulator ([terminfo.dev results](https://terminfo.dev/terminals/vterm-js)), included as `@termless/vterm`
- **[vt100.js](https://github.com/beorn/vterm/tree/main/packages/vt100)** — VT220-era baseline emulator, included as `@termless/vt100`
- **[terminfo.dev](https://terminfo.dev)** — terminal feature compatibility database, powered by Termless
- **[Silvery](https://silvery.dev)** — React framework for terminal UIs (30+ components, incremental rendering)
- **[Flexily](https://beorn.codes/flexily)** — pure JS flexbox layout engine (Yoga-compatible, zero WASM)
- **[Loggily](https://loggily.dev)** — debug + structured logging + tracing in one library

<style>
:root {
  --vp-home-hero-name-color: transparent;
  --vp-home-hero-name-background: -webkit-linear-gradient(120deg, #41d1ff 30%, #bd34fe 100%);
}
</style>
