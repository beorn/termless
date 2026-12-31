---
title: MCP Reference
description: The Termless MCP server — terminal-session tools for AI agents, mapped to the record / view recording-domain verbs.
---

# MCP Reference

`termless mcp` starts a stdio MCP server that lets an AI agent (Claude Code,
etc.) drive terminal sessions. The tools map onto the same
[recording-domain verbs](../concepts/overview#the-four-verbs) the CLI uses — an
agent **records** a session, then **views** it.

Under Node.js, `start` spawns a PTY and requires `node-pty` alongside `@termless/cli` (`npm install -D @termless/cli node-pty`). Bun has built-in PTY support and does not need `node-pty`.

::: code-group

```bash [npm]
npm install -D @termless/cli node-pty
npx termless mcp
```

```bash [bun]
bunx --package @termless/cli termless mcp
# or after `bun add -d @termless/cli`:
bunx termless mcp
```

:::

## Claude Code integration

Add to your Claude Code MCP configuration (the server registers itself as
`"termless"`, so Claude Code exposes tools as `mcp__termless__<tool>`):

::: code-group

```json [npm (local install with node-pty)]
{
  "mcpServers": {
    "termless": {
      "command": "npx",
      "args": ["termless", "mcp"]
    }
  }
}
```

```json [bun (bunx)]
{
  "mcpServers": {
    "termless": {
      "command": "bunx",
      "args": ["--package", "@termless/cli", "termless", "mcp"]
    }
  }
}
```

:::

## Session tools

A session is a live [Terminal](../concepts/terminal) — a backend plus a PTY. The
agent opens one with `start` (which returns `{ sessionId, cols, rows, alive, text, trace }`),
drives it using that `sessionId`, and closes it with `stop`.

| Tool    | Maps to | Parameters                                                                              | Does                                                         |
| ------- | ------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `start` | record  | `{ command: string[], env?, cols?, rows?, waitFor?, timeout?, cwd?, backend?, trace? }` | Open a live terminal session; optionally record it (`trace`) |
| `stop`  | record  | `{ sessionId: string }`                                                                 | Close a session; finalize the recording if one was started   |
| `list`  | —       | `{}`                                                                                    | List active sessions (`{ sessions }`)                        |
| `press` | —       | `{ sessionId: string, key: string }`                                                    | Press a keyboard key (Playwright key format)                 |
| `type`  | —       | `{ sessionId: string, text: string }`                                                   | Type text into the terminal                                  |
| `text`  | —       | `{ sessionId: string }`                                                                 | Read the terminal's current text                             |
| `wait`  | —       | `{ sessionId: string, for?: string, stable?: number, timeout?: number }`                | Wait for a text pattern or for the terminal to settle        |

### `start`

Opens a live terminal session — a [Terminal](../concepts/terminal) backed by a
PTY and a [Backend](../concepts/backend). The default backend is `vterm` — the
production engine, and the more faithful of the two on cursor shape, cursor
visibility and narrowing reflow (see [Emulator
Differences](../emulator-differences#vterm-vs-xterm-js)). Pass
`backend: "ghostty"` for visual-faithful screenshots, or `backend: "xtermjs"`
to compare against the reference emulator.

Returns `{ sessionId, cols, rows, alive, text, trace }`. Pass `sessionId` to
subsequent tool calls (`press`, `type`, `text`, `wait`, `screenshot`, `trace`,
`stop`).

Pass a `trace` object (`{ dir, debounceMs?, maxFrames?, dedupe?, fontPath? }`)
to also **record** the session into a [Recording](../concepts/recording): every
buffer mutation is captured as a debounced PNG plus a JSONL frame in the
recording's [frames projection](../concepts/recording#the-three-tracks). Read
the captured frames with the `trace` tool; finalize the recording with `stop`.

```ts
const { sessionId } = await mcp__termless__start({
  command: ["<your-command>"],
  cols: 140,
  rows: 40,
  trace: { dir: "/tmp/trace-demo/", debounceMs: 16 },
})
```

### `stop`

Closes a session (`{ sessionId }`) and kills its process. If the session was
being recorded, the recording is finalized first and its summary is returned in
`{ stopped, trace }`.

## View tools

| Tool                | Maps to | Parameters                                                                                                                    | Does                                                                |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `screenshot`        | view    | `{ sessionId, outputPath?, format?, fontPath?, fontSize?, fontFamily?, cols?, rows?, dpr?, cellWidth?, cellHeight?, theme? }` | View the live terminal as a single-frame image (PNG / SVG)          |
| `trace`             | view    | `{ sessionId, since?, sinceTs?, includePngBytes? }`                                                                           | View the frames recorded for a session                              |
| `compat-screenshot` | view    | `{ cmd, terminal?, outputPath?, cols?, rows?, cwd?, waitFor?, waitTimeoutMs?, keep? }`                                        | Capture a one-frame PNG in a real desktop terminal app (macOS only) |

### `screenshot`

Renders the session's current buffer to a high-fidelity image — a single-frame
**view** of the live terminal. PNG by default via the auto-picker (backend-native
renderer → `@termless/ghostty` native canvas → resvg fallback); a `.svg` output
path or `format: "svg"` produces vector output. When `outputPath` is omitted,
PNG bytes are returned inline as base64 image content. No Chromium dependency
(unlike the CLI's opt-in `--renderer browser`).

For terminal-specific compat checks ("does it look right in Ghostty with my
theme?"), use `compat-screenshot` (or open a session with
`start({ backend: "peekaboo" })`) — the peekaboo backend screenshots the user's
real desktop terminal app. The headless canvas renderer (the default) is faster
and cross-platform for routine iteration.

### `trace`

Views the [frames](../concepts/recording#the-three-tracks) recorded for a
session — returns `{ frames, count }` captured since a given sequence number
from the in-memory ring buffer. The cursor does not auto-advance; the caller
passes the `seq` of the last frame it saw (or `sinceTs` for a ms timestamp).
Requires the session to have been opened as a recording via
`start({ trace: { ... } })`.

```ts
await mcp__termless__trace({ sessionId, since: 0 }) // poll live frames
await mcp__termless__stop({ sessionId })
```

### `compat-screenshot`

macOS-only one-shot capture via `@termless/peekaboo`. Spawns a real desktop
terminal app (`ghostty`, `kitty`, `iterm`, or `terminal` — auto-detected if
omitted), runs `cmd`, waits for `waitFor` (default: first non-empty text, up to
`waitTimeoutMs` = `10000`), saves a PNG (to `outputPath` or a temp file), and
closes the window unless `keep: true`. Requires a macOS GUI session and Screen
Recording permission.

## See Also

- [CLI Reference](./cli) -- the `termless` command-line surface.
- [Tracing Visual Bugs](../guide/tracing-visual-bugs) -- the frames projection workflow.
- [Concepts Overview](../concepts/overview) -- the verbs the tools map to.
