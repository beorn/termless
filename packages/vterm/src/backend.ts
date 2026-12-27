/* oxlint-disable typescript/no-deprecated -- This adapter implements the current published TerminalBackend lifecycle and legacy cursor/scrollback fields until the Emulator migration replaces that loader. */
/**
 * Full-featured vterm.js backend for termless.
 *
 * Wraps the vterm.js terminal emulator to implement the TerminalBackend interface.
 * Zero external dependencies — all VT/ECMA-48/xterm parsing is done in pure TypeScript.
 * Supports every SGR attribute, cursor shapes, OSC 8 hyperlinks, and more.
 */

import { adapterDeclaration } from "./adapter-sources.ts"
import { createVtermScreen as createScreen, type ScreenCell, type VtermScreen as Screen } from "vterm.js"
import type {
  AdapterSourcesExtension,
  PasteEncodingExtension,
  MouseEncodingExtension,
  TerminalBackend,
  HyperlinkExtension,
  OscMetadataExtension,
  SemanticMark,
  SemanticMarkExtension,
  SixelImage,
  SixelStorageExtension,
  TerminalOptions,
  Cell,
  Cursor,
  CursorStyle,
  TerminalMode,
  ScrollbackState,
  TerminalCapabilities,
} from "@termless/core"
import { encodeKeyToAnsi, encodeMouseReport, type MouseEncodingState } from "@termless/core"
import { vtermEngineIdentity } from "./engine-identity.ts"
import { declaredPixelGeometry } from "../../../src/terminal/types.ts"

// ═══════════════════════════════════════════════════════
// Backend factory
// ═══════════════════════════════════════════════════════

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const BLANK_CELL: Cell = {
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

type ClipboardWrite = { selector: string; payload: string; text?: string; decodeError?: string }

/** One OSC 52 set as the engine handed it over, with its text when the payload decodes as UTF-8 base64. */
function clipboardWrite(selector: string, payload: string): ClipboardWrite {
  try {
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0))
    return { selector, payload, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }
  } catch (error) {
    return { selector, payload, decodeError: error instanceof Error ? error.message : String(error) }
  }
}

const clipboardHookByEngine = new WeakMap<typeof createScreen, boolean>()

/**
 * Whether this engine hands OSC 52 sets to onClipboardWrite (#38825, @cto 18db9fba). Measured, not read from a version:
 * an engine without the option ignores it silently, and the workspace override can carry the hook under an old version.
 */
export function engineHandsClipboardWrites(create: typeof createScreen = createScreen): boolean {
  let handed = clipboardHookByEngine.get(create)
  if (handed === undefined) {
    handed = false
    create({
      cols: 1,
      rows: 1,
      onClipboardWrite: () => {
        handed = true
      },
    }).process(new TextEncoder().encode("\x1b]52;c;AA==\x07"))
    clipboardHookByEngine.set(create, handed)
  }
  return handed
}

/**
 * Create a full-featured vterm.js backend for termless.
 *
 * This is a comprehensive terminal emulator targeting 100% coverage of
 * the terminfo.dev feature matrix. Pure TypeScript, zero dependencies.
 *
 * Supports: All SGR attributes (bold, faint, italic, underline styles,
 * overline, strikethrough, blink, hidden, inverse), 16/256/truecolor,
 * underline color, cursor shapes (DECSCUSR), OSC 8 hyperlinks, all DEC
 * private modes, DA1/DA2/DSR responses, synchronized output, and more.
 */
export function createVtermBackend(
  opts?: Partial<TerminalOptions>,
): TerminalBackend &
  HyperlinkExtension &
  OscMetadataExtension &
  SemanticMarkExtension &
  SixelStorageExtension &
  AdapterSourcesExtension &
  MouseEncodingExtension &
  PasteEncodingExtension {
  let screen: Screen | null = null
  let stopOsc777: (() => void) | null = null
  let osc777Payloads: string[] = []
  let clipboardWrites: ClipboardWrite[] = []
  let asShipped = opts?.asShipped ?? false

  function ensureScreen(): Screen {
    if (!screen) throw new Error("vterm backend not initialized — call init() first")
    return screen
  }

  function init(options: TerminalOptions): void {
    const geometry = declaredPixelGeometry("vterm", options)
    // vterm.js writes no mouse report: the encoder is ours.
    asShipped = options.asShipped ?? asShipped
    if (asShipped) capabilities.extensions.delete("mouse-encoding")
    else capabilities.extensions.add("mouse-encoding")
    stopOsc777?.()
    stopOsc777 = null
    osc777Payloads = []
    const instanceOsc777Payloads = osc777Payloads
    clipboardWrites = []
    const instanceClipboardWrites = clipboardWrites
    screen = createScreen({
      onClipboardWrite: (selector, payload) => instanceClipboardWrites.push(clipboardWrite(selector, payload)),
      cols: options.cols,
      rows: options.rows,
      scrollbackLimit: options.scrollbackLimit ?? 1000,
      pixelGeometry: geometry,
      onResponse: (data: string) => {
        // Forward DA1/DA2/DSR responses to the terminal layer
        if (backend.onResponse) {
          backend.onResponse(new TextEncoder().encode(data))
        }
      },
    })
    if (!asShipped) {
      stopOsc777 = screen.tapParser((event) => {
        if (event.kind === "osc" && event.code === 777) instanceOsc777Payloads.push(event.data)
      })
    }
  }

  function destroy(): void {
    stopOsc777?.()
    stopOsc777 = null
    screen = null
    osc777Payloads = []
  }

  function feed(data: Uint8Array): void {
    ensureScreen().process(data)
  }

  function resize(cols: number, rows: number): void {
    ensureScreen().resize(cols, rows)
  }

  function reset(): void {
    // This keeps the same Screen parser and its subscribed OSC777 history.
    ensureScreen().reset()
  }

  /** Map vterm screen underline ("none"|"single"|...) to Cell underline (false|"single"|...) */
  function mapUnderline(u: import("vterm.js").UnderlineStyle): Cell["underline"] {
    return u === "none" ? false : u
  }

  /** Map vterm cursor shape to termless CursorStyle */
  function mapCursorShape(shape: "block" | "underline" | "bar"): CursorStyle {
    if (shape === "bar") return "beam"
    return shape
  }

  function convertRow(row: readonly ScreenCell[] | undefined): Cell[] {
    const cells: Cell[] = []
    let prevWide = false
    for (const sc of row ?? []) {
      const continuation = prevWide && sc.char === ""
      cells.push({
        char: continuation ? "" : sc.char,
        fg: sc.fg,
        bg: sc.bg,
        bold: sc.bold,
        dim: sc.faint,
        italic: sc.italic,
        underline: mapUnderline(sc.underline),
        underlineColor: sc.underlineColor,
        strikethrough: sc.strikethrough,
        inverse: sc.inverse,
        blink: sc.blink,
        overline: sc.overline,
        hidden: sc.hidden,
        wide: sc.wide,
        continuation,
        hyperlink: sc.url,
      })
      prevWide = sc.wide
    }
    return cells
  }

  function snapshotRows(): Cell[][] {
    const snap = ensureScreen().snapshot()
    const altScreen = snap.activeBuffer === "alt"
    // The engine retains primary history while alt is active; it is not part of the selected buffer.
    const scrollback = altScreen ? [] : snap.scrollback
    const grid = altScreen ? snap.alt.grid : snap.main.grid
    const rows = new Array<Cell[]>(scrollback.length + grid.length)
    for (let row = 0; row < scrollback.length; row++) rows[row] = convertRow(scrollback[row])
    for (let row = 0; row < grid.length; row++) rows[scrollback.length + row] = convertRow(grid[row])
    return rows
  }

  function getCell(row: number, col: number): Cell {
    const rows = snapshotRows()
    return rows[row]?.[col] ?? BLANK_CELL
  }

  function getLine(row: number): Cell[] {
    return snapshotRows()[row] ?? []
  }

  function getLines(): Cell[][] {
    return snapshotRows()
  }

  function getText(): string {
    return snapshotRows()
      .map((row) => row.map((cell) => cell.char || " ").join(""))
      .join("\n")
  }

  function getTextRange(startRow: number, startCol: number, endRow: number, endCol: number): string {
    const rows = snapshotRows()
    const parts: string[] = []
    for (let row = startRow; row <= endRow; row++) {
      const cells = rows[row]
      if (!cells) continue
      const start = row === startRow ? startCol : 0
      const end = row === endRow ? endCol : cells.length
      parts.push(
        cells
          .slice(start, end)
          .map((cell) => cell.char || " ")
          .join(""),
      )
    }
    return parts.join("\n")
  }

  function getCursor(): Cursor {
    const s = ensureScreen()
    const pos = s.getCursor()
    return {
      col: pos.col,
      row: pos.row,
      x: pos.col,
      y: pos.row,
      visible: s.getCursorVisible(),
      style: mapCursorShape(s.getCursorShape()),
    }
  }

  function getMode(mode: TerminalMode): boolean | null {
    return ensureScreen().getMode(mode)
  }

  function getTitle(): string {
    return ensureScreen().getTitle()
  }

  function getIconLabel(): string {
    const iconLabel = ensureScreen().snapshot().iconLabel
    if (typeof iconLabel !== "string") {
      throw new Error("vterm snapshot iconLabel state is unavailable (snapshot().iconLabel)")
    }
    return iconLabel
  }

  function getCwd(): string | null {
    const cwd = ensureScreen().getCwd()
    return cwd === "" ? null : cwd
  }

  function getNotifications(): readonly string[] {
    return ensureScreen().getNotifications()
  }

  function getOsc777Payloads(): readonly string[] {
    ensureScreen()
    return [...osc777Payloads]
  }

  function getSemanticMarks(): readonly SemanticMark[] {
    return ensureScreen().getSemanticZones()
  }

  function getSixelImages(): readonly SixelImage[] {
    return ensureScreen().getSixelImages()
  }

  function getScrollback(): ScrollbackState {
    const s = ensureScreen()
    const altScreen = s.getMode("altScreen")
    const scrollbackLength = altScreen ? 0 : s.getScrollbackLength()
    // Convert relative offset (lines from bottom) to absolute viewport top row.
    // At bottom (relativeOffset=0): absolute = scrollbackLength (= totalLines - screenLines)
    // Scrolled up by N: absolute = scrollbackLength - N
    const relativeOffset = altScreen ? 0 : s.getViewportOffset()
    return {
      viewportTop: scrollbackLength - relativeOffset,
      totalRows: scrollbackLength + s.rows,
      screenRows: s.rows,
      viewportOffset: scrollbackLength - relativeOffset,
      totalLines: scrollbackLength + s.rows,
      screenLines: s.rows,
    }
  }

  function scrollViewport(delta: number): void {
    ensureScreen().scrollViewport(delta)
  }

  const capabilities: TerminalCapabilities = {
    name: "vterm",
    version: vtermEngineIdentity().version,

    // Genuinely implemented: parses RGB values, stores on cells, resolves palette
    truecolor: true,

    // Protocol-level support: full push/pop/query state machine (CSI > u / < u / ? u).
    // Flags are stored and queryable. The shared legacy key encoder is mode-blind;
    // mode-aware host key encoding is separate from this protocol readback.
    kittyKeyboard: true,

    // Parses APC G sequences but stores and renders no image data, so the default
    // screen refuses graphics queries: this backend cannot show kitty graphics.
    // A capable embedder opts in through the viewport adapter's declared
    // kittyGraphicsImages capability instead.
    kittyGraphics: false,

    // Parses sixel DCS sequences and preserves raw data via getSixelImages().
    // A host (GUI renderer, test harness) can consume the stored data. No pixel
    // decoding is done — that's the host's job. DA1 reports attribute 4 (sixel)
    // so applications that check before sending sixel data will proceed correctly.
    sixel: true,

    // Genuinely implemented: stores URL on cell attributes via OSC 8
    osc8Hyperlinks: true,

    // Stores prompt/command/output start markers from OSC 133/633.
    semanticPrompts: true,

    unicode: "15.1",

    // Genuinely implemented: full reflow algorithm with soft-wrap tracking on resize
    reflow: true,

    extensions: new Set([
      "adapter-sources",

      "mouse-encoding",
      "paste-encoding",
      "hyperlinks", // Parsed per-cell OSC 8 URI metadata
      "osc-metadata", // Exact cwd URI and copied notification payloads
      "semantic-marks", // Copied start markers, without invented zone boundaries
      "sixel-storage", // Raw payload and DCS start position, not raster rendering
      "osc52", // Clipboard read/write via OSC 52
      "osc7", // CWD reporting via OSC 7
      "osc9", // Desktop notifications via OSC 9
      "osc4", // Palette set/query (xterm dynamic colors)
      "osc5", // Special color set/query (bold/ul/blink/reverse/italic)
      "osc10", // Default foreground set/query
      "osc11", // Default background set/query
      "osc12", // Cursor color set/query
      "osc17", // Selection background set/query
      "osc19", // Selection foreground set/query
      "osc21", // Kitty key=value color protocol
      "osc104", // Palette reset
      "osc105", // Special color reset
      "osc110", // Reset default fg
      "osc111", // Reset default bg
      "osc112", // Reset cursor color
      "osc117", // Reset selection bg
      "osc119", // Reset selection fg
    ]),
  }

  const backend: TerminalBackend &
    HyperlinkExtension &
    OscMetadataExtension &
    SemanticMarkExtension &
    SixelStorageExtension &
    AdapterSourcesExtension &
    MouseEncodingExtension &
    PasteEncodingExtension = {
    getAdapterSources: () => adapterDeclaration.sources,
    name: "vterm",
    // Present only when the engine hands its OSC 52 sets over; an older vterm.js has no write witness (#38825).
    ...(engineHandsClipboardWrites() && {
      getClipboardState: () => ({ writes: clipboardWrites.map((write) => ({ ...write })) }),
    }),
    init,
    destroy,
    feed,
    resize,
    reset,
    getText,
    getTextRange,
    getCell,
    getHyperlinkAt(row, col) {
      return getCell(row, col).hyperlink
    },
    getLine,
    getLines,
    getRow: getLine,
    getRows: getLines,
    getCursor,
    getMode,
    getTitle,
    getIconLabel,
    getCwd,
    getNotifications,
    getOsc777Payloads,
    getSemanticMarks,
    getSixelImages,
    getScrollback,
    scrollViewport,
    encodeKey: encodeKeyToAnsi,
    encodePaste(text) {
      return ensureScreen().encodePaste(text)
    },
    encodeMouse(event) {
      if (!capabilities.extensions.has("mouse-encoding")) throw new Error("vterm.js as shipped encodes no mouse report")
      const modes = ensureScreen().signals.modes$.get()
      const tracking = modes.mouseTrackingMode
      if (tracking !== 0 && tracking !== 9 && tracking !== 1000 && tracking !== 1002 && tracking !== 1003) {
        throw new Error(`mouse encoding unavailable: tracking mode ${tracking}`)
      }
      const encoding: MouseEncodingState["encoding"] = modes.pixelMouse
        ? "sgr-pixel"
        : modes.sgrMouse
          ? "sgr"
          : modes.urxvtMouse
            ? "urxvt"
            : modes.utf8Mouse
              ? "utf8"
              : "legacy"
      return encodeMouseReport(event, { tracking, encoding })
    },
    capabilities,
  }

  // Eagerly init if opts provided
  if (opts) {
    backend.init({
      cols: opts.cols ?? DEFAULT_COLS,
      rows: opts.rows ?? DEFAULT_ROWS,
      scrollbackLimit: opts.scrollbackLimit,
      pixelGeometry: opts.pixelGeometry,
    })
  }

  return backend
}
