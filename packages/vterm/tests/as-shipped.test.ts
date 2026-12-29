/**
 * @failure The adapter answers or draws something the original vterm.js doesn't, so a library is measured by what we add.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import { expect, test } from "vitest"
import { createVtermScreen } from "vterm.js"
import { createTerminal } from "../../../src/terminal/terminal.ts"
import { createPeekabooBackend } from "../../peekaboo/src/backend.ts"
import { createVtermBackend } from "../src/backend.ts"

const trimmed = (text: string) => text.replace(/ +$/gm, "")

test.each([
  ["its own answers", "\x1b[c\x1b[6n"],
  ["colors asked for", "\x1b]10;?\x07\x1b]4;1;?\x07"],
  ["sizes asked for", "\x1b[14t\x1b[16t\x1b[18t"],
  ["text on a second screen", "one\x1b[?1049h\r\ntwo"],
])("%s: asShipped shows what the original package does", (_name, bytes) => {
  const data = new TextEncoder().encode(bytes)
  let own = ""
  const original = createVtermScreen({ cols: 80, rows: 24, onResponse: (reply) => (own += reply) })
  original.process(data)
  const backend = createVtermBackend({ cols: 80, rows: 24, asShipped: true })
  let ours = ""
  backend.onResponse = (reply) => (ours += new TextDecoder().decode(reply))
  backend.feed(data)
  expect({ replies: ours, text: trimmed(backend.getText()) }).toEqual({
    replies: own,
    text: trimmed(original.getText()),
  })
  expect(backend.capabilities.extensions.has("mouse-encoding")).toBe(false)
})

test("Peekaboo asShipped forwards vterm.js replies until explicitly switched off (#48916)", () => {
  const size = { cols: 40, rows: 5 }
  const data = new TextEncoder().encode("hello\x1b[c\x1b[6n\x1b]10;?\x07")
  let original = ""
  createVtermScreen({ ...size, onResponse: (reply) => (original += reply) }).process(data)
  expect(original).toContain("\x1b[1;6R")

  const backend = createPeekabooBackend({ visual: false, asShipped: true })
  function replies(asShipped?: boolean): string {
    backend.init({ ...size, asShipped })
    let received = ""
    backend.onResponse = (reply) => (received += new TextDecoder().decode(reply))
    backend.feed(data)
    return received
  }
  try {
    expect(replies()).toBe(original)
    expect(replies(false)).toBe("")
    expect(replies()).toBe("")
    expect(replies(true)).toBe(original)
    expect(replies()).toBe(original)
  } finally {
    backend.destroy()
  }
})

test("our mouse encoder is gone with asShipped and back without it", () => {
  const size = { cols: 80, rows: 24 }
  const backend = createVtermBackend({ ...size, asShipped: true })
  createTerminal({ backend, ...size })
  const press = { x: 1, y: 1, button: "left", action: "press" } as const
  expect(() => backend.encodeMouse(press)).toThrow("encodes no mouse report")
  backend.init({ ...size, asShipped: false })
  backend.feed(new TextEncoder().encode("\x1b[?1000h\x1b[?1006h"))
  expect(backend.capabilities.extensions.has("mouse-encoding")).toBe(true)
  expect(new TextDecoder().decode(backend.encodeMouse(press) ?? undefined)).toBe("\x1b[<0;2;2M")
})

test("vterm.js keeps the notification and the folder itself; only the OSC 777 note is ours", () => {
  const noted = (asShipped: boolean) => {
    const backend = createVtermBackend({ cols: 80, rows: 24, asShipped })
    backend.feed(new TextEncoder().encode("\x1b]9;hello\x07\x1b]777;notify;a;b\x07\x1b]7;file://h/one\x07"))
    return [backend.getNotifications?.(), backend.getOsc777Payloads?.(), backend.getCwd?.()]
  }
  expect(noted(true)).toEqual([["hello"], [], "file://h/one"])
  expect(noted(false)).toEqual([["hello"], ["notify;a;b"], "file://h/one"])
})
