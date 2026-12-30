/**
 * xterm.js backend for termless.
 *
 * Wraps @xterm/headless to implement the TerminalBackend interface,
 * providing in-process terminal emulation with no browser dependency.
 */

// @xterm/headless is CJS — use default import for Node.js ESM compat
import { adapterDeclaration } from "./adapter-sources.ts"
import xterm from "@xterm/headless"
const { Terminal } = xterm
type XTerminal = InstanceType<typeof Terminal>

interface XtermInternalLine {
  readonly length: number
  readonly _extendedAttrs?: ReadonlyArray<{ readonly underlineStyle?: number; readonly underlineColor?: number }>
  replaceCells?(start: number, end: number, fill: unknown): void
}

interface XtermColorEvent {
  readonly type: number
  readonly index?: number
  readonly color?: readonly [number, number, number]
}

interface XtermInternalInputHandler {
  _iconName?: unknown
  _windowTitle?: unknown
  _iconNameStack?: unknown
  _windowTitleStack?: unknown
  onColor?(listener: (events: readonly XtermColorEvent[]) => void): { dispose(): void }
  /** xterm.js's own renderer-report event (WindowsOptionsReportType); the host answers it. */
  onRequestWindowsOptionsReport?(listener: (type: number) => void): XtermInternalDisposable
}

interface XtermInternalDisposable {
  dispose(): void
}

interface XtermInternalCoreMouseEvent {
  col: number
  row: number
  x: number
  y: number
  button: number
  action: number
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
}

interface XtermInternalCore {
  readonly _writeBuffer?: { writeSync(data: string): void }
  readonly _inputHandler?: XtermInternalInputHandler
  readonly coreService?: {
    readonly isCursorHidden?: unknown
    readonly decPrivateModes?: { readonly cursorStyle?: unknown }
    onData?(listener: (data: string) => void): XtermInternalDisposable
    onBinary?(listener: (data: string) => void): XtermInternalDisposable
  }
  readonly coreMouseService?: {
    readonly activeEncoding?: unknown
    triggerMouseEvent?(event: XtermInternalCoreMouseEvent): boolean
  }
  readonly buffer?: {
    readonly lines?: { readonly length: number; get(index: number): XtermInternalLine | undefined }
    getNullCell?(): unknown
  }
}

// Unicode V11 addon: treats most emoji + many extended-grapheme codepoints as
// wide (2-cell). Without it, xterm.js defaults to Unicode V6 wcwidth, where
// many emoji are narrow (1-cell). Real modern terminals (Ghostty, iTerm 3.5+,
// Alacritty 0.13+) use V11+ — and they emit byte streams assuming the parser
// agrees. The mismatch produces visible duplication: when a TUI re-renders a
// row containing an emoji, each render advances the cursor by 2 cells (V11)
// but xterm.js advances by 1 (V6), so subsequent writes land at different
// columns and the cumulative buffer state shows the emoji repeated in
// adjacent cells. Loading + activating V11 fixes this.
import { Unicode11Addon } from "@xterm/addon-unicode11"
import type {
  AdapterSourcesExtension,
  TerminalBackend,
  HyperlinkExtension,
  MouseEncodingExtension,
  OscMetadataExtension,
  MouseEvent,
  TerminalOptions,
  Cell,
  Cursor,
  TerminalMode,
  ScrollbackState,
  TerminalCapabilities,
  Color,
} from "@termless/core"
import { encodeKeyToAnsi } from "@termless/core/terminal" // not the root: its backend registry reaches every backend (#41726)
import { declaredPixelGeometry } from "../../../src/terminal/types.ts"
import { resolveXtermCellHyperlink, type XtermLinkCore } from "./xterm-link.ts"

// ═══════════════════════════════════════════════════════
// ANSI 256-color palette
// ═══════════════════════════════════════════════════════

/** Standard 16-color ANSI palette */
const ANSI_16: readonly Color[] = [
  { r: 0x00, g: 0x00, b: 0x00 }, // 0  Black
  { r: 0x80, g: 0x00, b: 0x00 }, // 1  Red
  { r: 0x00, g: 0x80, b: 0x00 }, // 2  Green
  { r: 0x80, g: 0x80, b: 0x00 }, // 3  Yellow
  { r: 0x00, g: 0x00, b: 0x80 }, // 4  Blue
  { r: 0x80, g: 0x00, b: 0x80 }, // 5  Magenta
  { r: 0x00, g: 0x80, b: 0x80 }, // 6  Cyan
  { r: 0xc0, g: 0xc0, b: 0xc0 }, // 7  White
  { r: 0x80, g: 0x80, b: 0x80 }, // 8  Bright Black
  { r: 0xff, g: 0x00, b: 0x00 }, // 9  Bright Red
  { r: 0x00, g: 0xff, b: 0x00 }, // 10 Bright Green
  { r: 0xff, g: 0xff, b: 0x00 }, // 11 Bright Yellow
  { r: 0x00, g: 0x00, b: 0xff }, // 12 Bright Blue
  { r: 0xff, g: 0x00, b: 0xff }, // 13 Bright Magenta
  { r: 0x00, g: 0xff, b: 0xff }, // 14 Bright Cyan
  { r: 0xff, g: 0xff, b: 0xff }, // 15 Bright White
]

/** Build the full 256-color palette (16 base + 216 cube + 24 grayscale) */
function buildPalette256(): Color[] {
  const palette: Color[] = [...ANSI_16]

  // 6x6x6 color cube (indices 16-231)
  const levels = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff]
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) {
        palette.push({ r, g, b })
      }
    }
  }

  // Grayscale ramp (indices 232-255)
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10
    palette.push({ r: v, g: v, b: v })
  }

  return palette
}

const PALETTE_256 = buildPalette256()

/** Convert a palette index (0-255) to RGB */
function paletteToRgb(index: number): Color {
  return PALETTE_256[index] ?? { r: 0, g: 0, b: 0 }
}

/** Extract RGB from a 24-bit color value (0xRRGGBB) */
function truecolorToRgb(value: number): Color {
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  }
}

// ═══════════════════════════════════════════════════════
// Backend factory
// ═══════════════════════════════════════════════════════

const MAX_UNHANDLED = 4096

interface UnknownSequence {
  readonly kind: "osc" | "csi"
  readonly code: string
}

/** The command in one of xterm.js's own "Unknown … code" log lines; an OSC has one line for each of its parts, the first counts. */
function unknownSequence(message: string, detail: unknown): UnknownSequence | undefined {
  if (typeof detail !== "object" || detail === null) return undefined
  const { identifier, action, params } = detail as { identifier?: unknown; action?: unknown; params?: unknown }
  if (message.startsWith("Unknown OSC code") && action === "START") return { kind: "osc", code: String(identifier) }
  if (!message.startsWith("Unknown CSI code") || typeof identifier !== "string" || !Array.isArray(params))
    return undefined
  // [4, [3]] is 4:3, and a lone 0 is what xterm.js makes of a command without numbers.
  const numbers = params.reduce<string>(
    (sum, one: unknown) =>
      Array.isArray(one) ? `${sum}:${one.join(":")}` : `${sum}${sum === "" ? "" : ";"}${String(one)}`,
    "",
  )
  return { kind: "csi", code: `${identifier.slice(0, -1)}${numbers === "0" ? "" : numbers}${identifier.slice(-1)}` }
}

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24

/** The colour slots xterm.js addresses as indices 256/257/258 (OSC 10/11/12; reset by OSC 110/111/112). */
const SLOT_OF_INDEX: Record<number, "foreground" | "background" | "cursor"> = {
  256: "foreground",
  257: "background",
  258: "cursor",
}

/** xterm.js's WindowsOptionsReportType values for the two pixel reports a host answers. */
const REPORT_WIN_SIZE_PIXELS = 0
const REPORT_CELL_SIZE_PIXELS = 1

export type XtermBackendOptions = Partial<TerminalOptions> & {
  winLines?: boolean
}

/**
 * Create an xterm.js backend for termless.
 *
 * Uses @xterm/headless for in-process terminal emulation — no browser needed.
 * The terminal is initialized lazily via init(), or eagerly if opts are provided.
 */
export function createXtermBackend(
  opts?: XtermBackendOptions,
  // oxlint-disable-next-line typescript/no-deprecated -- Registered adapter still implements this lifecycle.
): TerminalBackend &
  HyperlinkExtension &
  MouseEncodingExtension &
  AdapterSourcesExtension &
  Pick<Required<OscMetadataExtension>, "getNotifications" | "getOsc777Payloads" | "getCwd" | "getUnhandledSequences"> {
  let term: XTerminal | null = null
  let notificationHandler: { dispose(): void } | null = null
  let notifications: string[] = []
  let osc777Handler: { dispose(): void } | null = null
  let osc777Payloads: string[] = []
  let unhandled: UnknownSequence[] = []
  let cwdHandler: { dispose(): void } | null = null
  let cwdPropertyHandler: { dispose(): void } | null = null
  let pixelReportHandler: { dispose(): void } | null = null
  let cwd: { value: string | null } = { value: null }
  let title = ""
  let decoder = new TextDecoder()
  let encodingMouseDepth = 0
  // Host-mirrored 256-color table updated from xterm.js InputHandler's typed onColor events (OSC 4 set / OSC 104 restore).
  // Initialized and restored from PALETTE_256 (our display default).
  let palette: Color[] = PALETTE_256.map((c) => ({ ...c }))
  // The default colour slots xterm.js reports as indices 256/257/258 (OSC 10/11/12, reset by 110/111/112): what the
  // terminal says a report request must answer for them (#45555; before, indices 256 and up were dropped).
  const defaults: { foreground: Color; background: Color; cursor: Color } = {
    foreground: paletteToRgb(7),
    background: paletteToRgb(0),
    cursor: paletteToRgb(7),
  }
  let slots: { foreground?: Color; background?: Color; cursor?: Color } = {}
  // The cell size the caller declared for this headless engine: xterm.js has no renderer to know one, so CSI 14 t and
  // 16 t are answered from it (#45555), and stay unanswered when the caller declared none.
  let pixelGeometry: { cellWidth: number; cellHeight: number } | undefined
  let asShipped = opts?.asShipped ?? false

  function instancePaletteToRgb(index: number): Color {
    return palette[index] ?? paletteToRgb(index)
  }

  /** The colour a report request must answer: a palette entry, or a default slot's override falling back to its default. */
  function colourAt(index: number): Color | undefined {
    const slot = SLOT_OF_INDEX[index]
    if (slot !== undefined) return slots[slot] ?? defaults[slot]
    if (index >= 0 && index < 256) return instancePaletteToRgb(index)
    return undefined
  }

  /** The OSC report a terminal answers a colour query with (OSC 4 ; n ; ? / OSC 10-12 ; ?), or undefined. */
  function colourReport(index: number): string | undefined {
    const colour = colourAt(index)
    if (colour === undefined) return undefined
    // X11 rgb: components are 16-bit here: each 8-bit channel repeats (0x11 -> 1111), as xterm.js and Ghostty report.
    const hex = (channel: number) => (channel * 0x101).toString(16).padStart(4, "0")
    const rgb = `rgb:${hex(colour.r)}/${hex(colour.g)}/${hex(colour.b)}`
    const slot = SLOT_OF_INDEX[index]
    if (slot === "foreground") return `\x1b]10;${rgb}\x07`
    if (slot === "background") return `\x1b]11;${rgb}\x07`
    if (slot === "cursor") return `\x1b]12;${rgb}\x07`
    return `\x1b]4;${index};${rgb}\x07`
  }

  /** Send a report the parser raised but only its host can answer, over the same onResponse channel as engine replies. */
  function report(text: string): void {
    if (backend.onResponse) backend.onResponse(new TextEncoder().encode(text))
  }

  function coreOf(t: XTerminal): XtermInternalCore {
    const core = (t as unknown as { _core?: XtermInternalCore })._core
    if (!core) throw new Error("xterm.js headless internal core is unavailable")
    return core
  }

  /** Access the internal write buffer for synchronous writes */
  function writeSync(t: XTerminal, data: string): void {
    const buffer = coreOf(t)._writeBuffer
    if (typeof buffer?.writeSync !== "function") {
      throw new Error("xterm.js headless synchronous write API is unavailable")
    }
    buffer.writeSync(data)
  }

  function cursorVisible(t: XTerminal): boolean {
    const hidden = coreOf(t).coreService?.isCursorHidden
    if (typeof hidden !== "boolean") {
      throw new Error("xterm.js headless cursor visibility state is unavailable (_core.coreService.isCursorHidden)")
    }
    return !hidden
  }
  function cursorStyle(t: XTerminal): Cursor["style"] {
    // DECSCUSR changes the parser's override. The configured cursor option stays unchanged.
    const modes = coreOf(t).coreService?.decPrivateModes
    if (!modes || !("cursorStyle" in modes)) throw new Error("xterm.js headless cursor style state is unavailable")
    const style = modes.cursorStyle
    if (style === undefined) return null
    if (style === "bar") return "beam"
    if (style === "block" || style === "underline") return style
    throw new Error(`Unexpected xterm.js headless cursor style: ${String(style)}`)
  }

  function iconLabel(t: XTerminal): string {
    const iconName = coreOf(t)._inputHandler?._iconName
    if (typeof iconName !== "string") {
      throw new Error("xterm.js headless icon-name state is unavailable (_core._inputHandler._iconName)")
    }
    return iconName
  }

  function ensureTerm(): XTerminal {
    if (!term) throw new Error("xterm backend not initialized — call init() first")
    return term
  }

  function init(options: TerminalOptions & { winLines?: boolean }): void {
    const nextAsShipped = options.asShipped ?? asShipped
    if (nextAsShipped && options.winLines === true) {
      throw new Error("xterm.js backend: winLines switches on what xterm.js ships off; it can't go with asShipped")
    }
    pixelGeometry = declaredPixelGeometry("xterm.js", options)
    asShipped = nextAsShipped
    cwdHandler?.dispose()
    cwdHandler = null
    cwdPropertyHandler?.dispose()
    cwdPropertyHandler = null
    pixelReportHandler?.dispose()
    pixelReportHandler = null
    notificationHandler?.dispose()
    notificationHandler = null
    osc777Handler?.dispose()
    osc777Handler = null
    if (term) term.dispose()
    decoder = new TextDecoder()
    notifications = []
    const instanceNotifications = notifications
    osc777Payloads = []
    const instanceOsc777Payloads = osc777Payloads
    cwd = { value: null }
    const instanceCwd = cwd

    unhandled = []
    const instanceUnhandled = unhandled

    term = new Terminal({
      cols: options.cols,
      rows: options.rows,
      // xterm.js names a command it doesn't know only in its own log; listening there changes nothing else.
      logLevel: "debug",
      logger: {
        trace: () => {},
        debug: (message, ...rest) => {
          const sequence = unknownSequence(message, rest[0])
          if (sequence && instanceUnhandled.length <= MAX_UNHANDLED) instanceUnhandled.push(sequence)
        },
        // xterm.js prints these three itself when no logger is given.
        info: (message, ...rest) => console.info(`xterm.js: ${String(message)}`, ...rest),
        warn: (message, ...rest) => console.warn(`xterm.js: ${String(message)}`, ...rest),
        error: (message, ...rest) => console.error(`xterm.js: ${String(message)}`, ...rest),
      },
      scrollback: options.scrollbackLimit ?? 1000,
      allowProposedApi: true,
      // Answer CSI 18t (text-area size in cells) — xterm.js has a default
      // implementation that returns the configured rows/cols. For 14t and 16t
      // (pixel sizes) xterm.js raises its own renderer report event, which
      // headless cannot answer; both options are on so that event fires, and
      // our listener answers it from the caller's declared geometry (#45555).
      // If the library ever stops raising it, no answer of ours can follow.
      windowOptions: asShipped
        ? {}
        : {
            getWinSizeChars: true,
            getWinSizePixels: true,
            getCellSizePixels: true,
            pushTitle: true,
            popTitle: true,
            ...(options.winLines === true ? { setWinLines: true } : {}),
          },
    })

    // Activate Unicode V11 wcwidth so wide emoji (📋📄💡⚠️📁 etc) advance the
    // cursor by 2 cells, matching real modern terminals. Default is V6 which
    // classifies many emoji as narrow — see import comment above for the
    // failure mode that motivated this.
    if (!asShipped) {
      term.loadAddon(new Unicode11Addon())
      term.unicode.activeVersion = "11"
    }

    const parser = term.parser
    // xterm.js does nothing with these four; the notes are ours.
    if (!asShipped) {
      notificationHandler = parser.registerOscHandler(9, (payload) => {
        instanceNotifications.push(payload)
        return false
      })
      osc777Handler = parser.registerOscHandler(777, (payload) => {
        instanceOsc777Payloads.push(payload)
        return false
      })
      cwdHandler = parser.registerOscHandler(7, (payload) => {
        instanceCwd.value = payload === "" ? null : payload
        return false
      })
      cwdPropertyHandler = parser.registerOscHandler(633, (payload) => {
        if (payload.startsWith("P;Cwd=")) {
          const value = payload.slice(6)
          instanceCwd.value = value === "" ? null : value
        }
        return false
      })
    }

    title = ""
    term.onTitleChange((t: string) => {
      title = t
    })

    palette = PALETTE_256.map((c) => ({ ...c }))
    slots = {}
    const inputHandler = coreOf(term)._inputHandler
    if (typeof inputHandler?.onColor !== "function") {
      throw new Error("xterm.js headless color-event API is unavailable (_core._inputHandler.onColor)")
    }
    // xterm.js tells its host about colors and keeps none itself: as shipped, we neither store nor answer.
    if (!asShipped)
      inputHandler.onColor((events: readonly XtermColorEvent[]) => {
        if (!Array.isArray(events as unknown)) {
          throw new Error("xterm.js headless color-event payload is invalid")
        }
        for (const ev of events) {
          if (ev.type === 1) {
            const color = ev.color
            if (typeof ev.index === "number" && color !== undefined && color.length === 3) {
              const rgb = { r: color[0], g: color[1], b: color[2] }
              const slot = SLOT_OF_INDEX[ev.index]
              // OSC 4 sets a palette entry; OSC 10/11/12 set the default slots xterm.js reports as 256/257/258.
              if (slot !== undefined) slots[slot] = rgb
              else if (ev.index >= 0 && ev.index < 256) palette[ev.index] = rgb
            }
          } else if (ev.type === 2) {
            if (ev.index === undefined) {
              for (let i = 0; i < 256; i++) {
                palette[i] = { ...paletteToRgb(i) }
              }
            } else if (typeof ev.index === "number" && ev.index >= 0 && ev.index < 256) {
              palette[ev.index] = { ...paletteToRgb(ev.index) }
            } else if (typeof ev.index === "number") {
              const slot = SLOT_OF_INDEX[ev.index]
              // OSC 110/111/112 go back to the default the terminal started with.
              if (slot !== undefined) slots[slot] = undefined
            }
          } else if (ev.type === 0 && typeof ev.index === "number") {
            // A report request (OSC 4 ; n ; ?, OSC 10/11/12 ; ?). xterm.js parses it and hands it to the host; the host
            // answers with the colour it holds, in the same OSC form (#45555).
            const reply = colourReport(ev.index)
            if (reply !== undefined) report(reply)
          }
        }
      })

    if (typeof inputHandler.onRequestWindowsOptionsReport !== "function") {
      throw new Error(
        "xterm.js headless window-report event is unavailable (_core._inputHandler.onRequestWindowsOptionsReport)",
      )
    }
    pixelReportHandler = inputHandler.onRequestWindowsOptionsReport((type: number) => {
      // The library raised the report its renderer would answer. We are the host, so answer from the declared
      // geometry; with none declared stay silent, and if xterm.js stops raising the event no answer can follow.
      const geometry = pixelGeometry
      if (geometry === undefined) return
      if (type === REPORT_WIN_SIZE_PIXELS) {
        const t = ensureTerm()
        report(`\x1b[4;${t.rows * geometry.cellHeight};${t.cols * geometry.cellWidth}t`)
      } else if (type === REPORT_CELL_SIZE_PIXELS) {
        report(`\x1b[6;${geometry.cellHeight};${geometry.cellWidth}t`)
      }
    })

    // Forward DA1/DA2/DSR + window-op responses to the terminal layer.
    // Synchronous CoreMouseService emissions during encodeMouse() are captured and
    // returned to the caller, not forwarded a second time through onResponse.
    term.onData((data: string) => {
      if (encodingMouseDepth === 0 && backend.onResponse) {
        backend.onResponse(new TextEncoder().encode(data))
      }
    })
  }

  // Eagerly init if opts provided
  if (opts) {
    init({
      cols: opts.cols ?? DEFAULT_COLS,
      rows: opts.rows ?? DEFAULT_ROWS,
      scrollbackLimit: opts.scrollbackLimit,
      pixelGeometry: opts.pixelGeometry,
      winLines: opts.winLines,
    })
  }

  function destroy(): void {
    cwdHandler?.dispose()
    cwdHandler = null
    cwdPropertyHandler?.dispose()
    cwdPropertyHandler = null
    pixelReportHandler?.dispose()
    pixelReportHandler = null
    notificationHandler?.dispose()
    notificationHandler = null
    osc777Handler?.dispose()
    osc777Handler = null
    if (term) {
      term.dispose()
      term = null
    }
    notifications = []
    osc777Payloads = []
    cwd = { value: null }
  }

  function feed(data: Uint8Array): void {
    const t = ensureTerm()
    const text = decoder.decode(data, { stream: true })

    // xterm.js write() is async — use internal writeSync for immediate buffer updates
    writeSync(t, text)
  }

  function resize(cols: number, rows: number): void {
    const t = ensureTerm()
    const oldCols = t.cols
    t.resize(cols, rows)
    // On a width DECREASE, xterm.js does NOT truncate the ALT-screen grid the way
    // real terminals + @termless/ghostty-native do — over-wide rows keep their
    // stale cells. A full-width *styled* row (e.g. a fullscreen TUI's bg fill)
    // then reports a width past `cols` forever, because `translateToString(true)`
    // won't trim styled trailing cells. Clear cells in [cols, oldCols) so the
    // headless emulator matches real-terminal alt-grid truncation. Shrink-only;
    // growth and equal-width are untouched. (Bead 20335 — the dogfood-19738
    // `waitNoOverflow` 12s timeout; fix belongs here, NOT in silvery's output
    // phase, where the only residue-clearing escape `\x1b[2J` was deliberately
    // removed by the 20297 pane-flicker fix.)
    if (!asShipped && cols < oldCols) clampActiveBufferWidth(t, cols, oldCols)
  }

  /**
   * Clear each active-buffer line's cells in [cols, oldCols) via the xterm.js
   * internal BufferLine API, so stale styled residue past a shrunk width is
   * trimmed by `translateToString(true)`. Loud (NO SILENT ERRORS) if the
   * internal API is ever absent — a silent no-op would re-open 20335.
   */
  function clampActiveBufferWidth(t: XTerminal, cols: number, oldCols: number): void {
    // xterm.js exposes line mutation only on its internal buffer — same `_core`
    // access pattern as getExtendedAttrs below.
    const buffer = coreOf(t).buffer
    const lines = buffer?.lines
    if (
      !lines ||
      typeof lines.get !== "function" ||
      !Number.isSafeInteger(lines.length) ||
      lines.length < 0 ||
      typeof buffer?.getNullCell !== "function"
    ) {
      throw new Error(
        "xterm.js internal buffer API (buffer.lines / getNullCell) unavailable — cannot clamp " +
          "alt-screen width on shrink (20335). xterm.js internals changed; update clampActiveBufferWidth.",
      )
    }
    const nullCell = buffer.getNullCell()
    const count: number = lines.length
    for (let i = 0; i < count; i++) {
      const line = lines.get(i)
      if (!line || typeof line.replaceCells !== "function") continue
      const end: number = Math.min(oldCols, line.length)
      if (cols < end) line.replaceCells(cols, end, nullCell)
    }
  }

  function reset(): void {
    const t = ensureTerm()
    decoder = new TextDecoder()
    if (asShipped) return t.reset()
    // RIS keeps this parser instance, including its public OSC callback histories.
    writeSync(t, "\x1bc")
    title = ""
    const inputHandler = coreOf(t)._inputHandler
    if (typeof inputHandler?._iconName !== "string") {
      throw new Error("xterm.js headless icon-name state is unavailable (_core._inputHandler._iconName)")
    }
    if (typeof inputHandler._windowTitle !== "string") {
      throw new Error("xterm.js headless window-title state is unavailable (_core._inputHandler._windowTitle)")
    }
    if (!Array.isArray(inputHandler._iconNameStack)) {
      throw new Error("xterm.js headless icon-name stack is unavailable (_core._inputHandler._iconNameStack)")
    }
    if (!Array.isArray(inputHandler._windowTitleStack)) {
      throw new Error("xterm.js headless window-title stack is unavailable (_core._inputHandler._windowTitleStack)")
    }
    inputHandler._iconName = ""
    inputHandler._windowTitle = ""
    inputHandler._iconNameStack.length = 0
    inputHandler._windowTitleStack.length = 0
    for (let i = 0; i < 256; i++) {
      palette[i] = { ...paletteToRgb(i) }
    }
    // The OSC 10/11/12 overrides go back to the terminal's own defaults too.
    slots = {}
  }

  function getText(): string {
    const t = ensureTerm()
    const buf = t.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i)
      if (line) lines.push(line.translateToString(true))
    }
    return lines.join("\n")
  }

  function getTextRange(startRow: number, startCol: number, endRow: number, endCol: number): string {
    const t = ensureTerm()
    const buf = t.buffer.active
    const parts: string[] = []

    for (let row = startRow; row <= endRow; row++) {
      const line = buf.getLine(row)
      if (!line) continue

      const colStart = row === startRow ? startCol : 0
      const colEnd = row === endRow ? endCol : line.length

      parts.push(line.translateToString(true, colStart, colEnd))
    }

    return parts.join("\n")
  }

  // Map xterm.js internal underlineStyle enum to our string values
  const UNDERLINE_STYLES: Record<number, Cell["underline"]> = {
    1: "single",
    2: "double",
    3: "curly",
    4: "dotted",
    5: "dashed",
  }

  /**
   * Read extended attributes from xterm.js internal line data.
   * The public IBufferCell API only exposes isUnderline (boolean),
   * but the internal _extendedAttrs stores the actual underline style and color.
   */
  function getExtendedAttrs(row: number, col: number): { underlineStyle?: number; underlineColor?: Color | null } {
    const t = ensureTerm()
    try {
      const lines = coreOf(t).buffer?.lines
      if (!lines || typeof lines.get !== "function") throw new Error("xterm.js internal line API is unavailable")
      const internalLine = lines.get(row)
      if (!internalLine?._extendedAttrs) return {}
      const ext = internalLine._extendedAttrs[col]
      if (!ext) return {}

      const style = ext.underlineStyle
      let color: Color | null = null
      // xterm.js ExtendedAttrs.underlineColor includes color-mode bits; see
      // AttributeData.ts CM_P16 / CM_P256 / CM_RGB in the pinned xterm.js source.
      const rawColor = ext.underlineColor
      if (rawColor !== undefined) {
        switch (rawColor & 0x3000000) {
          case 0x0000000:
            break
          case 0x1000000:
          case 0x2000000:
            color = instancePaletteToRgb(rawColor & 0xff)
            break
          case 0x3000000:
            color = truecolorToRgb(rawColor & 0xffffff)
            break
        }
      }
      return { underlineStyle: style, underlineColor: color ?? undefined }
    } catch (cause) {
      throw new Error(`Cannot read xterm.js extended attributes at row ${row}, col ${col}`, { cause })
    }
  }

  // Reverse video (DECSCNM) is handled by the xterm.js renderer and is not
  // stored in headless mode. Cursor visibility comes from its internal core.

  function convertCell(bufCell: import("@xterm/headless").IBufferCell | undefined, row?: number, col?: number): Cell {
    if (!bufCell) {
      return {
        char: "",
        fg: null,
        bg: null,
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        underlineColor: null,
        strikethrough: false,
        inverse: false,
        blink: false,
        overline: false,
        hidden: false,
        wide: false,
        continuation: false,
        hyperlink: null,
      }
    }

    // Foreground color
    let fg: Color | null = null
    if (bufCell.isFgRGB()) {
      fg = truecolorToRgb(bufCell.getFgColor())
    } else if (bufCell.isFgPalette()) {
      fg = instancePaletteToRgb(bufCell.getFgColor())
    }

    // Background color
    let bg: Color | null = null
    if (bufCell.isBgRGB()) {
      bg = truecolorToRgb(bufCell.getBgColor())
    } else if (bufCell.isBgPalette()) {
      bg = instancePaletteToRgb(bufCell.getBgColor())
    }

    // Read extended attributes for accurate underline style
    let underline: Cell["underline"] = false
    let underlineColor: Color | null = null
    if (bufCell.isUnderline() !== 0 && row !== undefined && col !== undefined) {
      const ext = getExtendedAttrs(row, col)
      underline = (ext.underlineStyle ? UNDERLINE_STYLES[ext.underlineStyle] : "single") ?? "single"
      underlineColor = ext.underlineColor ?? null
    } else if (bufCell.isUnderline() !== 0) {
      underline = "single"
    }

    return {
      char: bufCell.getChars(),
      fg,
      bg,
      bold: bufCell.isBold() !== 0,
      dim: bufCell.isDim() !== 0,
      italic: bufCell.isItalic() !== 0,
      underline,
      underlineColor,
      strikethrough: bufCell.isStrikethrough() !== 0,
      inverse: bufCell.isInverse() !== 0,
      blink: bufCell.isBlink() !== 0,
      overline: bufCell.isOverline() !== 0,
      hidden: bufCell.isInvisible() !== 0,
      wide: bufCell.getWidth() > 1,
      continuation: false,
      hyperlink: resolveXtermCellHyperlink(bufCell, (ensureTerm() as unknown as { _core: XtermLinkCore })._core),
    }
  }

  function getCell(row: number, col: number): Cell {
    const t = ensureTerm()
    const line = t.buffer.active.getLine(row)
    if (!line) {
      return {
        char: "",
        fg: null,
        bg: null,
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        underlineColor: null,
        strikethrough: false,
        inverse: false,
        blink: false,
        overline: false,
        hidden: false,
        wide: false,
        continuation: false,
        hyperlink: null,
      }
    }
    return convertCell(line.getCell(col), row, col)
  }

  function getLine(row: number): Cell[] {
    const t = ensureTerm()
    const cols = t.cols
    const cells: Cell[] = []
    const line = t.buffer.active.getLine(row)
    for (let col = 0; col < cols; col++) {
      cells.push(line ? convertCell(line.getCell(col), row, col) : getCell(row, col))
    }
    return cells
  }

  function getLines(): Cell[][] {
    const t = ensureTerm()
    const rows = t.buffer.active.length
    const result: Cell[][] = []
    for (let row = 0; row < rows; row++) {
      result.push(getLine(row))
    }
    return result
  }

  function getCursor(): Cursor {
    const t = ensureTerm()
    return {
      col: t.buffer.active.cursorX,
      row: t.buffer.active.cursorY,
      // oxlint-disable-next-line typescript/no-deprecated -- Legacy cursor alias required by TerminalBackend.
      x: t.buffer.active.cursorX,
      // oxlint-disable-next-line typescript/no-deprecated -- Legacy cursor alias required by TerminalBackend.
      y: t.buffer.active.cursorY,
      visible: cursorVisible(t),
      style: cursorStyle(t),
    }
  }

  // oxlint-disable-next-line typescript/no-deprecated -- This adapter still implements the legacy mode signature.
  function getMode(mode: TerminalMode): boolean | null {
    const t = ensureTerm()

    switch (mode) {
      case "altScreen":
        return t.buffer.active.type === "alternate"
      case "cursorVisible":
        return cursorVisible(t)
      case "bracketedPaste":
        return t.modes.bracketedPasteMode
      case "applicationCursor":
        return t.modes.applicationCursorKeysMode
      case "applicationKeypad":
        return t.modes.applicationKeypadMode
      case "autoWrap":
        return t.modes.wraparoundMode
      case "mouseTracking":
        return t.modes.mouseTrackingMode !== "none"
      case "focusTracking":
        return t.modes.sendFocusMode
      case "originMode":
        return t.modes.originMode
      case "insertMode":
        return t.modes.insertMode
      case "syncOutput":
        return t.modes.synchronizedOutputMode
      case "reverseVideo":
        return null // not exposed by xterm.js headless
      default:
        return null
    }
  }

  function getTitle(): string {
    return title
  }

  function getIconLabel(): string {
    return iconLabel(ensureTerm())
  }

  function getScrollback(): ScrollbackState {
    const t = ensureTerm()
    const buf = t.buffer.active
    return {
      viewportTop: buf.viewportY,
      totalRows: buf.length,
      screenRows: t.rows,
      alternateRows: t.buffer.alternate.length,
      // oxlint-disable-next-line typescript/no-deprecated -- Legacy scrollback alias required by TerminalBackend.
      viewportOffset: buf.viewportY,
      // oxlint-disable-next-line typescript/no-deprecated -- Legacy scrollback alias required by TerminalBackend.
      totalLines: buf.length,
      // oxlint-disable-next-line typescript/no-deprecated -- Legacy scrollback alias required by TerminalBackend.
      screenLines: t.rows,
    }
  }

  function scrollViewport(delta: number): void {
    ensureTerm().scrollLines(delta)
  }

  function toCoreMouseEvent(event: MouseEvent, pixelEncoding: boolean): XtermInternalCoreMouseEvent {
    let x = 0
    let y = 0
    if (pixelEncoding) {
      const pixel = event.pixel
      if (pixel === undefined) throw new Error("mouse encoding unavailable: SGR-pixel needs pixel coordinates")
      if (
        !Number.isSafeInteger(pixel?.x) ||
        !Number.isSafeInteger(pixel?.y) ||
        pixel.x < 0 ||
        pixel.y < 0 ||
        pixel.x >= Number.MAX_SAFE_INTEGER ||
        pixel.y >= Number.MAX_SAFE_INTEGER
      ) {
        throw new TypeError("pixel mouse coordinates must be nonnegative integers below Number.MAX_SAFE_INTEGER")
      }
      x = pixel.x + 1
      y = pixel.y + 1
    }
    let button: number
    switch (event.button) {
      case "left":
        button = 0
        break
      case "middle":
        button = 1
        break
      case "right":
        button = 2
        break
      case "none":
        button = 3
        break
      case "wheelUp":
      case "wheelDown":
        button = 4
        break
    }

    let action: number
    if (event.button === "wheelUp") {
      action = event.action === "press" ? 0 : 32
    } else if (event.button === "wheelDown") {
      action = event.action === "press" ? 1 : 32
    } else {
      switch (event.action) {
        case "release":
          action = 0
          break
        case "press":
          action = 1
          break
        case "move":
          action = 32
          break
      }
    }

    return {
      col: event.x,
      row: event.y,
      x,
      y,
      button,
      action,
      ctrl: Boolean(event.ctrl),
      alt: Boolean(event.alt),
      shift: Boolean(event.shift),
    }
  }

  function encodeMouse(event: MouseEvent): Uint8Array | null {
    const t = ensureTerm()
    const core = coreOf(t)
    const coreService = core.coreService
    const coreMouseService = core.coreMouseService
    if (
      typeof coreService?.onData !== "function" ||
      typeof coreService.onBinary !== "function" ||
      typeof coreMouseService?.triggerMouseEvent !== "function" ||
      typeof coreMouseService.activeEncoding !== "string"
    ) {
      throw new Error("xterm.js headless mouse encoding service is unavailable")
    }
    const emissions: Uint8Array[] = []
    const textEncoder = new TextEncoder()
    let dataSub: XtermInternalDisposable | undefined
    let binarySub: XtermInternalDisposable | undefined
    let accepted = false
    encodingMouseDepth++
    try {
      dataSub = coreService.onData((data: string) => {
        emissions.push(textEncoder.encode(data))
      })
      binarySub = coreService.onBinary((data: string) => {
        emissions.push(Uint8Array.from(data, (ch) => ch.charCodeAt(0) & 0xff))
      })
      accepted = coreMouseService.triggerMouseEvent(
        toCoreMouseEvent(event, coreMouseService.activeEncoding === "SGR_PIXELS"),
      )
    } finally {
      encodingMouseDepth--
      try {
        dataSub?.dispose()
      } finally {
        binarySub?.dispose()
      }
    }

    if (!accepted) {
      if (emissions.length > 0) {
        throw new Error(
          `xterm.js mouse encoding delegate emitted ${emissions.length} report(s) after triggerMouseEvent returned false`,
        )
      }
      return null
    }

    const [singleEmission] = emissions
    if (emissions.length !== 1 || singleEmission === undefined) {
      throw new Error(
        `xterm.js mouse encoding delegate emitted ${emissions.length} report(s) after triggerMouseEvent returned true (expected 1)`,
      )
    }

    return singleEmission
  }

  const capabilities: TerminalCapabilities = {
    name: "xterm",
    version: "6.0.0",
    truecolor: true,
    kittyKeyboard: false,
    kittyGraphics: false,
    sixel: false,
    osc8Hyperlinks: true,
    semanticPrompts: false,
    unicode: "15.1",
    reflow: true,
    extensions: new Set(["adapter-sources", "hyperlinks", "mouse-encoding", "osc-metadata"]),
  }

  // oxlint-disable-next-line typescript/no-deprecated -- The registered adapter still implements this lifecycle.
  const backend: TerminalBackend &
    HyperlinkExtension &
    MouseEncodingExtension &
    AdapterSourcesExtension &
    Pick<
      Required<OscMetadataExtension>,
      "getNotifications" | "getOsc777Payloads" | "getCwd" | "getUnhandledSequences"
    > = {
    getAdapterSources: () => adapterDeclaration.sources,
    name: "xterm",
    init,
    destroy,
    getNotifications() {
      ensureTerm()
      return [...notifications]
    },
    getOsc777Payloads() {
      ensureTerm()
      return [...osc777Payloads]
    },
    getCwd() {
      ensureTerm()
      return cwd.value
    },
    getUnhandledSequences() {
      ensureTerm()
      if (unhandled.length > MAX_UNHANDLED) {
        throw new Error(`xterm.js backend: more than ${MAX_UNHANDLED} unknown commands; the list is cut off`)
      }
      return unhandled.map((sequence) => ({ ...sequence }))
    },
    feed,
    resize,
    reset,
    getText,
    getTextRange,
    getCell,
    getHyperlinkAt(row, col) {
      return getCell(row, col).hyperlink
    },
    // oxlint-disable-next-line typescript/no-deprecated -- Legacy method required by TerminalBackend.
    getLine,
    // oxlint-disable-next-line typescript/no-deprecated -- Legacy method required by TerminalBackend.
    getLines,
    getRow: getLine,
    getRows: getLines,
    getCursor,
    getMode,
    getTitle,
    getIconLabel,
    getScrollback,
    scrollViewport,
    encodeKey: encodeKeyToAnsi,
    encodeMouse,
    capabilities,
  }

  return backend
}
