/**
 * @failure The adapter answered for the library: asked for its text color, @xterm/headless is silent and our adapter
 *   wrote the answer, so a library was measured by what we add to it.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import xterm from "@xterm/headless"
import { expect, onTestFinished, test, vi } from "vitest"
import { createTerminal } from "../../../src/terminal/terminal.ts"
import { createXtermBackend } from "../src/backend.ts"

const size = { cols: 80, rows: 24 }
const pixelGeometry = { cellWidth: 10, cellHeight: 20 }

type Seen = { replies: string; title: string; column: number; text: string | undefined }

async function original(bytes: string, narrowTo?: number): Promise<Seen> {
  const terminal = new xterm.Terminal({ ...size, allowProposedApi: true })
  const seen = { replies: "", title: "" }
  terminal.onData((data) => (seen.replies += data))
  terminal.onTitleChange((title) => (seen.title = title))
  await new Promise<void>((done) => terminal.write(bytes, done))
  if (narrowTo !== undefined) terminal.resize(narrowTo, size.rows)
  const { cursorX: column } = terminal.buffer.active
  const text = terminal.buffer.active.getLine(0)?.translateToString(true)
  terminal.dispose()
  return { ...seen, column, text }
}

function adapter(bytes: string, asShipped: boolean, narrowTo?: number): Seen {
  const backend = createXtermBackend({ ...size, pixelGeometry, asShipped })
  if (asShipped) createTerminal({ backend, ...size })
  let replies = ""
  backend.onResponse = (data) => (replies += new TextDecoder().decode(data))
  backend.feed(new TextEncoder().encode(bytes))
  if (narrowTo !== undefined) backend.resize(narrowTo, size.rows)
  const seen = {
    replies,
    title: backend.getTitle(),
    column: backend.getCursor().col,
    text: backend.getText().split("\n")[0],
  }
  backend.destroy()
  return seen
}

test.each([
  ["text color", "\x1b]10;?\x07"],
  ["background color", "\x1b]11;?\x07"],
  ["cursor color", "\x1b]12;?\x07"],
  ["palette color", "\x1b]4;1;?\x07"],
  ["window size in pixels", "\x1b[14t"],
  ["cell size in pixels", "\x1b[16t"],
  ["window size in cells", "\x1b[18t"],
  ["saved title", "\x1b]2;one\x07\x1b[22;0t\x1b]2;two\x07\x1b[23;0t"],
  ["emoji width", "\u{1F4CB}x"],
  ["narrower window", `\x1b[?1049h\x1b[41m${"x".repeat(80)}`, 40],
])("%s: asShipped shows what the original package does, the default what we add", async (_name, bytes, narrowTo?) => {
  const library = await original(bytes, narrowTo)
  expect(adapter(bytes, true, narrowTo)).toEqual(library)
  expect(adapter(bytes, false, narrowTo)).not.toEqual(library)
})

test.each([true, false])("DECSCUSR sets and clears the parser cursor shape (asShipped=%s)", (asShipped) => {
  const backend = createXtermBackend({ ...size, asShipped })
  onTestFinished(backend.destroy)
  const style = (value: number) => {
    backend.feed(new TextEncoder().encode(`\x1b[${value} q`))
    return backend.getCursor().style
  }
  expect(backend.getCursor().style).toBeNull()
  expect([style(2), style(6), style(4), style(5), style(0)]).toEqual(["block", "beam", "underline", "beam", null])
})
test("the alternate row count tracks the inactive buffer immediately after leaving 1047", () => {
  const backend = createXtermBackend({ ...size, asShipped: true })
  onTestFinished(backend.destroy)
  const rows = () => backend.getScrollback().alternateRows
  expect(rows()).toBe(0)
  backend.feed(new TextEncoder().encode("\x1b[?1047h\x1b[Hmarker"))
  expect(backend.getText()).toContain("marker")
  expect(rows()).toBe(size.rows)
  backend.feed(new TextEncoder().encode("\x1b[?1047l"))
  expect(rows()).toBe(0)
})

test("asShipped calls the public xterm.js reset method", () => {
  const backend = createXtermBackend({ ...size, asShipped: true })
  onTestFinished(backend.destroy)
  backend.feed(new TextEncoder().encode("hello"))
  expect(backend.getText()).toContain("hello")
  using reset = vi.spyOn(xterm.Terminal.prototype, "reset")
  backend.reset()
  expect(reset).toHaveBeenCalledOnce()
  expect(backend.getText().trim()).toBe("")
  expect(backend.getCursor()).toMatchObject({ row: 0, col: 0 })
})

test("the library's own answers stay", async () => {
  const bytes = "\x1b[c\x1b[>c\x1b[6n"
  const library = await original(bytes)
  expect(library.replies).toBe("\x1b[?1;2c\x1b[>0;276;0c\x1b[1;1R")
  expect(adapter(bytes, true)).toEqual(library)
})

test("winLines, which xterm.js ships off, can't go with asShipped", () => {
  const backend = createXtermBackend(size)
  expect(() => backend.init({ ...size, asShipped: true, winLines: true } as typeof size)).toThrow(
    "can't go with asShipped",
  )
  let replies = ""
  backend.onResponse = (data) => (replies += new TextDecoder().decode(data))
  backend.feed(new TextEncoder().encode("\x1b]10;?\x07"))
  expect(replies, "a refused init leaves the terminal as it was").toContain("]10;rgb:")
})

test.each([
  ["notification", "\x1b]9;hello\x07"],
  ["notification (777)", "\x1b]777;notify;a;b\x07"],
  ["working folder", "\x1b]7;file://h/one\x07"],
  ["working folder (633)", "\x1b]633;P;Cwd=/one\x07"],
])("%s: xterm.js does nothing with it, so asShipped notes nothing", (_name, bytes) => {
  const noted = (asShipped: boolean) => {
    const backend = createXtermBackend({ ...size, asShipped })
    createTerminal({ backend, ...size })
    backend.feed(new TextEncoder().encode(bytes))
    return [...backend.getNotifications(), ...backend.getOsc777Payloads(), backend.getCwd()].filter(Boolean)
  }
  expect(noted(true)).toEqual([])
  expect(noted(false)).toHaveLength(1)
})

test("xterm.js only tells its host about a changed palette color, so asShipped recolors no cell", async () => {
  const bytes = "\x1b[31mA\x1b]4;1;rgb:01/02/03\x07B"
  const library = new xterm.Terminal({ ...size, allowProposedApi: true })
  await new Promise<void>((done) => library.write(bytes, done))
  const line = library.buffer.active.getLine(0)
  expect([line?.getCell(0)?.getFgColor(), line?.getCell(1)?.getFgColor()]).toEqual([1, 1])
  const colors = (asShipped: boolean) => {
    const backend = createXtermBackend({ ...size, asShipped })
    createTerminal({ backend, ...size })
    backend.feed(new TextEncoder().encode(bytes))
    return [backend.getCell(0, 0).fg, backend.getCell(0, 1).fg]
  }
  const red = { r: 128, g: 0, b: 0 }
  expect(colors(true)).toEqual([red, red])
  expect(colors(false)).not.toContainEqual(red)
})

test("getUnhandledSequences names the commands xterm.js doesn't know, and no others", () => {
  const backend = createXtermBackend({ cols: 80, rows: 24, asShipped: true })
  const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
  feed("\x1b]2;known\x07\x1b]4;0;?\x07\x1b[1 q\x1b[31mred")
  expect(backend.getUnhandledSequences()).toEqual([])
  feed("\x1b]5;0;?\x07\x1b]1234567;x\x07\x1b[9 p\x1b[4:3;5 ~\x1b[>1u")
  expect(backend.getUnhandledSequences()).toEqual([
    { kind: "osc", code: "5" },
    { kind: "osc", code: "1234567" },
    { kind: "csi", code: " 9p" },
    { kind: "csi", code: " 4:3;5~" },
    { kind: "csi", code: ">1u" },
  ])
  backend.destroy()
})
