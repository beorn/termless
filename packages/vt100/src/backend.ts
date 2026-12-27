/**
 * Pure TypeScript VT100 backend for termless.
 *
 * Wraps the internal screen emulator to implement the TerminalBackend interface.
 * Zero external dependencies — all VT100/ANSI parsing is done in pure TypeScript,
 * inspired by the Rust vt100 crate's design.
 */

import { adapterDeclaration } from "./adapter-sources.ts"
import { createVt100Screen as createScreen, type ScreenCell, type Vt100Screen as Screen } from "vt100.js"
import type {
  AdapterSourcesExtension,
  OscMetadataExtension,
  PasteEncodingExtension,
  TerminalBackend,
  TerminalOptions,
  Cell,
  Cursor,
  TerminalMode,
  ScrollbackState,
  TerminalCapabilities,
} from "../../../src/terminal/types.ts"
import { encodeKeyToAnsi } from "../../../src/terminal/key-encoding.ts"
import { refuseAsShipped } from "../../../src/terminal/types.ts"

// ═══════════════════════════════════════════════════════
// Backend factory
// ═══════════════════════════════════════════════════════

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24

/**
 * Create a pure TypeScript VT100 backend for termless.
 *
 * This is a lightweight, zero-dependency terminal emulator inspired by
 * the Rust vt100 crate. It parses ANSI/VT100 escape sequences and
 * maintains an in-memory screen representation with per-cell attributes.
 *
 * Supports: monochrome SGR (bold, underline, blink, reverse),
 * cursor movement, erase commands, scroll regions, DA1/DSR responses,
 * and DEC character sets. No color, hidden text, or wide chars — use
 * vterm.js for those.
 */
export function createVt100Backend(
  opts?: Partial<TerminalOptions>,
  // oxlint-disable-next-line typescript/no-deprecated -- This registered adapter retains the TerminalBackend lifecycle until unterm phase A4.
): TerminalBackend & AdapterSourcesExtension & PasteEncodingExtension & OscMetadataExtension {
  refuseAsShipped("vt100", opts)
  let screen: Screen | null = null

  function ensureScreen(): Screen {
    if (!screen) throw new Error("vt100 backend not initialized — call init() first")
    return screen
  }

  function init(options: TerminalOptions): void {
    refuseAsShipped("vt100", options)
    screen = createScreen({
      cols: options.cols,
      rows: options.rows,
      scrollbackLimit: options.scrollbackLimit ?? 1000,
      onResponse: (data: string) => {
        if (backend.onResponse) {
          backend.onResponse(new TextEncoder().encode(data))
        }
      },
    })
  }

  // Eagerly init if opts provided
  if (opts) {
    init({
      cols: opts.cols ?? DEFAULT_COLS,
      rows: opts.rows ?? DEFAULT_ROWS,
      scrollbackLimit: opts.scrollbackLimit,
    })
  }

  function destroy(): void {
    screen = null
  }

  function feed(data: Uint8Array): void {
    ensureScreen().process(data)
  }

  function resize(cols: number, rows: number): void {
    ensureScreen().resize(cols, rows)
  }

  function reset(): void {
    ensureScreen().reset()
  }

  function emptyCell(): Cell {
    return {
      char: "",
      fg: null,
      bg: null,
      bold: false,
      dim: null,
      italic: null,
      underline: false,
      underlineColor: null,
      strikethrough: null,
      inverse: false,
      blink: false,
      overline: null,
      hidden: false,
      wide: false,
      continuation: false,
      hyperlink: null,
    }
  }

  function convertCell(sc: ScreenCell): Cell {
    return {
      char: sc.char,
      fg: sc.fg,
      bg: sc.bg,
      bold: sc.bold,
      dim: null,
      italic: null,
      underline: sc.underline ? "single" : false,
      underlineColor: null,
      strikethrough: null,
      inverse: sc.inverse,
      blink: sc.blink,
      overline: null,
      hidden: sc.hidden,
      wide: false,
      continuation: false,
      hyperlink: null,
    }
  }

  function absoluteLine(row: number): ScreenCell[] | undefined {
    const s = ensureScreen()
    const scrollbackLength = s.getScrollbackLength()
    if (row < 0 || row >= scrollbackLength + s.rows) return undefined
    return row < scrollbackLength ? s.getScrollbackLine(row) : s.getLine(row - scrollbackLength)
  }

  function getText(): string {
    const s = ensureScreen()
    const lines: string[] = []
    for (let row = 0; row < s.getScrollbackLength() + s.rows; row++) {
      lines.push(
        getLine(row)
          .map((cell) => cell.char || " ")
          .join("")
          .replace(/\s+$/, ""),
      )
    }
    return lines.join("\n")
  }

  function getTextRange(startRow: number, startCol: number, endRow: number, endCol: number): string {
    const parts: string[] = []
    for (let row = startRow; row <= endRow; row++) {
      const cells = getLine(row)
      if (cells.length === 0) continue
      const start = row === startRow ? startCol : 0
      const end = row === endRow ? endCol : cells.length
      parts.push(
        cells
          .slice(start, end)
          .map((cell) => cell.char || " ")
          .join("")
          .replace(/\s+$/, ""),
      )
    }
    return parts.join("\n")
  }

  function getCell(row: number, col: number): Cell {
    return getLine(row)[col] ?? emptyCell()
  }

  function getLine(row: number): Cell[] {
    const cells = absoluteLine(row)
    if (!cells) {
      const s = ensureScreen()
      return Array.from({ length: s.cols }, () => emptyCell())
    }
    return cells.map(convertCell)
  }

  function getLines(): Cell[][] {
    const result: Cell[][] = []
    const totalRows = ensureScreen().getScrollbackLength() + ensureScreen().rows
    for (let row = 0; row < totalRows; row++) {
      result.push(getLine(row))
    }
    return result
  }

  function getCursor(): Cursor {
    const s = ensureScreen()
    const pos = s.getCursorPosition()
    return {
      col: pos.x,
      row: pos.y,
      x: pos.x,
      y: pos.y,
      visible: s.getCursorVisible(),
      style: null, // vt100.js keeps no cursor-style state; null reports it unknown, not "block".
    }
  }

  function getMode(mode: TerminalMode): boolean | null {
    return ensureScreen().getMode(mode)
  }

  function getTitle(): string {
    return ensureScreen().getTitle()
  }

  function getScrollback(): ScrollbackState {
    const s = ensureScreen()
    const scrollbackLength = s.getScrollbackLength()
    // Convert relative offset (lines from bottom) to absolute viewport top row.
    // At bottom (relativeOffset=0): absolute = scrollbackLength (= totalLines - screenLines)
    // Scrolled up by N: absolute = scrollbackLength - N
    const relativeOffset = s.getViewportOffset()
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
    name: "vt100",
    version: "0.17.1",
    truecolor: false,
    kittyKeyboard: false,
    kittyGraphics: false,
    sixel: false,
    osc8Hyperlinks: false,
    semanticPrompts: false,
    unicode: "1.0",
    reflow: false,
    hostHistory: { available: false, reason: "a DEC terminal keeps no lines that scroll off the top" },
    extensions: new Set(["adapter-sources", "paste-encoding", "osc-metadata"]),
  }

  // oxlint-disable-next-line typescript/no-deprecated -- This registered adapter retains the TerminalBackend lifecycle until unterm phase A4.
  const backend: TerminalBackend & AdapterSourcesExtension & PasteEncodingExtension & OscMetadataExtension = {
    getAdapterSources: () => adapterDeclaration.sources,
    name: "vt100",
    init,
    destroy,
    feed,
    resize,
    reset,
    getText,
    getTextRange,
    getCell,
    nativeCellKeys(row, col) {
      const cell = absoluteLine(row)?.[col]
      if (!cell) throw new Error(`vt100 native cell (${row}, ${col}) is unavailable`)
      return Object.keys(cell)
    },
    getLine,
    getLines,
    getRow: getLine,
    getRows: getLines,
    getCursor,
    getMode,
    getTitle,
    getUnhandledSequences: () => ensureScreen().getUnhandledSequences(),
    getScrollback,
    scrollViewport,
    encodeKey: encodeKeyToAnsi,
    encodePaste(text) {
      return ensureScreen().encodePaste(text)
    },
    capabilities,
  }

  return backend
}
