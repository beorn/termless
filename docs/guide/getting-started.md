---
title: Getting Started
description: Install Termless and write your first headless terminal test in under 5 minutes with Vitest.
---

# Getting Started

## Installation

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

- **@termless/test** -- Vitest integration (21+ matchers, fixtures, snapshot serializer; peer dependency: `vitest`). Bundles the default xterm.js-backed fixture for fast in-memory terminal tests.

### Which Package Do I Need?

| You want to...                                   | Install                                                   |
| ------------------------------------------------ | --------------------------------------------------------- |
| Test a terminal UI in Vitest                     | `@termless/test` (bundles the default xterm.js fixture)   |
| Use the core Terminal API without test matchers  | `@termless/core` + a backend (`@termless/xtermjs`, etc.)  |
| Test against Ghostty's VT parser                 | `@termless/ghostty`                                       |
| Test with a zero-dependency emulator             | `@termless/vt100`                                         |
| Take SVG/PNG screenshots                         | Built into `@termless/core` (PNG needs `@resvg/resvg-js`) |
| Spawn and test real processes via PTY            | Built into `@termless/core` (used via any backend)        |
| Automate a real terminal app (OS-level)          | `@termless/peekaboo`                                      |
| Embed `.cast` / `.tape` playback in browser docs | `@termless/web-player`                                    |
| Use the CLI or MCP server                        | `@termless/cli`                                           |

Most test suites start with `@termless/test`. To manage extra backends, record sessions, or run the MCP server via the CLI, install `@termless/cli` (add `node-pty` under Node for `record`, `play`, and `mcp`; Bun doesn't need `node-pty`):

::: code-group

```bash [npm]
npm install -D @termless/cli node-pty

# See all available backends
npx termless backends

# Install additional backends (e.g., Ghostty)
npx termless backends install ghostty
```

```bash [bun]
bun add -d @termless/cli

# See all available backends
bunx termless backends

# Install additional backends (e.g., Ghostty)
bunx termless backends install ghostty
```

:::

Without installing locally, run one-shot with `npx -y --package @termless/cli termless …` (npm) or `bunx --package @termless/cli termless …` (Bun).

See [Backend Capabilities](/guide/backends) for a full comparison of all backends.

## Start Here

| If you need...                   | Read                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| First install and first test     | This page                                                                                                                           |
| Locator-style terminal regions   | [Writing Tests](/guide/writing-tests#locators-region-selectors) and [Terminal API](/api/terminal)                                   |
| Assertions and matchers          | [Writing Tests](/guide/writing-tests#assertions-matchers-reference), [Matchers](/api/matchers), and [Matcher Reference](/matchers/) |
| Screenshots and visual snapshots | [Screenshots](/guide/screenshots)                                                                                                   |
| Real process / PTY tests         | [Spawning Real Processes](#spawning-real-processes)                                                                                 |
| Cross-backend coverage           | [Multi-Backend Testing](/guide/multi-backend) and [Backend Capabilities](/guide/backends)                                           |
| Less flaky terminal tests        | [Best Practices](/guide/best-practices)                                                                                             |
| Full API surface                 | [Terminal](/api/terminal), [Backend](/api/backend), [Cell & Types](/api/cell)                                                       |

## First Test

Create a test file:

```typescript
// tests/terminal.test.ts
import { describe, test, expect } from "vitest"
import { createTestTerminal } from "@termless/test"

// ANSI helpers — real apps use @silvery/ag-term or @silvery/ansi, these are just for test data
const BOLD = (s: string) => `\x1b[1m${s}\x1b[0m`
const RED = (s: string) => `\x1b[38;2;255;0;0m${s}\x1b[0m`

describe("my TUI app", () => {
  test("displays welcome message", () => {
    const term = createTestTerminal({ cols: 80, rows: 24 })

    term.feed(`Welcome to ${BOLD("MyApp")} v1.0`)

    expect(term.screen).toContainText("Welcome to MyApp v1.0")
    expect(term.cell(0, 11)).toBeBold() // "M" in "MyApp" is bold
    expect(term.cell(0, 0)).not.toBeBold() // "W" in "Welcome" is not
  })

  test("renders colored status", () => {
    const term = createTestTerminal({ cols: 40, rows: 10 })

    term.feed(`${RED("ERROR")}: something went wrong`)

    expect(term.screen).toContainText("ERROR: something went wrong")
    expect(term.cell(0, 0)).toHaveFg("#ff0000")
  })
})
```

## Run It

::: code-group

```bash [npm]
npx vitest run tests/terminal.test.ts
```

```bash [bun]
bun vitest run tests/terminal.test.ts
```

:::

## Spawning Real Processes

To test a real TUI application with a PTY:

::: info Node.js PTY dependency
On Node.js, `term.spawn()` requires the optional peer dependency `node-pty` (`npm install node-pty`). Bun has native PTY support built in and does not need `node-pty`.
:::

Without `{ timeout }`, matchers check synchronously once. When waiting for asynchronous PTY output, pass `{ timeout }` (in milliseconds) so the matcher polls until the condition holds:

```typescript
import { test, expect } from "vitest"
import { createTestTerminal } from "@termless/test"

test("ls output contains files", async () => {
  const term = createTestTerminal({
    cols: 80,
    rows: 24,
  })

  await term.spawn(["ls", "-la"])

  // Pass { timeout } to poll until PTY output arrives
  await expect(term.screen).toContainText("total", { timeout: 5000 })
})

test("interactive app responds to keypresses", async () => {
  const term = createTestTerminal({
    cols: 120,
    rows: 40,
  })

  await term.spawn(["my-tui-app"])
  await expect(term.screen).toContainText("ready>", { timeout: 5000 })

  term.press("ArrowDown")
  term.press("Enter")

  // All text and terminal matchers accept { timeout } for slow operations
  await expect(term.screen).toContainText("Selected: item 2", { timeout: 10000 })
})

test("mouse interaction", async () => {
  const term = createTestTerminal({
    cols: 120,
    rows: 40,
  })

  await term.spawn(["my-tui-app"])
  await expect(term.screen).toContainText("ready>", { timeout: 5000 })

  term.click(10, 5) // Click at column 10, row 5
  await expect(term.screen).toContainText("clicked", { timeout: 5000 })

  await term.dblclick(10, 5) // Double-click (async)
  await expect(term.screen).toContainText("selected", { timeout: 5000 })
})
```

## Using `using` for Cleanup

Terminal implements `Symbol.asyncDispose`, so you can use `using` instead of fixtures:

```typescript
import { createTerminal } from "@termless/core"
import { createXtermBackend } from "@termless/xtermjs"

test("with explicit cleanup", async () => {
  await using term = createTerminal({
    backend: createXtermBackend(),
    cols: 80,
    rows: 24,
  })

  term.feed("Hello")
  expect(term.screen.getText()).toContain("Hello")
  // term.close() called automatically at end of scope
})
```

(`term.screen.getText()` reads the visible screen; `term.getText()` is also available when you want scrollback plus screen together.)

## Next Steps

- [Concepts Overview](/concepts/overview) -- the three objects and four verbs
- [Writing Tests](/guide/writing-tests) -- all matchers and assertion patterns
- [Screenshots](/guide/screenshots) -- SVG & PNG screenshot capture
- [Recording Sessions](/guide/recording-sessions) -- record, play, view, and compare
- [Best Practices](/guide/best-practices) -- avoiding flaky tests, PTY timing, selector tips
- [Multi-Backend Testing](/guide/multi-backend) -- test against multiple backends
- [Backend Capabilities](/guide/backends) -- which backends support which features
- [Terminal API](/api/terminal) -- complete Terminal method reference
