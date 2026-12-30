/**
 * `termless record` — tape recorder for terminal sessions.
 *
 * `record` captures a terminal session and writes it to one or more output
 * files. The **only** output flag is `-o`; the *shape* of each value picks the
 * mode:
 *
 * @example
 * ```bash
 * # Bare record — shows a help gate, then records a live $SHELL on Enter.
 * termless record
 *
 * # Record a command. No -o → out.gif in the cwd.
 * termless record -- bun km view ~/Vault
 *
 * # Folder bundle — a trailing slash writes out.{rec,gif,cast,tape}.
 * termless record -o demos/ -- bun km view ~/Vault
 *
 * # Named files — -o is repeatable; the extension picks the format.
 * termless record -o demo.gif -o demo.cast -- bun km view ~/Vault
 *
 * # A single still PNG.
 * termless record -o shot.png -- bun km view ~/Vault
 *
 * # Compat capture — record in a real desktop terminal app (macOS).
 * termless record --compat -o c.png -- bun km view ~/Vault
 * ```
 *
 * README-fit defaults: backend `ghostty`, 80×30, ~12 fps, a ~300-frame cap.
 */

import type { Command } from "@silvery/commander"
import { createLogger } from "loggily"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { parseTape } from "../../../src/recording/tape/parser.ts"
import { executeTape } from "@termless/core"
import { overlayKeystroke } from "../../../src/recording/tape/overlay.ts"
import { dropLink } from "../../../src/recording/native/inside.ts"
import { resolveOutputTargets } from "./output-targets.ts"
import { writeOutputs, type CapturedSession } from "./rec-writer.ts"
import { createFrameGate } from "./frame-gate.ts"
import { complain } from "./say.ts"
import { shellLine } from "./shell-line.ts"
import { snapshotTerminal, snapshotReadable } from "../../../src/terminal/snapshot.ts"
import { CHROME_STYLES, isChromeStyle, chromeOptions, type ChromeStyle } from "../../../src/render/chrome.ts"
import { createOsc8PassthroughGate } from "../../../src/terminal/escape-scans.ts"
import type { SvgScreenshotOptions } from "../../../src/terminal/types.ts"

const parseNum = (v: string) => parseInt(v, 10)
export const collectOutputPath = (value: string, previous: string[] = []): string[] => [...previous, value]

export const SAVE_TITLE_SEQUENCE = "\x1b[22;0t"
export const RESTORE_TITLE_SEQUENCE = "\x1b[23;0t"

// ── README-fit defaults ──────────────────────────────────────────────────────
//
// `record`'s defaults yield an artifact you can drop straight into a GitHub
// README or blog post. GitHub renders README images at ~880px content width —
// 80 columns keeps text readable; 30 rows fits real apps without dominating
// the page. ~12 fps reads smoothly and keeps file size down; the frame cap
// stops a long session producing a 50 MB GIF.
/** Default terminal columns — README content fits ~80. */
/**
 * Env vars merged into every spawned child under `termless rec`. The
 * one entry — `TERMLESS_REC=1` — is the generic "you are running under
 * termless recording" signal. Probe-driven TUIs should bail to a
 * degrade-branch when this is set: the headless backend feeding the
 * rec frame doesn't reply to probes, so unconsumed probe bytes leak
 * into the cell grid; recordings need a deterministic host-agnostic
 * look anyway. See `@km/termless/15589-rec-compositing-bleed-wrap/15621-rec-probe-ansi-leak`.
 */
export const REC_CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
  TERMLESS_REC: "1",
})

export function recordingChildDebugLogPath(now = Date.now(), pid = process.pid): string {
  return `${tmpdir()}/termless-rec-child-${pid}-${now}.log`
}

export function recordingChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const debug = baseEnv.DEBUG
    ? baseEnv.DEBUG.includes("-silvery:guard")
      ? baseEnv.DEBUG
      : `${baseEnv.DEBUG},-silvery:guard`
    : undefined

  return {
    ...REC_CHILD_ENV,
    ...(baseEnv.DEBUG_LOG ? { DEBUG_LOG: baseEnv.DEBUG_LOG } : { DEBUG_LOG: recordingChildDebugLogPath() }),
    ...(baseEnv.LOG_LEVEL ? { LOG_LEVEL: baseEnv.LOG_LEVEL } : { LOG_LEVEL: "warn" }),
    ...(debug ? { DEBUG: debug } : {}),
  }
}

export const DEFAULT_COLS = 80
/** Default terminal rows — room for real apps without dominating the page. */
export const DEFAULT_ROWS = 30
/** Default capture frame rate, in frames per second (~12 fps). */
export const DEFAULT_FPS = 12
/** Hard cap on frames captured — a long session must not produce a 50 MB GIF. */
export const FRAME_CAP = 300
/**
 * Default raster resolution multiplier. `2` doubles the native cell metrics
 * so README-width downscaling stays crisp; `1` writes smaller native-size
 * artifacts.
 */
export const DEFAULT_SCALE = 2
/** Frame-capture interval in ms, derived from {@link DEFAULT_FPS}. */
const FRAME_INTERVAL_MS = Math.round(1000 / DEFAULT_FPS)

const BANNER_WIDTH = 60
const BANNER_LINE = "─".repeat(BANNER_WIDTH)

export interface RecordingStartOptions {
  cmdLabel: string
  cols: number
  rows: number
  outputPaths: string[]
  wantImages: boolean
}

export interface RecordingSavedOutput {
  path: string
  bytes: number
}

export interface RecordingSummaryOptions {
  durationMs: number
  inputEventCount: number
  outputEventCount: number
  frameCount?: number
  savedOutputs?: RecordingSavedOutput[]
}

function faint(text: string): string {
  return `\x1b[2m${text}\x1b[22m`
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function previewCommandFor(outputs: RecordingSavedOutput[]): string | undefined {
  const preview = outputs.find((output) => /\.(gif|svg|png|apng|html)$/i.test(output.path))
  return preview ? `open ${preview.path}` : undefined
}

export function formatRecordingStart(opts: RecordingStartOptions): string {
  const outputLabel = opts.outputPaths.length > 0 ? opts.outputPaths.join(", ") : "stdout (.tape)"
  const details = [`${opts.cols}x${opts.rows}`, outputLabel]
  if (opts.wantImages) details.push("frames")

  return (
    [
      faint(BANNER_LINE),
      `\x1b[31m●\x1b[0m Recording: ${opts.cmdLabel}`,
      faint(`  ${details.join(" · ")}`),
      faint("  Ctrl+D or exit app to stop"),
      faint(BANNER_LINE),
    ].join("\n") + "\n"
  )
}

export function formatRecordingSummary(opts: RecordingSummaryOptions): string {
  const parts = [
    plural(opts.inputEventCount, "keystroke"),
    plural(opts.outputEventCount, "output event"),
    formatDuration(opts.durationMs),
  ]
  if (opts.frameCount && opts.frameCount > 0) {
    parts.push(plural(opts.frameCount, "frame"))
  }

  const lines = [faint(BANNER_LINE), `\x1b[32m✓\x1b[0m Done (${parts.join(", ")})`]
  for (const output of opts.savedOutputs ?? []) {
    lines.push(`\x1b[32m✓\x1b[0m ${output.path} (${formatBytes(output.bytes)})`)
  }
  const preview = previewCommandFor(opts.savedOutputs ?? [])
  if (preview) lines.push(`Preview: ${preview}`)
  lines.push(faint(BANNER_LINE))

  return lines.join("\n") + "\n"
}

export function recordingTitle(cmdLabel: string, elapsedMs?: number): string {
  if (elapsedMs == null) return `● REC — ${cmdLabel}`

  const elapsed = Math.floor(elapsedMs / 1000)
  const m = Math.floor(elapsed / 60)
  const s = elapsed % 60
  return `● REC ${m}:${String(s).padStart(2, "0")} — ${cmdLabel}`
}

export function setTitleSequence(title: string): string {
  return `\x1b]0;${title.replace(/[\x00-\x1f\x7f]/g, " ")}\x07`
}

export type RecorderInputAction = "forward" | "stop"

export function classifyRecorderInput(bytes: Uint8Array): RecorderInputAction {
  return bytes.length === 1 && bytes[0] === 0x04 ? "stop" : "forward"
}

export function shouldUpdateHostWindowTitle(liveChrome: ChromeStyle): boolean {
  return liveChrome === "none"
}

export function normalizeRecordingScale(scale: number | undefined): number {
  if (scale === undefined) return DEFAULT_SCALE
  return Number.isFinite(scale) && scale >= 1 ? scale : DEFAULT_SCALE
}

// =============================================================================
// Font detection
// =============================================================================

/** Try to detect the terminal's font from config files */
function detectTerminalFont(): string | undefined {
  // Ghostty
  const ghosttyConfig = `${process.env.HOME}/.config/ghostty/config`
  if (existsSync(ghosttyConfig)) {
    const content = readFileSync(ghosttyConfig, "utf-8")
    const match = content.match(/^font-family\s*=\s*(.+)$/m)
    if (match) return match[1]!.trim()
  }
  // TODO: add iTerm2, Alacritty, WezTerm, Kitty detection
  return undefined
}

/**
 * Compose a CSS font-family chain for recorded artifacts.
 *
 * The bundled fixed-pitch face must stay first so command output columns stay
 * on the terminal cell grid even when a detected host font is unavailable to
 * the SVG rasterizer or resolves to a proportional fallback. The detected host
 * face remains in the chain after Termless's bundled coverage as a last-mile
 * glyph fallback only.
 *
 * Exported for tests.
 */
export function composeFontFamily(primary: string): string {
  return `'TermlessMono', 'TermlessSymbols', 'TermlessNerd', 'TermlessEmoji', '${primary}', 'Menlo', 'Monaco', monospace`
}

// =============================================================================
// Key-to-tape mapping
// =============================================================================

/** Sentinel value indicating a terminal protocol response that should be filtered. */
export const SKIP = "__SKIP__"

/**
 * Check if bytes are a terminal protocol response that should be stripped.
 *
 * These are terminal → app responses that get captured during interactive
 * recording but shouldn't appear in .tape files:
 * - Kitty keyboard protocol: \x1b[?Nu, \x1b[N;...u
 * - OSC 4 palette queries: \x1b]4;N;rgb:...
 * - Focus events: \x1b[I, \x1b[O
 * - Device attribute responses: \x1b[?...c, \x1b[>...c
 * - Mouse report sequences: \x1b[<...M, \x1b[<...m
 * - DSR (Device Status Report) responses: \x1b[N;NR
 * - Mode report responses: \x1b[?...;...$y
 */
export function isTerminalResponse(bytes: Uint8Array, str: string): boolean {
  // Must start with ESC
  if (bytes.length < 2 || bytes[0] !== 0x1b) return false

  // Kitty keyboard protocol: \x1b[?Nu or \x1b[N;...u (ends with 'u')
  if (str.startsWith("\x1b[") && str.endsWith("u")) return true

  // Focus events: \x1b[I (focus in) and \x1b[O (focus out)
  if (str === "\x1b[I" || str === "\x1b[O") return true

  // Device attribute responses: \x1b[?...c (DA1) and \x1b[>...c (DA2)
  if (str.startsWith("\x1b[?") && str.endsWith("c")) return true
  if (str.startsWith("\x1b[>") && str.endsWith("c")) return true

  // Mouse report sequences: \x1b[<...M or \x1b[<...m (SGR mouse)
  if (str.startsWith("\x1b[<") && (str.endsWith("M") || str.endsWith("m"))) return true

  // OSC responses: \x1b]... terminated by BEL (\x07) or ST (\x1b\\)
  if (str.startsWith("\x1b]")) return true

  // DSR responses: \x1b[N;NR (cursor position report)
  if (/^\x1b\[\d+;\d+R$/.test(str)) return true

  // Mode report: \x1b[?...;...$y (DECRPM)
  if (str.startsWith("\x1b[?") && str.endsWith("$y")) return true

  return false
}

/** Map raw bytes to .tape commands. Returns null if unmappable (raw data), SKIP for terminal responses. */
export function bytesToTapeCommand(bytes: Uint8Array, raw = false): string | typeof SKIP | null {
  const str = new TextDecoder().decode(bytes)

  // Filter terminal protocol responses unless --raw mode
  if (!raw && isTerminalResponse(bytes, str)) {
    return SKIP
  }

  // Single printable character — accumulate for Type command
  if (bytes.length === 1) {
    const b = bytes[0]!
    if (b === 0x0d) return "Enter"
    if (b === 0x09) return "Tab"
    if (b === 0x1b) return "Escape"
    if (b === 0x7f) return "Backspace"
    if (b === 0x20) return "Space"
    if (b >= 1 && b <= 26) return `Ctrl+${String.fromCharCode(b + 0x60)}`
    if (b >= 0x20 && b < 0x7f) return null // printable — handled by Type accumulation
  }

  // Arrow keys and common escape sequences
  if (str === "\x1b[A") return "Up"
  if (str === "\x1b[B") return "Down"
  if (str === "\x1b[C") return "Right"
  if (str === "\x1b[D") return "Left"
  if (str === "\x1b[H") return "Home"
  if (str === "\x1b[F") return "End"
  if (str === "\x1b[3~") return "Delete"
  if (str === "\x1b[5~") return "PageUp"
  if (str === "\x1b[6~") return "PageDown"

  // Alt+key
  if (bytes.length === 2 && bytes[0] === 0x1b && bytes[1]! >= 0x20 && bytes[1]! < 0x7f) {
    return `Alt+${String.fromCharCode(bytes[1]!)}`
  }

  return null // unknown — skip in .tape output
}

export interface TapeHeaderOptions {
  framesDir?: string
  frameDebounceMs?: number
}

/** Convert recorded events to .tape format string */
export function eventsToTape(
  events: Array<{ time: number; bytes: Uint8Array }>,
  shell: string,
  raw = false,
  tape?: TapeHeaderOptions,
): string {
  const lines: string[] = []
  lines.push(`Set Shell "${shell}"`)
  if (tape?.framesDir) lines.push(`Set Frames "${tape.framesDir}"`)
  if (tape?.frameDebounceMs !== undefined) lines.push(`Set FrameDebounceMs ${tape.frameDebounceMs}`)
  lines.push("")

  let pendingType = ""
  let lastTime = 0

  function flushType() {
    if (pendingType) {
      // Escape quotes in the accumulated text
      const escaped = pendingType.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
      lines.push(`Type "${escaped}"`)
      pendingType = ""
    }
  }

  for (const event of events) {
    // Add Sleep if >200ms gap
    const gap = event.time - lastTime
    if (gap > 200) {
      flushType()
      if (gap >= 1000) {
        lines.push(`Sleep ${(gap / 1000).toFixed(1)}s`)
      } else {
        lines.push(`Sleep ${Math.round(gap)}ms`)
      }
    }
    lastTime = event.time

    const cmd = bytesToTapeCommand(event.bytes, raw)
    if (cmd === SKIP) {
      // TestTerminal protocol response — skip entirely
      continue
    } else if (cmd === null) {
      // Printable character — accumulate into Type
      const ch = new TextDecoder().decode(event.bytes)
      pendingType += ch
    } else {
      flushType()
      lines.push(cmd)
    }
  }

  flushType()
  lines.push("")
  return lines.join("\n")
}

// =============================================================================
// Interactive recording
// =============================================================================

/**
 * Interactive recording — spawn a command (or a bare `$SHELL`) under a real
 * PTY, capture input + output + SVG frames, then project the capture into
 * every requested {@link "./output-targets.ts".OutputTarget}.
 *
 * When `command` is `undefined` (bare `record`), a help gate runs first: it
 * explains what is about to be recorded and waits for Enter. The help is
 * pre-flight UI on the real terminal — never part of the recording.
 */
async function interactiveRecord(
  command: string[] | undefined,
  opts: {
    output?: string[]
    cols: number
    rows: number
    raw?: boolean
    showKeys?: boolean
    renderer?: string
    frames?: boolean
    framesDir?: string
    chrome?: ChromeStyle
    title?: string
    liveChrome?: ChromeStyle
    scale: number
    timeout?: number
    waitFor?: string
  },
): Promise<void> {
  const shell = process.env.SHELL ?? "bash"
  const cmd = command ?? [shell]
  const raw = opts.raw ?? false
  const showKeys = opts.showKeys ?? false
  const renderer = (opts.renderer as "canvas" | "resvg" | "swash" | "browser" | "auto" | undefined) ?? "auto"
  // Defensive default `"macos"` — by the time this function runs, the caller
  // (recordAction) has ALREADY resolved liveChrome to the Phase-3 default
  // when --live-chrome wasn't explicit, so a defined value should always be
  // passed. The fallback keeps future callers on the by-construction-safe
  // centered live overlay unless they explicitly choose `none`.
  //
  // History: 2026-05-22 (`7425ba5`) flipped the default macos→none after 6
  // rounds of compositing-leak bugs (15551/15575/15586/15589.A/B/C/D +
  // round-6 OSC-probe + keystroke-echo + Ctrl-D-dead). 2026-05-26 fixed the
  // user-reported "explicit --chrome macos still shows raw-stdout" regression
  // by making --live-chrome inherit from concrete --chrome values. Phase 3
  // moved the overlay to `<Island guest={xtermGuest}>`, so bare `rec` can
  // safely show centered macOS live chrome again.
  const liveChrome: ChromeStyle = opts.liveChrome ?? "macos"
  const targets = resolveOutputTargets(opts.output ?? [])
  const outputPaths = targets.map((t) => t.path)
  const timeoutMs = opts.waitFor !== undefined ? (opts.timeout ?? 5000) : opts.timeout
  const termFont = detectTerminalFont()

  const cmdLabel = cmd.join(" ")

  // Window chrome — composited into every captured frame's SVG. The chrome is
  // baked at screenshot time, so it applies uniformly to PNG, SVG, and GIF
  // output (each frame carries it). `--title` defaults to the recorded command.
  const chromeStyle: ChromeStyle = opts.chrome ?? "none"
  const chrome = chromeStyle === "none" ? {} : chromeOptions(chromeStyle, opts.title ?? cmdLabel)
  // When the host terminal's font is detected (e.g. `FiraMono Nerd Font Mono`
  // from `~/.config/ghostty/config`), keep it at the head of the family chain
  // but append termless's bundled-font fallbacks. The rasterizer (resvg /
  // @napi-rs/canvas) only has the bundled families registered — a bare
  // `'FiraMono Nerd Font Mono', monospace` chain skips straight to system
  // `monospace`, which has no Nerd Font glyphs, so private-use codepoints
  // (folder, file, hamburger, …) render as tofu in the captured GIF/PNG.
  const svgOpts: SvgScreenshotOptions | undefined =
    termFont || chromeStyle !== "none"
      ? { ...(termFont ? { fontFamily: composeFontFamily(termFont) } : {}), ...chrome }
      : undefined

  // No pre-recording gate, no banner. The live overlay's status line above
  // the chrome (`● REC m:ss · Ctrl+D to stop`) is the entire inline help;
  // anything else printed before recording starts is noise the user has
  // already scrolled past by the time the recording ends. The post-exit
  // summary below is the one user-facing surface for cmd + duration +
  // file sizes.

  const { spawnPty } = await import("../../../src/terminal/pty.ts")

  const inputEvents: Array<{ time: number; bytes: Uint8Array }> = []
  const outputEvents: Array<{ time: number; data: string }> = []
  let waitForMatched = false
  const startTime = Date.now()
  // The progress timer can tick while asynchronous backend setup is pending.
  let liveView: import("./rec-live-overlay.tsx").RecLiveOverlayHandle | null = null

  // Window title with live timer (invisible in recording — only on real terminal).
  //
  // The silvery live overlay owns process output while it is mounted. Writing
  // OSC title bytes to stderr during that window is captured by silvery's
  // output guard and replayed as visible escape garbage on exit. Keep title
  // updates only for the raw-stdout live path; the overlay has its own visible
  // REC clock.
  const updateHostWindowTitle = shouldUpdateHostWindowTitle(liveChrome)
  if (updateHostWindowTitle) process.stderr.write(SAVE_TITLE_SEQUENCE)
  let titleRestored = !updateHostWindowTitle
  const restoreTitle = () => {
    if (titleRestored) return
    process.stderr.write(RESTORE_TITLE_SEQUENCE)
    titleRestored = true
  }
  const setTitle = (title: string) => process.stderr.write(setTitleSequence(title))
  if (updateHostWindowTitle) setTitle(recordingTitle(cmdLabel))
  // Per-second cadence: drive the overlay's elapsed clock + toggle the
  // window-bar dot (●  vs   ) so the host title appears to blink alongside
  // the on-screen ● REC indicator. The live overlay's own 30 fps paint
  // timer takes care of the in-frame blink + clock refresh.
  let titleTick = 0
  const titleTimer = setInterval(() => {
    const elapsed = Date.now() - startTime
    titleTick++
    const blinkOn = titleTick % 2 === 0
    const titleLabel = blinkOn
      ? recordingTitle(cmdLabel, elapsed)
      : recordingTitle(cmdLabel, elapsed).replace("● ", "  ")
    if (updateHostWindowTitle) setTitle(titleLabel)
    if (liveView) liveView.setElapsedMs(elapsed)
  }, 1000)

  // ── Recorded-grid size — the viewport-fit contract ─────────────────────────
  //
  // When the live overlay is mounted, the recorded child PTY, the headless
  // terminal mirroring it, and silvery's `<TestTerminal>` grid MUST all be the
  // SAME size, and that size MUST fit inside the host viewport minus the
  // overlay's chrome. Sizing the recorded child to a host-independent default
  // (`--cols/--rows`, README-fit 80×30) is the root cause of
  // `@km/termless/15589`: a grid wider than `host − chrome` makes the chrome
  // box overflow the host → silvery centres it off-surface → margin cells
  // never get painted → host scrollback bleeds through, and the recorded
  // app's rows wrap. `clampGridToHost` returns `min(DEFAULT_GRID, host − chromeOverhead(style))`
  // (clamp-down only — never grows past the 80×30 default; letterboxed at wider hosts).
  // Per 15614 (user-decided, supersedes the size-fit rule from the 2026-05-22 arch-decision doc).
  //
  // `--live-chrome none` (raw-stdout passthrough) and the artifact-only paths
  // keep the historical `--cols/--rows` sizing — there is no overlay viewport
  // to fit. See `.claude/arch-decisions/2026-05-22-termless-rec-viewport-fit.md`.
  const { clampGridToHost, resolveLiveChrome } = await import("./rec-live-overlay.tsx")
  const hostCols = () => process.stdout.columns ?? opts.cols
  const hostRows = () => process.stdout.rows ?? opts.rows
  // `--live-chrome none` means no overlay at all (raw-stdout passthrough).
  // Otherwise the overlay mounts — but the chrome STYLE is auto-downgraded
  // when the host is too small to fit a bordered box around the min grid,
  // so a narrow terminal records borderless rather than crashing/bleeding.
  const useOverlay = liveChrome !== "none"
  const effectiveChrome: ChromeStyle = useOverlay ? resolveLiveChrome(hostCols(), hostRows(), liveChrome) : "none"
  const fitted = useOverlay
    ? clampGridToHost(hostCols(), hostRows(), effectiveChrome)
    : { cols: opts.cols, rows: opts.rows }
  let gridCols = fitted.cols
  let gridRows = fitted.rows

  // Headless terminal that mirrors PTY output — the source for frame capture.
  const { createTerminal } = await import("../../../src/terminal/terminal.ts")
  const { backend } = await import("@termless/core")
  const b = await backend("ghostty")
  const headlessTerminal = createTerminal({ backend: b, cols: gridCols, rows: gridRows })

  // Live overlay — direct-ANSI painter that mirrors the headless terminal's
  // grid into a centred chrome window on the host. Does NOT touch stdin — the
  // host's stdin → PTY pipe stays intact, so Ctrl-D / Ctrl-C / typing all
  // reach the recorded child. `--live-chrome none` skips the overlay and
  // falls back to today's raw-stdout-pipe (byte-identical to pre-overlay).
  // The process crash record for the overlay's lifetime, bound to this function so it outlives the block below.
  using _crash = useOverlay ? await (await import("./record-crash-record.ts")).installRecordCrashRecord() : undefined
  if (useOverlay) {
    const { startRecLiveOverlay } = await import("./rec-live-overlay.tsx")
    liveView = startRecLiveOverlay({
      // `effectiveChrome`, not the raw `liveChrome` request — the overlay
      // and the grid-size derivation must agree on the SAME chrome style,
      // or the size contract breaks. `resolveLiveChrome` may have
      // downgraded a `macos`/`windows` request to `none` for a small host.
      chromeStyle: effectiveChrome,
      title: cmdLabel,
      // Post-Islands: the overlay creates its own xtermGuest internally
      // (replaces the pre-B2 <SilveryTerminal terminal={headlessTerminal}/>
      // pattern). The guest is sized to the recorded grid — record-cmd's
      // headlessTerminal still exists for the asciicast/screenshot pipeline
      // but is no longer the live overlay's render source.
      cols: gridCols,
      rows: gridRows,
    })
  }

  const animationFrames: import("../../../src/view/animation-types.ts").AnimationFrame[] = []
  let frameTimer: ReturnType<typeof setInterval> | null = null
  let lastFrameText = ""
  let frameCapped = false

  // Spawn with real PTY — capture output AND forward to terminal
  // ONE streaming decoder for the whole PTY byte stream. A fresh
  // new-TextDecoder per chunk corrupts any multi-byte UTF-8 sequence
  // (box-drawing, arrows, emoji) that straddles a chunk boundary - each half
  // decodes to U+FFFD, surfacing as stray '?'-like marks on card borders. A
  // persistent decoder with { stream: true } buffers the partial sequence
  // until the next chunk completes it.
  const ptyDecoder = new TextDecoder()
  const routePtyOutput = (data: Uint8Array): void => {
    const text = ptyDecoder.decode(data, { stream: true })
    // Record output event for asciicast
    outputEvents.push({ time: Date.now() - startTime, data: text })
    // Feed into headless terminal for image capture
    headlessTerminal.feed(text)
    if (opts.waitFor !== undefined && headlessTerminal.getText().includes(opts.waitFor)) {
      waitForMatched = true
    }
    // Mouse-mode mirroring: snoop PTY output for `\x1b[?1000h/?1002h/
    // ?1003h/?1006h/?1015h` (and their `l` disable variants). The
    // recorded program enables mouse mode when it expects mouse events;
    // we mirror exactly those enables/disables to the HOST terminal so
    // the host emits mouse bytes only when the recorded program wants
    // them. Without this, the host either: (a) never sees mouse events
    // (no enable) or (b) always emits them, turning trackpad motion
    // into raw text that flows into non-mouse-aware shells.
    if (liveView) {
      const mouseSeqs = text.match(/\x1b\[\?(?:1000|1002|1003|1005|1006|1015)[hl]/g)
      if (mouseSeqs) process.stdout.write(mouseSeqs.join(""))
    }
    // Live preview routing: when the chrome overlay is mounted, feed the
    // PTY bytes into the overlay's xtermGuest (silvery's <Island>
    // renders them inside the chrome). The headlessTerminal also still
    // receives the bytes above (for the asciicast/screenshot capture
    // pipeline — orthogonal consumer). `--live-chrome none` keeps the
    // historical raw-stdout-pipe behavior after the OSC 8 envelope gate.
    if (liveView) {
      liveView.feed(text)
    } else {
      process.stdout.write(data)
    }
  }
  const osc8Log = useOverlay ? null : createLogger("termless:record:osc8")
  const rawOsc8Gate = useOverlay
    ? null
    : createOsc8PassthroughGate({
        onData: routePtyOutput,
        onDrop(reason) {
          osc8Log?.debug?.("dropped malformed OSC 8 from raw passthrough", { reason })
        },
      })
  const pty = spawnPty({
    command: cmd,
    cols: gridCols,
    rows: gridRows,
    // `recordingChildEnv()` — generic recording-mode env signal (see export
    // above) plus DEBUG_LOG hygiene. Honoring CLIs bail probe-driven theme
    // detection when `TERMLESS_REC=1` is set. If the user did not already
    // provide DEBUG_LOG, give the child a temp log sink so its own
    // alt-screen output guard does not replay diagnostic chatter into the
    // recorded PTY on exit.
    env: recordingChildEnv(),
    onData: (data: Uint8Array) => {
      if (rawOsc8Gate) rawOsc8Gate.push(data)
      else routePtyOutput(data)
    },
  })
  const recordingStartTime = Date.now()
  let ending: import("../../../src/recording/native/tty-format.ts").RecordingEnding = { reason: "child-exit" }
  let closePromise: Promise<void> | null = null
  const closePty = (): Promise<void> => (closePromise ??= pty.close())
  let signalExitCode: number | undefined
  const onSigint = () => {
    ending = { reason: "signal" }
    signalExitCode = 130
    void closePty()
  }
  const onSigterm = () => {
    ending = { reason: "signal" }
    signalExitCode = 143
    void closePty()
  }
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)

  // Track the latest keystroke label for overlay
  let currentKeystrokeLabel = ""
  let stdinHandler: ((chunk: Buffer) => void) | null = null

  // ── Resize-on-host-resize — keep the viewport-fit contract holding ─────────
  //
  // The recorded grid was sized to `host − chrome` at spawn. When the user
  // resizes the host terminal, that derivation must be re-run and propagated
  // to all three surfaces (child PTY, headless terminal, silvery overlay) or
  // the grid stops fitting and `@km/termless/15589` reappears. Silvery's own
  // Size owner reflows the overlay tree on the same `resize` event; we drive
  // the child PTY + headless terminal here. The chrome STYLE stays fixed at
  // its mount-time `effectiveChrome` — re-resolving it would mean remounting
  // the overlay mid-recording; only the grid size re-fits.
  let hostResizeHandler: (() => void) | null = null
  if (useOverlay) {
    hostResizeHandler = () => {
      const next = clampGridToHost(hostCols(), hostRows(), effectiveChrome)
      if (next.cols === gridCols && next.rows === gridRows) return
      gridCols = next.cols
      gridRows = next.rows
      try {
        pty.resize(gridCols, gridRows)
      } catch {
        // PTY may have closed.
      }
      try {
        headlessTerminal.resize(gridCols, gridRows)
      } catch {
        // Headless backend may not be resizable mid-stream — best-effort.
      }
      liveView?.repaint()
    }
    process.stdout.on("resize", hostResizeHandler)
  }

  try {
    // Frame capture timer — ~12 fps, capped at FRAME_CAP frames. A first-paint
    // gate (see ./frame-gate.ts) drops pre-UI lead-in noise so frame 0 is the
    // first real painted frame, not a shell echo or a blank buffer.
    let lastCaptureTime = Date.now()
    const frameGate = createFrameGate()
    frameTimer = setInterval(() => {
      if (animationFrames.length >= FRAME_CAP) {
        frameCapped = true
        return
      }
      const altScreen = headlessTerminal.getMode("altScreen")
      // A TUI that has left the alt screen has exited — anything it paints now
      // is the restored shell, not a recording frame. Stop capturing.
      if (frameGate.enteredAltScreen() && altScreen === false) return
      const currentText = headlessTerminal.getText()
      const { capture, resetPrior } = frameGate.observe(currentText, altScreen === true)
      if (resetPrior) {
        // The command just entered the alt screen — everything captured so far
        // was pre-UI noise. Discard it; this paint becomes frame 0.
        animationFrames.length = 0
        lastFrameText = ""
        lastCaptureTime = Date.now()
      }
      if (!capture) return
      if (currentText !== lastFrameText) {
        let svg = headlessTerminal.screenshotSvg(svgOpts)
        if (showKeys && currentKeystrokeLabel) {
          svg = overlayKeystroke(svg, currentKeystrokeLabel)
        }
        const now = Date.now()
        if (animationFrames.length > 0) {
          animationFrames[animationFrames.length - 1]!.duration = now - lastCaptureTime
        }
        animationFrames.push({
          svg,
          snapshot: snapshotReadable(snapshotTerminal(headlessTerminal)),
          duration: FRAME_INTERVAL_MS,
        })
        lastFrameText = currentText
        lastCaptureTime = now
      }
    }, FRAME_INTERVAL_MS)

    // Intercept stdin in raw mode, forward to PTY, record keystrokes
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
    }
    process.stdin.resume()

    stdinHandler = (chunk: Buffer | string) => {
      // Defensive: silvery (or any other transient stdin reader earlier in
      // this process's lifetime) may have called `stdin.setEncoding("utf8")`,
      // in which case Node delivers strings here instead of Buffers. We
      // forward bytes verbatim to the recorded PTY, so re-encode strings to
      // UTF-8 bytes before measuring length / writing. The host owns stdin
      // for the lifetime of the recording (silvery is mounted with
      // `input: false`), but the belt-and-suspenders matters: a silently
      // empty-bytes path would silently drop every keystroke and Ctrl-C
      // alike. See `@km/termless/15541-rec-recording-mode-ux`.
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)

      if (classifyRecorderInput(bytes) === "stop") {
        ending = { reason: "user-stop" }
        void closePty()
        return
      }

      inputEvents.push({ time: Date.now() - startTime, bytes: new Uint8Array(bytes) })

      // Update keystroke label for overlay
      if (showKeys) {
        const tapeCmdStr = bytesToTapeCommand(bytes, raw)
        if (tapeCmdStr !== null && tapeCmdStr !== SKIP) {
          currentKeystrokeLabel = tapeCmdStr
        } else if (tapeCmdStr === null && bytes.length === 1 && bytes[0]! >= 0x20 && bytes[0]! < 0x7f) {
          currentKeystrokeLabel = new TextDecoder().decode(bytes)
        }
      }

      try {
        pty.write(new TextDecoder().decode(bytes))
      } catch {
        // PTY may have closed
      }
    }
    process.stdin.on("data", stdinHandler)

    // A requested timeout is a capture duration. With --wait-for, it bounds
    // the wait for visible terminal text. A plain interactive recording has
    // no deadline and still runs until the user or child ends it.
    await new Promise<void>((resolve, reject) => {
      const check = setInterval(() => {
        const finish = (close: Promise<void> | null) => {
          clearInterval(check)
          if (close) void close.then(resolve, reject)
          else resolve()
        }
        if (ending.reason === "signal" || ending.reason === "user-stop") {
          finish(closePromise)
        } else if (opts.waitFor !== undefined && waitForMatched) {
          ending = { reason: "wait-for", timeoutMs }
          finish(pty.alive ? closePty() : closePromise)
        } else if (!pty.alive) {
          if (opts.waitFor !== undefined) ending = { reason: "wait-for-exit", timeoutMs }
          finish(closePty())
        } else if (timeoutMs !== undefined && Date.now() - recordingStartTime >= timeoutMs) {
          ending = { reason: opts.waitFor !== undefined ? "wait-for-timeout" : "timeout", timeoutMs }
          finish(closePty())
        }
      }, 25)
    })
    rawOsc8Gate?.end()

    // Capture final frame if the headless terminal changed since the last
    // tick — but skip the post-exit screen: a TUI that exits restores the
    // shell, and that restored primary screen is not a real recording frame.
    const finalText = headlessTerminal.getText()
    const tuiExited = frameGate.enteredAltScreen() && headlessTerminal.getMode("altScreen") === false
    if (
      finalText.trim().length > 0 &&
      !tuiExited &&
      finalText !== lastFrameText &&
      animationFrames.length < FRAME_CAP
    ) {
      const svg = headlessTerminal.screenshotSvg(svgOpts)
      animationFrames.push({
        svg,
        snapshot: snapshotReadable(snapshotTerminal(headlessTerminal)),
        duration: FRAME_INTERVAL_MS,
      })
    }

    const durationMs = Date.now() - startTime

    // ── Tear down the recording UI BEFORE writing artifacts ────────────────
    //
    // The recording session is over the moment the PTY exits. Output
    // rendering (GIF encoding, PNG rasterization) can take several seconds
    // on a 300-frame capture — long enough that an idle, frozen-looking
    // overlay reads as "hung" and trips users into Ctrl-C. Restore the host
    // terminal to its normal state NOW and let the writes happen visibly on
    // the normal screen, with a per-file progress block.

    clearInterval(titleTimer)
    if (frameTimer) {
      clearInterval(frameTimer)
      frameTimer = null
    }
    if (stdinHandler) {
      process.stdin.removeListener("data", stdinHandler)
      stdinHandler = null
    }
    if (hostResizeHandler) {
      process.stdout.removeListener("resize", hostResizeHandler)
      hostResizeHandler = null
    }
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false)
      } catch {
        // Best-effort — non-TTY env.
      }
    }
    process.stdin.pause()
    restoreTitle()
    if (liveView) {
      try {
        liveView.stop()
      } catch {
        // Best-effort.
      }
      liveView = null
    }

    if (frameCapped) {
      process.stderr.write(faint(`  frame cap (${FRAME_CAP}) reached — recording truncated\n`))
    }

    // ── Post-exit summary — silvery inline render ──────────────────────────
    //
    // PTY is dead, overlay has been torn down, host is back on the normal
    // screen. Render the recording summary as a silvery component (Box +
    // Text + Spinner + theme tokens) inline at the cursor. The component
    // owns the per-file lifecycle: starts every row at `◌`, swaps to an
    // animated <Spinner> when phase=start, lands at `✓ size` on phase=done.
    // The artifact metadata reports the ACTUAL recorded grid size — which,
    // for the live-overlay path, is the host-fitted `gridCols × gridRows`,
    // not the `--cols/--rows` request. `--live-chrome none` keeps `opts`.
    const session: CapturedSession = {
      cols: gridCols,
      rows: gridRows,
      durationMs,
      ending,
      command: cmd,
      inputEvents,
      outputEvents,
      frames: animationFrames,
      renderer,
      scale: opts.scale,
    }

    const { runRecordSummary } = await import("./rec-summary.tsx")
    await runRecordSummary({
      cmdLabel,
      durationMs,
      cols: gridCols,
      rows: gridRows,
      keystrokeCount: inputEvents.length,
      frameCount: animationFrames.length,
      targets,
      session,
      frameTrace: { enabled: opts.frames !== false, dir: opts.framesDir },
      eventsToTape: (s, context) => eventsToTape(s.inputEvents, s.command.join(" "), raw, context?.tape),
    })
    if (ending.reason === "wait-for-timeout" || ending.reason === "wait-for-exit") {
      const why = ending.reason === "wait-for-timeout" ? `within ${timeoutMs}ms` : "before the child exited"
      process.stderr.write(
        `Error: --wait-for ${JSON.stringify(opts.waitFor)} was not visible ${why}; saved recording: ${outputPaths.join(", ")}\n`,
      )
      process.exitCode = 1
    } else {
      const elapsedCap = ending.reason === "timeout" ? ` after ${timeoutMs}ms` : ""
      process.stderr.write(`Recording ended: ${ending.reason}${elapsedCap}; saved: ${outputPaths.join(", ")}\n`)
      if (signalExitCode !== undefined) process.exitCode = signalExitCode
    }
  } finally {
    // Best-effort cleanup for the unhappy path (exception before teardown).
    clearInterval(titleTimer)
    if (frameTimer) clearInterval(frameTimer)
    if (stdinHandler) process.stdin.removeListener("data", stdinHandler)
    if (hostResizeHandler) process.stdout.removeListener("resize", hostResizeHandler)
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
    await closePty()
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false)
      } catch {
        // Best-effort.
      }
    }
    process.stdin.pause()
    restoreTitle()
    if (liveView) {
      try {
        liveView.stop()
      } catch {
        // Best-effort.
      }
    }
    headlessTerminal.close()
  }
}

// =============================================================================
// Compat recording — record against the peekaboo backend (a real desktop
// terminal app). Folds in the old `compat-screenshot` command: it was never a
// distinct verb, just `record` against the peekaboo backend.
// =============================================================================

/** Valid terminal-app names for `record --compat`. */
export const COMPAT_TERMINALS = ["ghostty", "kitty", "iterm", "terminal"] as const

/**
 * Compat recording — `record` against the peekaboo backend (a real desktop
 * terminal app). Folds in the old `compat-screenshot` command. Exported for
 * unit testing of the input-validation guards.
 */
export async function compatRecord(
  command: string[],
  opts: { terminal?: string; output?: string[]; cols: number; rows: number; cwd?: string; waitFor?: string },
): Promise<void> {
  if (command.length === 0) {
    console.error("Error: --compat needs a command. Pass the TUI command after `--`.")
    console.error("  termless record --compat -- bun km view ~/Vault")
    process.exitCode = 1
    return
  }

  if (opts.terminal && !(COMPAT_TERMINALS as readonly string[]).includes(opts.terminal)) {
    console.error(`Error: unknown --terminal "${opts.terminal}". Valid: ${COMPAT_TERMINALS.join(", ")}.`)
    process.exitCode = 1
    return
  }

  const { compatScreenshot } = await import("@termless/peekaboo")

  try {
    const result = await compatScreenshot({
      cmd: shellLine(command),
      terminal: opts.terminal as (typeof COMPAT_TERMINALS)[number] | undefined,
      outputPath: opts.output?.[0],
      cols: opts.cols,
      rows: opts.rows,
      cwd: opts.cwd,
      waitFor: opts.waitFor,
    })

    console.log(`Saved: ${result.path}`)
    console.log("Captured terminal:")
    console.log(`  app:     ${result.terminal.name}`)
    console.log(`  version: ${result.terminal.version ?? "(unknown)"}`)
    console.log(`  font:    ${result.terminal.font ?? "(unknown)"}`)
    console.log(`  theme:   ${result.terminal.theme ?? "(unknown)"}`)
    console.log(`  resized: ${result.terminal.resized ? "yes" : "no (used app default size)"}`)
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

// =============================================================================
// Action
// =============================================================================

async function recordAction(
  command: string[],
  opts: {
    output?: string[]
    tape?: string
    backend?: string
    cols: number
    rows: number
    timeout?: number
    text?: boolean
    keys?: string
    waitFor?: string
    raw?: boolean
    showKeys?: boolean
    theme?: string
    renderer?: string
    compat?: boolean
    terminal?: string
    cwd?: string
    chrome?: string
    title?: string
    liveChrome?: string
    frames?: boolean
    framesDir?: string
    scale?: number
  },
): Promise<void> {
  const scale = normalizeRecordingScale(opts.scale)
  // Validate --chrome up front so a typo fails fast with the valid set.
  if (opts.chrome != null && !isChromeStyle(opts.chrome)) {
    console.error(`Error: unknown --chrome "${opts.chrome}". Valid: ${CHROME_STYLES.join(", ")}.`)
    process.exitCode = 1
    return
  }
  if (opts.liveChrome != null && !isChromeStyle(opts.liveChrome)) {
    console.error(`Error: unknown --live-chrome "${opts.liveChrome}". Valid: ${CHROME_STYLES.join(", ")}.`)
    process.exitCode = 1
    return
  }
  const chromeStyle: ChromeStyle = (opts.chrome as ChromeStyle | undefined) ?? "none"
  // `--live-chrome` defaults to a centered macOS live preview for bare `rec`.
  // If `--chrome` asks for a concrete output style, live chrome follows that
  // style so `rec --chrome windows` doesn't show mismatched live macOS chrome.
  // Pass `--live-chrome none` explicitly to opt out of the live overlay while
  // keeping output chrome.
  // See @km/termless/rec-live-chrome-centered-frame.
  const defaultLiveChromeStyle: ChromeStyle = chromeStyle === "none" ? "macos" : chromeStyle
  const liveChromeStyle: ChromeStyle = (opts.liveChrome as ChromeStyle | undefined) ?? defaultLiveChromeStyle
  // ── Compat mode: record against the peekaboo backend (real desktop terminal) ──
  if (opts.compat) {
    await compatRecord(command, {
      terminal: opts.terminal,
      output: opts.output,
      cols: opts.cols,
      rows: opts.rows,
      cwd: opts.cwd,
      waitFor: opts.waitFor,
    })
    return
  }

  // ── Scripted mode: inline tape commands ──
  if (opts.tape) {
    const source = opts.tape.replace(/\\n/g, "\n")
    const tape = parseTape(source)
    const backendName = opts.backend

    console.error("Recording (scripted mode)...")

    const result = await executeTape(tape, {
      backend: backendName,
      cols: opts.cols,
      rows: opts.rows,
      theme: opts.theme,
      onScreenshot: (png, path) => {
        const outPath = path ?? opts.output?.[0] ?? "screenshot.png"
        if (path === undefined && opts.output?.[0] === undefined) dropLink(resolve(outPath))
        const dir = dirname(resolve(outPath))
        mkdirSync(dir, { recursive: true })
        writeFileSync(resolve(outPath), png)
        complain(`Screenshot saved: ${outPath}`)
      },
    })

    if (opts.text) {
      complain(result.terminal.getText())
    }

    console.error(`Done in ${result.duration}ms (${result.screenshotCount} screenshot(s))`)
    await result.terminal.close()
    return
  }

  // ── --keys mode: spawn, press keys, capture a single still ──
  if (opts.keys) {
    const { createSessionManager } = await import("./session.ts")
    const manager = createSessionManager()
    try {
      const { terminal } = await manager.createSession({
        command: command.length > 0 ? command : undefined,
        cols: opts.cols,
        rows: opts.rows,
        waitFor: opts.waitFor ?? "content",
        timeout: opts.timeout ?? 5000,
      })
      const keys = opts.keys.split(",").map((k: string) => k.trim())
      for (const key of keys) {
        terminal.press(key)
        await new Promise((r) => setTimeout(r, 50))
      }
      await terminal.waitForStable(200, opts.timeout ?? 5000)
      const targets = resolveOutputTargets(opts.output ?? [])
      // Window chrome for the still — `--title` defaults to the command label.
      const stillChrome: SvgScreenshotOptions =
        chromeStyle === "none" ? {} : chromeOptions(chromeStyle, opts.title ?? command.join(" "))
      for (const target of targets) {
        mkdirSync(dirname(resolve(target.path)), { recursive: true })
        if (target.format === "png") {
          // With chrome, render via the SVG → PNG path (`screenshotPng`) — it
          // accepts the full SvgScreenshotOptions, so the window frame is baked
          // in. Without chrome, keep the auto-picker for best raster fidelity.
          const png =
            chromeStyle === "none"
              ? await terminal.screenshot({ renderer: (opts.renderer as never) ?? "auto", dpr: scale })
              : await terminal.screenshotPng({ ...stillChrome, scale })
          writeFileSync(resolve(target.path), png)
        } else if (target.format === "svg") {
          writeFileSync(resolve(target.path), terminal.screenshotSvg(stillChrome), "utf-8")
        } else {
          console.error(`Error: --keys produces a still — use -o <file>.png or .svg, not .${target.format}.`)
          process.exitCode = 1
          return
        }
        console.error(`Saved: ${target.path}`)
      }
      if (opts.text) complain(terminal.getText())
    } finally {
      await manager.stopAll()
    }
    return
  }

  // ── Interactive recording — the default path ──
  //
  // A bare `record` (no command) shows a help gate, then records `$SHELL`;
  // `record -- <cmd>` records the command directly with no gate.
  const cmd = command.length > 0 ? command : undefined
  await interactiveRecord(cmd, {
    output: opts.output,
    cols: opts.cols,
    rows: opts.rows,
    raw: opts.raw,
    showKeys: opts.showKeys,
    renderer: opts.renderer,
    frames: opts.frames,
    framesDir: opts.framesDir,
    chrome: chromeStyle,
    title: opts.title,
    liveChrome: liveChromeStyle,
    scale,
    timeout: opts.timeout,
    waitFor: opts.waitFor,
  })
}

// =============================================================================
// Registration
// =============================================================================

export function registerRecordCommand(program: Command): void {
  const cmd = program
    .command("record")
    .alias("rec")
    .description("Record a terminal session — to a GIF, a .rec, a folder bundle, or more")
    .argument("[command...]", "Command to record (after `--`). Omit to record a live $SHELL.")
    .option(
      "-o, --output <path>",
      "Output path — extension picks the format, trailing / a folder bundle (repeatable)",
      collectOutputPath,
      [],
    )
    .option("-t, --tape <commands>", "Inline tape commands (scripted mode)")
    .option("-b, --backend <name>", "Backend name for scripted mode (default: vterm)")
    .option(
      "--renderer <kind>",
      "Raster renderer: canvas, resvg, swash, browser, or auto (default: auto). " +
        "browser is opt-in premium (headless Chromium — needs playwright installed).",
      "auto",
    )
    .option("--cols <n>", "TestTerminal columns", parseNum, DEFAULT_COLS)
    .option("--rows <n>", "TestTerminal rows", parseNum, DEFAULT_ROWS)
    .option(
      "--scale <n>",
      "Raster resolution multiplier for .gif/.apng/.png — 1 = native, 2 = retina",
      parseNum,
      DEFAULT_SCALE,
    )
    .option(
      "--timeout <ms>",
      "Interactive duration cap (unbounded if omitted); --keys/--wait-for wait bound (default 5000ms)",
      parseNum,
    )
    .option("--text", "Print terminal text to stdout")
    .option("--keys <keys>", "Comma-separated key names to press, then capture a still")
    .option("--wait-for <text>", "Stop interactive capture on visible text; with --keys, wait before pressing keys")
    .option("--raw", "Preserve terminal protocol responses (skip filtering)")
    .option("--show-keys", "Overlay keystroke badges on image frames")
    .option("--frames-dir <path>", "Frame trace sidecar directory for .tape output")
    .option("--no-frames", "Do not write a .frames sidecar next to .tape output")
    .option("--theme <name>", "Color theme for screenshots (e.g. dracula, nord, monokai)")
    .option("--chrome <style>", `Window chrome on rendered output: ${CHROME_STYLES.join(", ")} (default: none)`, "none")
    .option(
      "--live-chrome <style>",
      `Window chrome on the LIVE recorder UI: ${CHROME_STYLES.join(", ")}. ` +
        `Defaults to a centered macOS chrome for bare recordings; concrete \`--chrome\` styles also ` +
        `set the live style. Pass \`--live-chrome none\` explicitly to keep raw stdout live preview ` +
        `while still rendering output chrome.`,
    )
    .option("--title <text>", "Title text in the window chrome bar (default: the recorded command)")
    .option("--compat", "Compat capture — record in a real desktop terminal app (macOS)")
    .option("--terminal <name>", "Compat terminal app: ghostty, kitty, iterm, terminal (with --compat)")
    .option("--cwd <path>", "Working directory for the recorded command (with --compat)")

  cmd.addHelpSection("Output (-o picks the mode by path shape):", [
    ["$ termless record -- bun km view ~/V", "No -o → out.gif in the cwd"],
    ["$ termless record -o demos/ -- bun km view", "Trailing / → folder: out.{rec,gif,cast,tape}"],
    ["$ termless record -o a.gif -o a.cast -- km", "Repeatable, extensioned → exactly those files"],
    ["$ termless record -o shot.png -- bun km view", "An extension → that single file"],
    ["$ termless record --scale 1 -o demo.gif -- km", "Native resolution; default is crisp 2x"],
  ])

  cmd.addHelpSection("Compat capture (macOS, --compat):", [
    ["$ termless record --compat -- bun km view ~/Vault", "Capture a TUI in the real desktop terminal"],
    ["$ termless record --compat --terminal ghostty -o c.png -- bun km", "Explicit terminal app + output path"],
  ])

  cmd.actionMerged(async (opts: { command: string[] } & Record<string, any>) => {
    const { command, ...rest } = opts
    await recordAction(command, rest as any)
  })
}
