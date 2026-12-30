/**
 * @failure Our adapter switched on libvterm's second screen and re-wrapping, kept scrolled lines for it and answered
 *   clipboard questions for the app, so all four were counted as what the library does by itself.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import { expect, test, vi } from "vitest"
import { createTerminal } from "../../../src/terminal/terminal.ts"
import { createLibvtermBackend } from "../src/backend.ts"
import { initLibvterm } from "../src/wasm-bindings.ts"

const lib = await initLibvterm()
const size = { cols: 20, rows: 4 }

function original(data: Uint8Array, narrowTo?: number) {
  const vt = lib.vterm_new(size.rows, size.cols)
  const sink = lib.termless_vterm_output_attach(vt)
  const screen = lib.vterm_obtain_screen(vt)
  lib.vterm_screen_reset(screen, 1)
  const buffer = lib._malloc(1024)
  const read = (length: number) =>
    String.fromCharCode(...Array.from({ length }, (_, i) => lib.getValue(buffer + i, "i8")))
  data.forEach((byte, i) => lib.setValue(buffer + i, byte, "i8"))
  lib.vterm_input_write(vt, buffer, data.length)
  if (narrowTo !== undefined) lib.vterm_set_size(vt, size.rows, narrowTo)
  const replies = read(lib.termless_vterm_output_read(sink, buffer, 1024))
  const lines = Array.from({ length: size.rows }, (_, row) =>
    read(lib.vterm_screen_get_text(screen, buffer, 1024, row, 0, row + 1, narrowTo ?? size.cols)).trimEnd(),
  )
  lib._free(buffer)
  lib.termless_vterm_output_detach(vt, sink)
  lib.vterm_free(vt)
  return { replies, lines }
}

function adapter(data: Uint8Array, asShipped: boolean, narrowTo?: number) {
  const backend = createLibvtermBackend({ asShipped }, lib)
  createTerminal({ backend, ...size })
  let replies = ""
  backend.onResponse = (reply) => (replies += new TextDecoder().decode(reply))
  backend.feed(data)
  if (narrowTo !== undefined) backend.resize(narrowTo, size.rows)
  const lines = backend
    .getText()
    .split("\n")
    .map((line) => line.trimEnd())
  backend.destroy()
  return { replies, lines }
}

test.each([
  ["second screen", "one\x1b[?1049h\r\ntwo"],
  ["re-wrapping", "abcdefghijklmnop", 8],
  ["scrolled lines", "1\r\n2\r\n3\r\n4\r\n5\r\n6"],
])("%s: asShipped shows what the original library does, the default what we add", (_name, bytes, narrowTo?) => {
  const data = new TextEncoder().encode(bytes)
  expect(adapter(data, true, narrowTo)).toEqual(original(data, narrowTo))
  expect(adapter(data, false, narrowTo)).not.toEqual(original(data, narrowTo))
})

test.each([
  [true, "\x1b[0n", "c"],
  [false, "\x1b]52;c;aGVsbG8=\x1b\\\x1b[0n", undefined],
])(
  "asShipped %s: libvterm hands a clipboard question to the app, only our default answers it",
  (asShipped, replies, asked) => {
    const backend = createLibvtermBackend({ asShipped }, lib)
    createTerminal({ backend, ...size })
    let seen = ""
    backend.onResponse = (reply) => (seen += new TextDecoder().decode(reply))
    backend.feed(new TextEncoder().encode("\x1b]52;c;aGVsbG8=\x07"))
    expect(backend.getClipboardState!().pasteSelector).toBeUndefined()
    backend.feed(new TextEncoder().encode("\x1b]52;c;?\x07\x1b[5n"))
    expect([seen, backend.getClipboardState!().pasteSelector]).toEqual([replies, asked])
    backend.destroy()
  },
)

test("asShipped calls libvterm's hard screen reset without feeding input", ({ onTestFinished }) => {
  const backend = createLibvtermBackend(undefined, lib)
  backend.init({ ...size, asShipped: true })
  onTestFinished(backend.destroy)
  backend.feed(new TextEncoder().encode("hello"))
  expect(backend.getText()).toContain("hello")
  using reset = vi.spyOn(lib, "vterm_screen_reset")
  using write = vi.spyOn(lib, "vterm_input_write")
  backend.reset()
  expect(reset).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 1)
  expect(write).not.toHaveBeenCalled()
  expect(backend.getText().trim()).toBe("")
  expect(backend.getCursor()).toMatchObject({ row: 0, col: 0 })
})

test("the library's own answers stay", () => {
  const data = new TextEncoder().encode("\x1b[c\x1b[6n")
  expect(original(data).replies).toContain("\x1b[1;1R")
  expect(adapter(data, true)).toEqual(original(data))
})

test("libvterm knows neither notifications nor a folder, so asShipped notes none", () => {
  const noted = (asShipped: boolean) => {
    const backend = createLibvtermBackend({ asShipped }, lib)
    createTerminal({ backend, ...size })
    backend.feed(new TextEncoder().encode("\x1b]9;hello\x07\x1b]777;notify;a;b\x07\x1b]7;file://h/one\x07"))
    return [backend.getNotifications?.(), backend.getOsc777Payloads?.(), backend.getCwd?.()]
  }
  expect(noted(true)).toEqual([[], [], null])
  expect(noted(false)).toEqual([["hello"], ["notify;a;b"], "file://h/one"])
})
