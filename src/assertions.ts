/**
 * Pure assertion functions for terminal testing.
 *
 * These are test-runner-agnostic: they return { pass, message } objects
 * that any matcher wrapper (vitest, jest, bun:test, node:test) can use.
 *
 * Three categories match the composable API:
 *   - Region assertions: operate on Region (getText, getLines, containsText)
 *   - Cell assertions: operate on CellView (bold, italic, fg, bg, etc.)
 *   - Terminal assertions: operate on Terminal (cursor, modes, scrollback)
 */

import type {
  CellView,
  CursorStyle,
  RawOutput,
  Region,
  Color,
  TerminalMode,
  Terminal,
  UnderlineStyle,
} from "./terminal/types.ts"

// ═══════════════════════════════════════════════════════
// Result Type
// ═══════════════════════════════════════════════════════

export interface AssertionResult {
  pass: boolean
  message: string
  expected?: unknown
  actual?: unknown
}

// ═══════════════════════════════════════════════════════
// Type Guards
// ═══════════════════════════════════════════════════════

export function isRegionView(value: unknown): value is Region {
  return (
    value !== null &&
    typeof value === "object" &&
    "containsText" in value &&
    typeof (value as Record<string, unknown>).containsText === "function"
  )
}

export function isOutputView(value: unknown): value is RawOutput {
  return (
    value !== null &&
    typeof value === "object" &&
    "containsOutput" in value &&
    typeof (value as Record<string, unknown>).containsOutput === "function" &&
    "getText" in value &&
    typeof (value as Record<string, unknown>).getText === "function"
  )
}

export function isCellView(value: unknown): value is CellView {
  return (
    value !== null && typeof value === "object" && "bold" in value && "fg" in value && "row" in value && "col" in value
  )
}

export function isTerminalReadable(value: unknown): value is Terminal {
  if (value === null || value === undefined) return false
  // Accept both objects and functions — Proxy-based wrappers (silvery Term)
  // use a function target for callability, so typeof returns "function"
  if (typeof value !== "object" && typeof value !== "function") return false
  return "getCell" in value && "getCursor" in value && "getMode" in value
}

// ═══════════════════════════════════════════════════════
// Type Assertions (throw on wrong type)
// ═══════════════════════════════════════════════════════

export function assertRegionView(value: unknown, matcherName: string): asserts value is Region {
  if (isRegionView(value)) return
  if (isTerminalReadable(value)) {
    throw new Error(
      `${matcherName} requires a region. Use term.screen, term.buffer, or term.scrollback. ` +
        `Example: expect(term.screen).${matcherName}(...)`,
    )
  }
  throw new Error(
    `${matcherName} requires a Region (an object with containsText, getText, getLines). ` + `Got ${typeof value}.`,
  )
}

export function assertCellView(value: unknown, matcherName: string): asserts value is CellView {
  if (isCellView(value)) return
  throw new Error(
    `${matcherName} expects a CellView. Use term.cell(row, col). ` +
      `Example: expect(term.cell(0, 0)).${matcherName}()`,
  )
}

export function assertOutputView(value: unknown, matcherName: string): asserts value is RawOutput {
  if (isOutputView(value)) return
  if (isTerminalReadable(value)) {
    throw new Error(
      `${matcherName} requires raw output. Use term.output. Example: expect(term.output).${matcherName}(...)`,
    )
  }
  throw new Error(
    `${matcherName} requires an RawOutput (an object with containsOutput and getText). ` + `Got ${typeof value}.`,
  )
}

export function assertTerminalReadable(value: unknown, matcherName: string): asserts value is Terminal {
  if (isTerminalReadable(value)) return
  throw new Error(
    `${matcherName} expects a Terminal, got ${typeof value}. ` +
      `Pass an object with getCell(), getCursor(), and getMode() methods.`,
  )
}

// ═══════════════════════════════════════════════════════
// Color Helpers
// ═══════════════════════════════════════════════════════

export function parseColor(color: string | Color): Color {
  if (typeof color === "object") return color
  const hex = color.replace("#", "")
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  }
}

export function colorsMatch(a: Color | null, b: Color): boolean {
  if (!a) return false
  return a.r === b.r && a.g === b.g && a.b === b.b
}

export function formatRgb(color: Color | null): string {
  if (!color) return "null"
  return `#${color.r.toString(16).padStart(2, "0")}${color.g.toString(16).padStart(2, "0")}${color.b.toString(16).padStart(2, "0")}`
}

// ═══════════════════════════════════════════════════════
// Region Assertions (Region)
// ═══════════════════════════════════════════════════════

/** Assert region contains the given text as a substring. */
export function assertContainsText(region: Region, text: string): AssertionResult {
  const pass = region.containsText(text)
  const content = region.getText()
  return {
    pass,
    message: pass
      ? `Expected region not to contain "${text}"\n\nContent:\n${content}`
      : `Expected region to contain "${text}"\n\nContent:\n${content}`,
  }
}

/** Assert region text matches exactly after trimming. */
export function assertHasText(region: Region, text: string): AssertionResult {
  const actual = region.getText().trim()
  const pass = actual === text
  return {
    pass,
    message: pass
      ? `Expected region text not to be "${text}"`
      : `Expected region text to be "${text}"\n\nActual: "${actual}"`,
    expected: text,
    actual,
  }
}

/** Assert region lines match expected lines (trailing whitespace trimmed per line). */
export function assertMatchesLines(region: Region, expectedLines: string[]): AssertionResult {
  const actualLines = region.getLines().map((l) => l.trimEnd())

  const maxLen = Math.max(actualLines.length, expectedLines.length)
  const mismatches: string[] = []
  for (let i = 0; i < maxLen; i++) {
    const actual = actualLines[i] ?? ""
    const expected = expectedLines[i] ?? ""
    if (actual !== expected) {
      mismatches.push(`  line ${i}: expected "${expected}" got "${actual}"`)
    }
  }

  const pass = mismatches.length === 0
  return {
    pass,
    message: pass
      ? `Expected region lines not to match the given lines`
      : `Region line mismatch:\n${mismatches.join("\n")}`,
    expected: expectedLines,
    actual: actualLines,
  }
}

// ═══════════════════════════════════════════════════════
// Output Assertions (RawOutput)
// ═══════════════════════════════════════════════════════

/** Assert the raw output stream contains the given protocol/text bytes. */
export function assertContainsOutput(out: RawOutput, text: string): AssertionResult {
  const pass = out.containsOutput(text)
  const content = out.getText()
  return {
    pass,
    message: pass
      ? `Expected raw output not to contain "${text}"\n\nOutput:\n${content}`
      : `Expected raw output to contain "${text}"\n\nOutput:\n${content}`,
  }
}

// ═══════════════════════════════════════════════════════
// Cell Assertions (CellView)
// ═══════════════════════════════════════════════════════

function cellLocation(cell: CellView): string {
  return `cell (${cell.row},${cell.col}) containing '${cell.char}'`
}

/** Assert cell is bold. */
export function assertIsBold(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  return {
    pass: cell.bold,
    message: cell.bold ? `Expected ${loc} not to be bold` : `Expected ${loc} to be bold`,
  }
}

/** Assert cell is italic. */
export function assertIsItalic(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  if (cell.italic === null) return { pass: false, message: `${loc}: italic is unreported by this producer` }
  return {
    pass: cell.italic === true,
    message: cell.italic ? `Expected ${loc} not to be italic` : `Expected ${loc} to be italic`,
  }
}

/** Assert cell is dim. */
export function assertIsDim(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  if (cell.dim === null) return { pass: false, message: `${loc}: dim is unreported by this producer` }
  return {
    pass: cell.dim === true,
    message: cell.dim ? `Expected ${loc} not to be dim` : `Expected ${loc} to be dim`,
  }
}

/** Assert cell has strikethrough. */
export function assertIsStrikethrough(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  if (cell.strikethrough === null) {
    return { pass: false, message: `${loc}: strikethrough is unreported by this producer` }
  }
  return {
    pass: cell.strikethrough === true,
    message: cell.strikethrough ? `Expected ${loc} not to be strikethrough` : `Expected ${loc} to be strikethrough`,
  }
}

/** Assert cell has inverse video. */
export function assertIsInverse(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  return {
    pass: cell.inverse,
    message: cell.inverse ? `Expected ${loc} not to be inverse` : `Expected ${loc} to be inverse`,
  }
}

/** Assert cell is wide (double-width character). */
export function assertIsWide(cell: CellView): AssertionResult {
  const loc = cellLocation(cell)
  return {
    pass: cell.wide,
    message: cell.wide ? `Expected ${loc} not to be wide` : `Expected ${loc} to be wide`,
  }
}

/** Assert cell has underline. Optionally check specific style. */
export function assertHasUnderline(cell: CellView, style?: UnderlineStyle): AssertionResult {
  const loc = cellLocation(cell)
  const hasUnderline = cell.underline !== false
  const pass = style ? cell.underline === style : hasUnderline

  let message: string
  if (style) {
    message = pass
      ? `Expected ${loc} not to have underline style "${style}"`
      : `Expected ${loc} underline to be "${style}", got "${cell.underline}"`
  } else {
    message = pass
      ? `Expected ${loc} not to be underlined`
      : `Expected ${loc} to be underlined, got "${cell.underline}"`
  }

  return { pass, message, expected: style ?? "any underline", actual: cell.underline }
}

/** Assert cell foreground color. Accepts hex string or {r,g,b}. */
export function assertHasFg(cell: CellView, color: string | Color): AssertionResult {
  const loc = cellLocation(cell)
  const expected = parseColor(color)
  const pass = colorsMatch(cell.fg, expected)
  return {
    pass,
    message: pass
      ? `Expected ${loc} not to have fg ${formatRgb(expected)}`
      : `Expected ${loc} fg to be ${formatRgb(expected)}, got ${formatRgb(cell.fg)}`,
    expected: formatRgb(expected),
    actual: formatRgb(cell.fg),
  }
}

/** Assert cell background color. Accepts hex string or {r,g,b}. */
export function assertHasBg(cell: CellView, color: string | Color): AssertionResult {
  const loc = cellLocation(cell)
  const expected = parseColor(color)
  const pass = colorsMatch(cell.bg, expected)
  return {
    pass,
    message: pass
      ? `Expected ${loc} not to have bg ${formatRgb(expected)}`
      : `Expected ${loc} bg to be ${formatRgb(expected)}, got ${formatRgb(cell.bg)}`,
    expected: formatRgb(expected),
    actual: formatRgb(cell.bg),
  }
}

// ═══════════════════════════════════════════════════════
// Composable Cell Assertion (CellView)
// ═══════════════════════════════════════════════════════

/** Partial cell attributes for composable matching. */
export interface CellAttrs {
  bold?: boolean
  italic?: boolean
  dim?: boolean
  strikethrough?: boolean
  overline?: boolean
  inverse?: boolean
  wide?: boolean
  /** `true` matches any underline style; a string matches a specific style. */
  underline?: UnderlineStyle | boolean
  fg?: string | Color
  bg?: string | Color
}

/** Assert multiple cell attributes at once. Only specified fields are checked. */
export function assertHaveAttrs(cell: CellView, attrs: CellAttrs): AssertionResult {
  const loc = cellLocation(cell)
  const details: string[] = []
  let allMatch = true

  const check = (label: string, expected: unknown, actual: unknown, pass: boolean) => {
    if (actual === null && ["dim", "italic", "strikethrough", "overline"].includes(label)) {
      details.push(`  ${label} is unreported by this producer`)
      allMatch = false
    } else if (pass) {
      details.push(`  ${label}: matched`)
    } else {
      details.push(`  ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
      allMatch = false
    }
  }

  if (attrs.bold !== undefined) check("bold", attrs.bold, cell.bold, cell.bold === attrs.bold)
  if (attrs.italic !== undefined) check("italic", attrs.italic, cell.italic, cell.italic === attrs.italic)
  if (attrs.dim !== undefined) check("dim", attrs.dim, cell.dim, cell.dim === attrs.dim)
  if (attrs.strikethrough !== undefined) {
    check("strikethrough", attrs.strikethrough, cell.strikethrough, cell.strikethrough === attrs.strikethrough)
  }
  if (attrs.overline !== undefined) {
    check("overline", attrs.overline, cell.overline, cell.overline === attrs.overline)
  }
  if (attrs.inverse !== undefined) check("inverse", attrs.inverse, cell.inverse, cell.inverse === attrs.inverse)
  if (attrs.wide !== undefined) check("wide", attrs.wide, cell.wide, cell.wide === attrs.wide)

  if (attrs.underline !== undefined) {
    if (attrs.underline === true) {
      const hasUnderline = cell.underline !== false
      check("underline", true, cell.underline, hasUnderline)
    } else {
      check("underline", attrs.underline, cell.underline, cell.underline === attrs.underline)
    }
  }

  if (attrs.fg !== undefined) {
    const expected = parseColor(attrs.fg)
    const pass = colorsMatch(cell.fg, expected)
    check("fg", formatRgb(expected), formatRgb(cell.fg), pass)
  }

  if (attrs.bg !== undefined) {
    const expected = parseColor(attrs.bg)
    const pass = colorsMatch(cell.bg, expected)
    check("bg", formatRgb(expected), formatRgb(cell.bg), pass)
  }

  const attrsStr = JSON.stringify(attrs)
  return {
    pass: allMatch,
    message: allMatch
      ? `Expected ${loc} not to have attrs ${attrsStr}`
      : `Expected ${loc} to have attrs ${attrsStr}\n${details.join("\n")}`,
  }
}

// ═══════════════════════════════════════════════════════
// Terminal Assertions (Terminal)
// ═══════════════════════════════════════════════════════

/** Assert cursor is at the given position. */
export function assertCursorAt(term: Terminal, x: number, y: number): AssertionResult {
  const cursor = term.getCursor()
  const pass = cursor.col === x && cursor.row === y
  return {
    pass,
    message: pass
      ? `Expected cursor not to be at (${x},${y})`
      : `Expected cursor at (${x},${y}), got (${cursor.col},${cursor.row})`,
    expected: { x, y },
    actual: { x: cursor.col, y: cursor.row },
  }
}

/** Assert cursor has a specific style (block, underline, beam). */
export function assertCursorStyle(term: Terminal, style: CursorStyle): AssertionResult {
  const cursor = term.getCursor()
  if (cursor.style === null) {
    return {
      pass: false,
      message: `Expected cursor style to be "${style}", but backend does not report cursor style (null)`,
      expected: style,
      actual: null,
    }
  }
  const pass = cursor.style === style
  return {
    pass,
    message: pass
      ? `Expected cursor style not to be "${style}"`
      : `Expected cursor style to be "${style}", got "${cursor.style}"`,
    expected: style,
    actual: cursor.style,
  }
}

/** Assert cursor is visible. */
export function assertCursorVisible(term: Terminal): AssertionResult {
  const cursor = term.getCursor()
  if (cursor.visible === null) {
    return {
      pass: false,
      message: `Expected cursor to be visible, but backend does not report cursor visibility (null)`,
    }
  }
  return {
    pass: cursor.visible,
    message: cursor.visible ? `Expected cursor not to be visible` : `Expected cursor to be visible`,
  }
}

/** Assert cursor is hidden. */
export function assertCursorHidden(term: Terminal): AssertionResult {
  const cursor = term.getCursor()
  if (cursor.visible === null) {
    return {
      pass: false,
      message: `Expected cursor to be hidden, but backend does not report cursor visibility (null)`,
    }
  }
  return {
    pass: !cursor.visible,
    message: !cursor.visible ? `Expected cursor not to be hidden` : `Expected cursor to be hidden`,
  }
}

// ═══════════════════════════════════════════════════════
// Composable Cursor Assertion (Terminal)
// ═══════════════════════════════════════════════════════

/** Partial cursor properties for composable matching. */
export interface CursorProps {
  x?: number
  y?: number
  visible?: boolean
  style?: CursorStyle
}

/** Assert multiple cursor properties at once. Only specified fields are checked. */
export function assertHaveCursor(term: Terminal, props: CursorProps): AssertionResult {
  const cursor = term.getCursor()
  const details: string[] = []
  let allMatch = true

  const check = (label: string, expected: unknown, actual: unknown, pass: boolean) => {
    if (pass) {
      details.push(`  ${label}: matched`)
    } else {
      details.push(`  ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
      allMatch = false
    }
  }

  if (props.x !== undefined) check("x", props.x, cursor.col, cursor.col === props.x)
  if (props.y !== undefined) check("y", props.y, cursor.row, cursor.row === props.y)

  if (props.visible !== undefined) {
    if (cursor.visible === null) {
      details.push(
        `  visible: expected ${JSON.stringify(props.visible)}, but backend does not report cursor visibility (null)`,
      )
      allMatch = false
    } else {
      check("visible", props.visible, cursor.visible, cursor.visible === props.visible)
    }
  }

  if (props.style !== undefined) {
    if (cursor.style === null) {
      details.push(`  style: expected ${JSON.stringify(props.style)}, but backend does not report cursor style (null)`)
      allMatch = false
    } else {
      check("style", props.style, cursor.style, cursor.style === props.style)
    }
  }

  const propsStr = JSON.stringify(props)
  return {
    pass: allMatch,
    message: allMatch
      ? `Expected terminal not to have cursor ${propsStr}`
      : `Expected terminal to have cursor ${propsStr}\n${details.join("\n")}`,
  }
}

/** Assert a specific terminal mode is enabled. Throws if the backend cannot report it. */
export function assertInMode(term: Terminal, mode: TerminalMode): AssertionResult {
  const state = term.getMode(mode)
  if (state === null) {
    throw new Error(`Cannot assert mode "${mode}": backend does not report this mode (null)`)
  }
  const pass = state === true
  return {
    pass,
    message: pass ? `Expected terminal not to be in mode "${mode}"` : `Expected terminal to be in mode "${mode}"`,
  }
}

/** Assert terminal has a specific title (set via OSC escape). */
export function assertTitle(term: Terminal, title: string): AssertionResult {
  const actual = term.getTitle()
  const pass = actual === title
  return {
    pass,
    message: pass
      ? `Expected terminal title not to be "${title}"`
      : `Expected terminal title to be "${title}", got "${actual}"`,
    expected: title,
    actual,
  }
}

/** Assert scrollback has a specific number of lines (excluding visible screen lines). */
export function assertScrollbackLines(term: Terminal, n: number): AssertionResult {
  const scrollback = term.getScrollback()
  const scrollbackLines = Math.max(0, scrollback.totalRows - scrollback.screenRows)
  const pass = scrollbackLines === n
  return {
    pass,
    message: pass
      ? `Expected scrollback not to have ${n} lines`
      : `Expected scrollback to have ${n} lines, got ${scrollbackLines}`,
    expected: n,
    actual: scrollbackLines,
  }
}

/** Assert viewport is at the bottom of scrollback (viewing the latest output). */
export function assertAtBottomOfScrollback(term: Terminal): AssertionResult {
  const scrollback = term.getScrollback()
  const bottomOffset = scrollback.totalRows - scrollback.screenRows
  const pass = scrollback.viewportTop === bottomOffset
  return {
    pass,
    message: pass
      ? `Expected terminal not to be at bottom of scrollback`
      : `Expected terminal to be at bottom of scrollback (viewportTop=${bottomOffset}), got ${scrollback.viewportTop}`,
  }
}

// ═══════════════════════════════════════════════════════
// Clipboard Assertions
// ═══════════════════════════════════════════════════════

/** Assert that the terminal has captured a specific clipboard text via OSC 52. */
export function assertClipboardText(clipboardWrites: readonly string[], expected: string): AssertionResult {
  const pass = clipboardWrites.includes(expected)
  return {
    pass,
    message: pass
      ? `Expected clipboard not to contain "${expected}"`
      : clipboardWrites.length === 0
        ? `Expected clipboard to contain "${expected}", but no OSC 52 writes were captured`
        : `Expected clipboard to contain "${expected}", but captured: ${JSON.stringify(clipboardWrites)}`,
    expected,
    actual: clipboardWrites,
  }
}
