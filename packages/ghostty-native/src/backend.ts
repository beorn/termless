import { adapterDeclaration } from "./adapter-sources.ts"
/**
 * Native Ghostty backend for termless.
 *
 * Wraps Ghostty's VT Zig module via napigen N-API bindings.
 * Same terminal emulation as Ghostty,
 * but running natively (no WASM overhead).
 *
 * The prebuilt target is Linux x64 glibc.
 */

import type {
  AdapterSourcesExtension,
  TerminalBackend,
  TerminalOptions,
  Cell,
  Cursor,
  CursorStyle,
  TerminalMode,
  ScrollbackState,
  TerminalCapabilities,
  Color,
  DefaultColorsExtension,
  HyperlinkExtension,
  OscMetadataExtension,
  PasteEncodingExtension,
  KeyDescriptor,
  KeyEncodingExtension,
  SemanticMark,
  SemanticMarkExtension,
  CellSemanticType,
  CellSemanticTypeExtension,
  MouseEvent,
  MouseEncodingExtension,
  MouseShapeExtension,
} from "../../../src/terminal/types.ts"
import { declaredPixelGeometry } from "../../../src/terminal/types.ts"
import { loadNativeAddon } from "../../../src/load-native.ts"

// ═══════════════════════════════════════════════════════
// Native module types (from Zig napigen)
// ═══════════════════════════════════════════════════════

// Opaque pointer — napigen wraps this as a JS object
type NativeTerminalHandle = Record<string, never>
type ClipboardState = {
  writes: { selector: string; payload: string }[]
  pasteSelector?: string
}

interface NativeCell {
  text: string
  fg_r: number // -1 = default
  fg_g: number
  fg_b: number
  bg_r: number
  bg_g: number
  bg_b: number
  ul_r: number
  ul_g: number
  ul_b: number
  bold: boolean
  faint: boolean
  italic: boolean
  underline: number // 0=none, 1=single, 2=double, 3=curly, 4=dotted, 5=dashed
  strikethrough: boolean
  inverse: boolean
  hidden: boolean
  blink: boolean
  wide: number // 0=narrow, 1=wide, 2=spacer_tail
  hyperlink: string | null
  overline: boolean
}

interface NativeCursor {
  x: number
  y: number
  visible: boolean
  style: number // 0=bar, 1=block, 2=underline, 3=block_hollow
}

interface NativeScrollback {
  viewport_offset: number
  total_lines: number
  screen_lines: number
}

interface NativeColors {
  fg_r: number
  fg_g: number
  fg_b: number
  bg_r: number
  bg_g: number
  bg_b: number
  cursor_r: number
  cursor_g: number
  cursor_b: number
}

interface NativeModule {
  createTerminal(cols: number, rows: number, maxScrollback: number): NativeTerminalHandle
  createAsShipped?(cols: number, rows: number, maxScrollback: number | null): NativeTerminalHandle
  destroyTerminal(handle: NativeTerminalHandle): void
  feed(handle: NativeTerminalHandle, data: Uint8Array): void
  encodePaste(handle: NativeTerminalHandle, data: Uint8Array): Uint8Array
  encodeKey(
    handle: NativeTerminalHandle,
    action: "press" | "release",
    keyTag: string,
    utf8: string,
    unshiftedCodepoint: number,
    shift: boolean,
    ctrl: boolean,
    alt: boolean,
    superMod: boolean,
  ): Uint8Array
  encodeMouse?(
    handle: NativeTerminalHandle,
    input: Omit<MouseEvent, "pixel" | "shift" | "ctrl" | "alt"> & {
      pixelX: number | null
      pixelY: number | null
      shift: boolean
      ctrl: boolean
      alt: boolean
    },
  ): Uint8Array
  setPixelGeometry?(handle: NativeTerminalHandle, width: number, height: number): void
  resize(handle: NativeTerminalHandle, cols: number, rows: number): void
  reset(handle: NativeTerminalHandle): void
  getText(handle: NativeTerminalHandle): string
  getTextRange(handle: NativeTerminalHandle, startRow: number, startCol: number, endRow: number, endCol: number): string
  getCell(handle: NativeTerminalHandle, row: number, col: number): NativeCell
  getLine(handle: NativeTerminalHandle, row: number): NativeCell[]
  getLines(handle: NativeTerminalHandle): NativeCell[][]
  getCursor(handle: NativeTerminalHandle): NativeCursor
  getMode(handle: NativeTerminalHandle, mode: string): boolean | null
  getTitle(handle: NativeTerminalHandle): string
  getCwd(handle: NativeTerminalHandle): string | null
  getMouseShape(handle: NativeTerminalHandle): string
  getSemanticMarks(handle: NativeTerminalHandle): SemanticMark[]
  getCellSemanticType(handle: NativeTerminalHandle, row: number, col: number): CellSemanticType
  getClipboardState(handle: NativeTerminalHandle): ClipboardState
  getKittyGraphics(): boolean
  /** The engine-emitted OSC 9;4 report; reported false before the first, value -1 when the engine stored none. */
  getProgress(handle: NativeTerminalHandle): { reported: boolean; state: number; value: number }
  /** Every engine-emitted OSC 9/777 toast since createTerminal, in order; OSC 9's title is "". */
  getToasts(handle: NativeTerminalHandle): { title: string; body: string }[]
  getUnhandledSequences?(handle: NativeTerminalHandle): { kind: "osc" | "csi"; code: string }[]
  getEngineEvents?(handle: NativeTerminalHandle): { name: string; count: number }[]
  getScrollback(handle: NativeTerminalHandle): NativeScrollback
  scrollViewport(handle: NativeTerminalHandle, delta: number): void
  getDefaultColors(handle: NativeTerminalHandle): NativeColors
  /** Whether the engine has written reply bytes not yet read. Absent on addons built before the reply handler. */
  hasResponse?(handle: NativeTerminalHandle): boolean
  /** Every pending reply byte in stream order (DECRQM, DSR 5/6, kitty keyboard query, CSI 18 t), or null. */
  readResponse?(handle: NativeTerminalHandle): string | null
}

// ═══════════════════════════════════════════════════════
// Native module loading
// ═══════════════════════════════════════════════════════

let nativeModule: NativeModule | null = null

export function loadGhosttyNative(): NativeModule {
  if (nativeModule) return nativeModule
  try {
    nativeModule = loadNativeAddon<NativeModule>({
      callerUrl: import.meta.url,
      packageName: "@termless/ghostty-native",
      candidates: ["../termless-ghostty-native.node", "../native/zig-out/lib/termless-ghostty-native.node"],
      prebuiltScope: "linux-x64-glibc only",
    })
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `${detail}\n\n` +
        `Build it first from a full Termless source checkout:\n` +
        `  cd packages/ghostty-native && bash build/build.sh\n` +
        `Published packages omit build sources; use the portable @termless/ghostty backend as an alternative.`,
      { cause },
    )
  }
  return nativeModule
}

/**
 * Whether the Ghostty native `.node` module is present and loadable WITHOUT
 * throwing. Lets optional-native-dependent tests skip-with-loud-note when it is
 * unbuilt (e.g. a CI lane on Zig < 0.15.2) instead of hard-failing on absence —
 * the deliberate, announced inverse of a silent swallow.
 */
export function isGhosttyNativeAvailable(): boolean {
  try {
    loadGhosttyNative()
    return true
  } catch {
    return false
  }
}

// ═══════════════════════════════════════════════════════
// Cell conversion
// ═══════════════════════════════════════════════════════

const UNDERLINE_MAP: Record<number, Cell["underline"]> = {
  0: false,
  1: "single",
  2: "double",
  3: "curly",
  4: "dotted",
  5: "dashed",
}

const CURSOR_STYLE_MAP: Record<number, CursorStyle> = {
  0: "beam",
  1: "block",
  2: "underline",
  3: "block", // block_hollow maps to block
}

function readColor(r: number, g: number, b: number): Color | null {
  if (r === -1 && g === -1 && b === -1) return null
  if (![r, g, b].every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)) {
    throw new Error("ghostty-native color must be RGB or all -1; rebuild the native addon")
  }
  return { r, g, b }
}

function convertNativeCell(nc: NativeCell): Cell {
  if (nc.hyperlink !== null && typeof nc.hyperlink !== "string") {
    throw new Error("ghostty-native cell hyperlink must be a string or null; rebuild the native addon")
  }
  return {
    char: nc.text,
    fg: nc.fg_r >= 0 ? ({ r: nc.fg_r, g: nc.fg_g, b: nc.fg_b } as Color) : null,
    bg: nc.bg_r >= 0 ? ({ r: nc.bg_r, g: nc.bg_g, b: nc.bg_b } as Color) : null,
    bold: nc.bold,
    dim: nc.faint,
    italic: nc.italic,
    underline: UNDERLINE_MAP[nc.underline] ?? false,
    underlineColor: readColor(nc.ul_r, nc.ul_g, nc.ul_b),
    strikethrough: nc.strikethrough,
    inverse: nc.inverse,
    blink: nc.blink,
    overline: nc.overline,
    hidden: nc.hidden,
    wide: nc.wide === 1,
    continuation: nc.wide === 2, // spacer_tail
    hyperlink: nc.hyperlink,
  }
}

// ═══════════════════════════════════════════════════════
// Backend factory
// ═══════════════════════════════════════════════════════

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24

const nativeKeyTags: Record<string, string> = {
  ArrowUp: "arrow_up",
  ArrowDown: "arrow_down",
  ArrowLeft: "arrow_left",
  ArrowRight: "arrow_right",
  Home: "home",
  End: "end",
  PageUp: "page_up",
  PageDown: "page_down",
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Escape: "escape",
  Space: "space",
  Control: "control_left",
  Shift: "shift_left",
  Alt: "alt_left",
  Meta: "meta_left",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `f${i + 1}`])),
}

/**
 * Create a native Ghostty backend for termless.
 *
 * Uses libghostty-vt (Ghostty's VT parser compiled natively via Zig)
 * for headless terminal emulation. Same VT processing as the Ghostty
 * terminal emulator, but running as a native N-API module.
 *
 * Requires the native module to be built first. See README.md for
 * build instructions.
 */
export function createGhosttyNativeBackend(
  opts?: Partial<TerminalOptions>,
): TerminalBackend &
  PasteEncodingExtension &
  KeyEncodingExtension &
  MouseEncodingExtension &
  HyperlinkExtension &
  DefaultColorsExtension &
  AdapterSourcesExtension &
  SemanticMarkExtension &
  CellSemanticTypeExtension &
  MouseShapeExtension & { getClipboardState(): ClipboardState } & Pick<
    Required<OscMetadataExtension>,
    "getCwd" | "getProgress" | "getToasts" | "getUnhandledSequences" | "getEngineEvents"
  > {
  let asShipped = opts?.asShipped ?? false
  let handle: NativeTerminalHandle | null = null

  function ensureHandle(): NativeTerminalHandle {
    if (!handle) throw new Error("ghostty-native backend not initialized — call init() first")
    return handle
  }

  function init(options: TerminalOptions): void {
    const shipped = options.asShipped ?? asShipped
    const geometry = declaredPixelGeometry("ghostty-native", options)
    const native = loadGhosttyNative()
    const setPixelGeometry = native.setPixelGeometry
    if (geometry && !setPixelGeometry) {
      throw new Error(
        "The loaded Ghostty native addon predates pixel geometry; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    let nextHandle: NativeTerminalHandle
    if (shipped) {
      if (!native.createAsShipped) {
        throw new Error(
          "This Ghostty addon predates asShipped. Rebuild it with bash packages/ghostty-native/build/build.sh",
        )
      }
      nextHandle = native.createAsShipped(options.cols, options.rows, options.scrollbackLimit ?? null)
    } else {
      nextHandle = native.createTerminal(options.cols, options.rows, options.scrollbackLimit ?? 1000)
    }
    try {
      if (geometry && setPixelGeometry) setPixelGeometry(nextHandle, geometry.cellWidth, geometry.cellHeight)
    } catch (error) {
      native.destroyTerminal(nextHandle)
      throw error
    }
    if (handle) native.destroyTerminal(handle)
    handle = nextHandle
    asShipped = shipped
  }

  if (opts) {
    init({
      cols: opts.cols ?? DEFAULT_COLS,
      rows: opts.rows ?? DEFAULT_ROWS,
      scrollbackLimit: opts.scrollbackLimit,
      pixelGeometry: opts.pixelGeometry,
    })
  }

  function destroy(): void {
    if (handle) {
      const native = loadGhosttyNative()
      native.destroyTerminal(handle)
      handle = null
    }
  }

  function feed(data: Uint8Array): void {
    const native = loadGhosttyNative()
    const h = ensureHandle()
    native.feed(h, data)

    // Forward the replies the engine wrote while parsing this chunk. The addon's stream handler
    // buffers them (native/src/main.zig ResponseHandler); this adapter never makes an answer itself.
    if (backend.onResponse && native.hasResponse && native.readResponse) {
      while (native.hasResponse(h)) {
        const response = native.readResponse(h)
        if (response) {
          backend.onResponse(new TextEncoder().encode(response))
        }
      }
    }
  }

  function encodeKey(key: KeyDescriptor): Uint8Array {
    const handle = ensureHandle(),
      native = loadGhosttyNative()
    if (typeof native.encodeKey !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates encodeKey; rebuild from a full Termless source checkout:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    const scalars = [...key.key]
    if (
      !scalars.length ||
      scalars.some((c) => {
        const cp = c.codePointAt(0)
        return cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)
      })
    ) {
      throw new Error("Ghostty key encoding requires valid Unicode scalar text or a named key")
    }
    const named = Object.hasOwn(nativeKeyTags, key.key) ? nativeKeyTags[key.key] : undefined
    let utf8 = "",
      codepoint = 0
    if (named === undefined || key.key === "Space") {
      utf8 = key.key === "Space" ? " " : key.key
      if (scalars.length === 1 || key.key === "Space") {
        const scalar = utf8.codePointAt(0)
        if (scalar === undefined) throw new Error("Ghostty key encoding requires a Unicode scalar")
        codepoint = scalar
        if (codepoint >= 65 && codepoint <= 90) codepoint += 32
      } else if (key.shift || key.ctrl || key.alt || key.super) {
        throw new Error("Ghostty modified multi-scalar key text needs an unambiguous event")
      }
    }
    // unidentified is the specified public tag for text without an explicit named physical key.
    return new Uint8Array(
      native.encodeKey(
        handle,
        key.action ?? "press",
        named === undefined ? "unidentified" : named,
        utf8,
        codepoint,
        !!key.shift,
        !!key.ctrl,
        !!key.alt,
        !!key.super,
      ),
    )
  }

  function encodePaste(text: string): Uint8Array {
    const h = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.encodePaste !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates encodePaste; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.encodePaste(h, new TextEncoder().encode(text))
  }

  function encodeMouse(event: MouseEvent): Uint8Array | null {
    const native = loadGhosttyNative()
    if (typeof native.encodeMouse !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates encodeMouse; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    const bytes = native.encodeMouse(ensureHandle(), {
      x: event.x,
      y: event.y,
      action: event.action,
      button: event.button,
      pixelX: event.pixel?.x ?? null,
      pixelY: event.pixel?.y ?? null,
      shift: !!event.shift,
      ctrl: !!event.ctrl,
      alt: !!event.alt,
    })
    return bytes.length > 0 ? new Uint8Array(bytes) : null
  }

  function resize(newCols: number, newRows: number): void {
    const native = loadGhosttyNative()
    native.resize(ensureHandle(), newCols, newRows)
  }

  function reset(): void {
    const native = loadGhosttyNative()
    native.reset(ensureHandle())
  }

  function getText(): string {
    const native = loadGhosttyNative()
    return native.getText(ensureHandle())
  }

  function getTextRange(startRow: number, startCol: number, endRow: number, endCol: number): string {
    const native = loadGhosttyNative()
    return native.getTextRange(ensureHandle(), startRow, startCol, endRow, endCol)
  }

  function getCell(row: number, col: number): Cell {
    const native = loadGhosttyNative()
    return convertNativeCell(native.getCell(ensureHandle(), row, col))
  }

  function getLine(row: number): Cell[] {
    const native = loadGhosttyNative()
    return native.getLine(ensureHandle(), row).map(convertNativeCell)
  }

  function getLines(): Cell[][] {
    const native = loadGhosttyNative()
    return native.getLines(ensureHandle()).map((row) => row.map(convertNativeCell))
  }

  function getHyperlinkAt(row: number, col: number): string | null {
    return getCell(row, col).hyperlink
  }

  function getDefaultColors(): ReturnType<DefaultColorsExtension["getDefaultColors"]> {
    const colors = loadGhosttyNative().getDefaultColors(ensureHandle())
    return {
      fg: readColor(colors.fg_r, colors.fg_g, colors.fg_b),
      bg: readColor(colors.bg_r, colors.bg_g, colors.bg_b),
      cursor: readColor(colors.cursor_r, colors.cursor_g, colors.cursor_b),
    }
  }

  function getCursor(): Cursor {
    const native = loadGhosttyNative()
    const nc = native.getCursor(ensureHandle())
    return {
      col: nc.x,
      row: nc.y,
      x: nc.x,
      y: nc.y,
      visible: nc.visible,
      style: CURSOR_STYLE_MAP[nc.style] ?? "block",
    }
  }

  function getMode(mode: TerminalMode): boolean | null {
    const native = loadGhosttyNative()
    return native.getMode(ensureHandle(), mode)
  }

  function getTitle(): string {
    const native = loadGhosttyNative()
    return native.getTitle(ensureHandle())
  }

  function getScrollback(): ScrollbackState {
    const native = loadGhosttyNative()
    const ns = native.getScrollback(ensureHandle())
    const viewportTop = ns.total_lines - ns.screen_lines - ns.viewport_offset
    return {
      viewportTop,
      totalRows: ns.total_lines,
      screenRows: ns.screen_lines,
      viewportOffset: viewportTop,
      totalLines: ns.total_lines,
      screenLines: ns.screen_lines,
    }
  }

  function scrollViewport(delta: number): void {
    const native = loadGhosttyNative()
    native.scrollViewport(ensureHandle(), delta)
  }

  const capabilities: TerminalCapabilities = {
    name: "ghostty-native",
    version: "1.1.0",
    truecolor: true,
    kittyKeyboard: true,
    // Read the option compiled into this addon, rather than inferring it from the application.
    get kittyGraphics() {
      const native = loadGhosttyNative()
      if (typeof native.getKittyGraphics !== "function") {
        throw new Error(
          "The loaded Ghostty native addon predates getKittyGraphics; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
        )
      }
      return native.getKittyGraphics()
    },
    sixel: false,
    osc8Hyperlinks: true,
    semanticPrompts: true,
    unicode: "15.1",
    reflow: true,
    // osc-metadata carries native cwd, OSC 9;4 and parsed-toast readers; no raw OSC 9/777 payloads.
    extensions: new Set([
      "adapter-sources",
      "hyperlinks",
      "default-colors",
      "osc-metadata",
      "paste-encoding",
      "key-encoding",
      "semantic-marks",
      "semantic-command-end",
      "semantic-cells",
      "mouse-shape",
      "mouse-encoding",
    ]),
  }

  function getCwd(): string | null {
    const currentHandle = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.getCwd !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getCwd; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getCwd(currentHandle)
  }

  function getMouseShape(): string {
    const currentHandle = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.getMouseShape !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getMouseShape; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    // Ghostty's enum spells W3C hyphens as Zig identifier underscores; aliases already resolve in the engine.
    return native.getMouseShape(currentHandle).replaceAll("_", "-")
  }

  function getSemanticMarks(): readonly SemanticMark[] {
    const currentHandle = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.getSemanticMarks !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getSemanticMarks; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getSemanticMarks(currentHandle)
  }

  function getCellSemanticType(row: number, col: number): CellSemanticType {
    const currentHandle = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.getCellSemanticType !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getCellSemanticType; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    if (
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      row < 0 ||
      col < 0 ||
      row > 0xffffffff ||
      col > 0xffffffff
    ) {
      throw new RangeError("Semantic cell coordinates must be nonnegative integers")
    }
    return native.getCellSemanticType(currentHandle, row, col)
  }

  function getClipboardState(): ClipboardState {
    const currentHandle = ensureHandle()
    const native = loadGhosttyNative()
    if (typeof native.getClipboardState !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getClipboardState; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getClipboardState(currentHandle)
  }

  function getProgress(): { state: number; value: number | null } | null {
    const native = loadGhosttyNative()
    if (typeof native.getProgress !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getProgress; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    const report = native.getProgress(ensureHandle())
    if (!report.reported) return null
    return { state: report.state, value: report.value < 0 ? null : report.value }
  }

  function getToasts(): { title: string | null; body: string }[] {
    const native = loadGhosttyNative()
    if (typeof native.getToasts !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getToasts; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getToasts(ensureHandle()).map((toast) => ({ title: toast.title, body: toast.body }))
  }

  function getUnhandledSequences(): { readonly kind: "osc" | "csi"; readonly code: string }[] {
    const native = loadGhosttyNative()
    if (typeof native.getUnhandledSequences !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getUnhandledSequences; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getUnhandledSequences(ensureHandle()).map(({ kind, code }) => ({ kind, code }))
  }

  function getEngineEvents(): { readonly name: string; readonly count: number }[] {
    const native = loadGhosttyNative()
    if (typeof native.getEngineEvents !== "function") {
      throw new Error(
        "The loaded Ghostty native addon predates getEngineEvents; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
      )
    }
    return native.getEngineEvents(ensureHandle()).map(({ name, count }) => ({ name, count }))
  }

  const backend: TerminalBackend &
    PasteEncodingExtension &
    KeyEncodingExtension &
    MouseEncodingExtension &
    HyperlinkExtension &
    DefaultColorsExtension &
    AdapterSourcesExtension &
    SemanticMarkExtension &
    CellSemanticTypeExtension &
    MouseShapeExtension & { getClipboardState(): ClipboardState } & Pick<
      Required<OscMetadataExtension>,
      "getCwd" | "getProgress" | "getToasts" | "getUnhandledSequences" | "getEngineEvents"
    > = {
    getAdapterSources: () => adapterDeclaration.sources,
    name: "ghostty-native",
    init,
    destroy,
    feed,
    encodePaste,
    encodeMouse,
    resize,
    reset,
    getText,
    getTextRange,
    getCell,
    getHyperlinkAt,
    getDefaultColors,
    getLine,
    getLines,
    getRow: getLine,
    getRows: getLines,
    getCursor,
    getMode,
    getTitle,
    getCwd,
    getMouseShape,
    getSemanticMarks,
    getCellSemanticType,
    getClipboardState,
    getProgress,
    getToasts,
    getUnhandledSequences,
    getEngineEvents,
    getScrollback,
    scrollViewport,
    encodeKey,
    capabilities,
  }

  return backend
}
