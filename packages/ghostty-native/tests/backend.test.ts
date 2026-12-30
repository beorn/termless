/**
 * @failure Ghostty native readback drops title/URI/style metadata or fabricates unset default colors.
 * @level l0
 * @consumer Termless Ghostty native backend cell observations.
 * @testonly none
 */

import { describe, test, expect, vi } from "vitest"
import { createGhosttyNativeBackend, loadGhosttyNative } from "../src/backend.ts"
import type { HyperlinkExtension, Color } from "../../../src/terminal/types.ts"

let nativeBuildError: string | null = null
try {
  loadGhosttyNative()
} catch (error) {
  nativeBuildError = error instanceof Error ? error.message : String(error)
}

// R3's existing cwd/toast journeys cannot witness semantic state, pointer state or borrowed OSC 52 data.
describe.skipIf(nativeBuildError !== null)("Ghostty native semantic, pointer and clipboard readers", () => {
  test("asShipped forwards Ghostty replies with host-supplied default device attributes, dark scheme and status receiver", () => {
    const size = { cols: 24, rows: 8 }
    const backend = createGhosttyNativeBackend({ ...size, asShipped: true })
    const native = loadGhosttyNative()
    if (!native.createAsShipped || !native.readResponse) throw new Error("Rebuild the Ghostty addon")
    const original = native.createAsShipped(size.cols, size.rows, null)
    const query = (bytes: Uint8Array) => {
      const replies: string[] = []
      backend.onResponse = (data) => replies.push(new TextDecoder().decode(data))
      backend.feed(bytes)
      return replies.join("")
    }
    const encode = (text: string) => new TextEncoder().encode(text)
    try {
      for (const [request, expected] of [
        ["\x1b[c", "\x1b[?62;22c"],
        ["\x1b[>c", "\x1b[>1;0;0c"],
        ["\x1b[=c", "\x1bP!|00000000\x1b\\"],
        ["\x1b[?996n", "\x1b[?997;1n"],
        ["\x1b[?998n", "\x1b[?999;1n"],
        [
          "\x1b]7501;?\x1b\\",
          "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
        ],
      ] as const) {
        const bytes = encode(request)
        native.feed(original, bytes)
        const reply = native.readResponse(original)
        expect(reply, request).toBe(expected)
        expect(query(bytes), request).toBe(reply)
      }
      backend.init(size)
      const added = encode("\x1b[18t")
      native.feed(original, added)
      expect(native.readResponse(original) ?? "").toBe("")
      expect(query(added)).toBe("")
      backend.init({ ...size, pixelGeometry: { cellWidth: 10, cellHeight: 20 } })
      expect(query(encode("\x1b[14t\x1b[16t\x1b[18t"))).toBe("\x1b[4;160;240t\x1b[6;20;10t\x1b[8;8;24t")
      backend.init({ ...size, asShipped: false })
      expect(query(added)).toBe("\x1b[8;8;24t")
      expect(query(encode("\x1b[?996n"))).toBe("")
      backend.init({ ...size, asShipped: true })
      expect(query(encode("\x1b[?996n"))).toBe("\x1b[?997;1n")
    } finally {
      native.destroyTerminal(original)
      backend.destroy()
    }
  })

  test.each([false, true])("Ghostty reports and unknown OSC survive asShipped=%s", (asShipped) => {
    const backend = createGhosttyNativeBackend({ cols: 40, rows: 6, asShipped })
    try {
      backend.feed(
        new TextEncoder().encode(
          "\x1b]9;hello\x07\x1b]777;notify;t;b\x07\x1b]9;4;1;50\x07" +
            "\x1b]133;A\x07$ \x1b]133;B\x07ls\r\n\x1b]133;C\x07x\r\n\x1b]133;D;3\x07" +
            "\x1b]52;c;aGk=\x07\x1b]52;c;?\x07\x1b]99999;x\x07\x1b]2;report\x07\x1b]7;file://h/one\x07",
        ),
      )
      expect(backend.getToasts()).toEqual([
        { title: "", body: "hello" },
        { title: "t", body: "b" },
      ])
      expect(backend.getProgress()).toEqual({ state: 1, value: 50 })
      expect(backend.getSemanticMarks().map((mark) => mark.type)).toEqual([
        "prompt",
        "command",
        "output",
        "command-end",
      ])
      expect(backend.getClipboardState()).toEqual({ writes: [{ selector: "c", payload: "aGk=" }], pasteSelector: "c" })
      expect(backend.getUnhandledSequences()).toEqual([{ kind: "osc", code: "99999" }])
      expect(backend.getTitle()).toBe("report")
      expect(backend.getCwd()).toBe("file://h/one")
    } finally {
      backend.destroy()
    }
  })

  test("an older Ghostty addon refuses asShipped and leaves the active handle alone", () => {
    const native = loadGhosttyNative()
    const size = { cols: 24, rows: 8 }
    const backend = createGhosttyNativeBackend(size)
    const create = native.createAsShipped
    try {
      native.createAsShipped = undefined
      expect(() => backend.init({ ...size, asShipped: true })).toThrow(/rebuild/i)
      expect(() => createGhosttyNativeBackend({ ...size, asShipped: true })).toThrow(/rebuild/i)
      expect(backend.getCursor().col).toBe(0)
    } finally {
      native.createAsShipped = create
      backend.destroy()
    }
  })

  test("forwards Ghostty's DCS and graphics replies in feed order", () => {
    const backend = createGhosttyNativeBackend({ cols: 24, rows: 8 })
    const replies: string[] = []
    const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
    backend.onResponse = (data) => replies.push(new TextDecoder().decode(data))
    try {
      feed("\x1b[6n\x1b[>q\x1bP$q")
      feed("m\x1b\\")
      expect(replies.join("")).toBe("\x1b[1;1R\x1bP>|libghostty\x1b\\\x1bP1$r0m\x1b\\")
      replies.length = 0
      feed("\x1b_Ga=q,i=7,f=24,s=1,v=1;AAAA\x1b\\")
      expect(replies.join("")).toBe("\x1b_Gi=7;OK\x1b\\")
    } finally {
      backend.destroy()
    }
  })

  test("encodes mouse input with Ghostty's active tracking and format", () => {
    const backend = createGhosttyNativeBackend({ cols: 24, rows: 8, pixelGeometry: { cellWidth: 10, cellHeight: 20 } })
    const encode = (text: string) => new TextEncoder().encode(text)
    const feed = (text: string) => backend.feed(encode(text))
    const click = { x: 4, y: 2, button: "left", action: "press" } as const
    const reply = vi.fn()
    backend.onResponse = reply
    try {
      expect(backend.capabilities.extensions.has("mouse-encoding")).toBe(true)
      expect(backend.encodeMouse(click)).toBeNull()
      feed("\x1b[?9h")
      expect(backend.getMode("mouseTracking")).toBe(true)
      expect(backend.encodeMouse(click)).toEqual(encode("\x1b[M %#"))
      expect(backend.encodeMouse({ ...click, action: "release" })).toBeNull()

      feed("\x1b[?9l\x1b[?1002h\x1b[?1006h")
      expect(backend.getMode("mouseTracking")).toBe(true)
      expect(backend.encodeMouse({ ...click, action: "move" })).toEqual(encode("\x1b[<32;5;3M"))

      feed("\x1b[?1002;1006l\x1b[?1000;1015h")
      expect(backend.encodeMouse(click)).toEqual(encode("\x1b[32;5;3M"))
      feed("\x1b[?1015l\x1b[?1016h")
      const pixel = { x: 40, y: 24 }
      expect(backend.encodeMouse({ ...click, pixel })).toEqual(encode("\x1b[<0;41;25M"))
      expect(backend.encodeMouse({ ...click, pixel, action: "release" })).toEqual(encode("\x1b[<0;41;25m"))
      expect(reply).not.toHaveBeenCalled()
    } finally {
      backend.destroy()
    }
  })

  test("requires declared viewport geometry for Ghostty pixel mouse input", () => {
    const backend = createGhosttyNativeBackend({ cols: 24, rows: 8 })
    try {
      backend.feed(new TextEncoder().encode("\x1b[?1000;1016h"))
      expect(() =>
        backend.encodeMouse({ x: 4, y: 2, pixel: { x: 40, y: 24 }, button: "left", action: "press" }),
      ).toThrow(/MissingMousePixelGeometry/)
    } finally {
      backend.destroy()
    }
  })

  test("reports measured pixel geometry and current grid size", () => {
    const backend = createGhosttyNativeBackend({ cols: 24, rows: 8, pixelGeometry: { cellWidth: 10, cellHeight: 20 } })
    const replies: string[] = []
    backend.onResponse = (data) => replies.push(new TextDecoder().decode(data))
    const query = () => {
      replies.length = 0
      backend.feed(new TextEncoder().encode("\x1b[14t\x1b[16t\x1b[18t\x1b[19t"))
      return replies.join("")
    }
    try {
      expect(query()).toBe("\x1b[4;160;240t\x1b[6;20;10t\x1b[8;8;24t\x1b[9;8;24t")
      backend.resize(30, 10)
      expect(query()).toBe("\x1b[4;200;300t\x1b[6;20;10t\x1b[8;10;30t\x1b[9;10;30t")
      backend.init({ cols: 24, rows: 8 })
      expect(query()).toBe("\x1b[8;8;24t\x1b[9;8;24t")
    } finally {
      backend.destroy()
    }
  })

  test("reads canonical mouse state and the compiled graphics capability across native lifetimes", () => {
    const backend = createGhosttyNativeBackend({ cols: 12, rows: 3 })
    const other = createGhosttyNativeBackend({ cols: 12, rows: 3 })
    const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
    try {
      expect(backend.capabilities.extensions.has("mouse-shape")).toBe(true)
      expect(backend.getMouseShape()).toBe("text")
      for (const shape of ["context-menu", "all-scroll", "vertical-text"]) {
        feed(`\x1b]22;${shape}\x07`)
        expect(backend.getMouseShape()).toBe(shape)
      }
      feed("\x1b]22;made-up-r3-shape\x07")
      expect(backend.getMouseShape()).toBe("vertical-text")
      feed("\x1b]22;hand\x07")
      expect(backend.getMouseShape()).toBe("pointer")
      expect(other.getMouseShape()).toBe("text")
      backend.reset()
      expect(backend.getMouseShape()).toBe("pointer")
      feed("\x1bc")
      expect(backend.getMouseShape()).toBe("pointer")
      backend.init({ cols: 12, rows: 3 })
      expect(backend.getMouseShape()).toBe("text")
      const native = loadGhosttyNative()
      expect(native.getKittyGraphics()).toBe(true)
      expect(backend.capabilities.kittyGraphics).toBe(true)
      const flag = vi.spyOn(native, "getKittyGraphics").mockReturnValue(false)
      try {
        expect(backend.capabilities.kittyGraphics).toBe(false)
      } finally {
        flag.mockRestore()
      }
    } finally {
      backend.destroy()
      other.destroy()
    }
    expect(() => backend.getMouseShape()).toThrow(/not initialized/)
  })

  test("reads stored cell semantics and retains typed completion with faithful raw status", () => {
    const backend = createGhosttyNativeBackend({ cols: 16, rows: 4 })
    const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
    try {
      expect(backend.capabilities.extensions.has("semantic-cells")).toBe(true)
      feed("x\x1b]133;A\x07P\x1b]133;B\x07I\x1b]133;C\x07O")
      expect([0, 1, 2].map((col) => backend.getCellSemanticType(1, col))).toEqual(["prompt", "input", "output"])
      expect(backend.getSemanticMarks()).toEqual([
        { type: "prompt", startRow: 1, startCol: 0 },
        { type: "command", startRow: 1, startCol: 1 },
        { type: "output", startRow: 1, startCol: 2 },
      ])
      const first = backend.getSemanticMarks()
      feed("\x1b]133;Z\x07")
      expect(backend.getSemanticMarks()).toEqual(first)
      for (const [options, status] of [
        ["0", "0"],
        ["17;aid=9", "17"],
        ["aid=9", ""],
        ["", ""],
        ["0017", "0017"],
        ["words", ""],
      ]) {
        feed(`\x1b]133;D${options ? `;${options}` : ""}\x07`)
        expect(backend.getSemanticMarks().at(-1)).toEqual({ type: "command-end", rawStatus: status })
      }
      expect(first).toHaveLength(3)
      const firstPrompt = first.find((mark) => mark.type === "prompt")
      if (!firstPrompt) throw new Error("Expected the retained prompt mark")
      ;(firstPrompt as { startRow: number }).startRow = 99
      expect(backend.getSemanticMarks()[0]).toEqual({ type: "prompt", startRow: 1, startCol: 0 })
      expect(() => backend.getCellSemanticType(-1, 0)).toThrow()
      expect(() => backend.getCellSemanticType(0, 16)).toThrow()
      const retained = backend.getSemanticMarks()
      backend.reset()
      expect(backend.getCellSemanticType(0, 0)).toBe("output")
      expect(backend.getSemanticMarks()).toEqual(retained)
      feed("\x1bc")
      expect(backend.getSemanticMarks()).toEqual(retained)
      backend.init({ cols: 16, rows: 4 })
      expect(backend.getSemanticMarks()).toEqual([])
    } finally {
      backend.destroy()
    }
    expect(() => backend.getSemanticMarks()).toThrow(/not initialized/)
  })

  test("retains raw typed clipboard writes and exact query handoff without replying", () => {
    const backend = createGhosttyNativeBackend({ cols: 12, rows: 3 })
    const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
    const response = vi.fn()
    backend.onResponse = response
    try {
      expect(typeof backend.getClipboardState).toBe("function")
      expect(backend.getClipboardState()).toEqual({ writes: [] })
      feed("\x1b]52;c;Zmlyc3Q=\x07\x1b]52;p;c2Vjb25k\x1b\\")
      const snapshot = backend.getClipboardState()
      expect(snapshot).toEqual({
        writes: [
          { selector: "c", payload: "Zmlyc3Q=" },
          { selector: "p", payload: "c2Vjb25k" },
        ],
      })
      feed("\x1b]52;c;??\x07\x1b]52;c;?\x07\x1b]0;reuse-parser-storage\x07")
      const state = backend.getClipboardState()
      expect(state.writes).toEqual([...snapshot.writes, { selector: "c", payload: "??" }])
      expect(state.pasteSelector).toBe("c")
      expect(snapshot.writes).toHaveLength(2)
      const firstWrite = snapshot.writes.at(0)
      if (!firstWrite) throw new Error("Expected the first retained clipboard write")
      firstWrite.payload = "mutated"
      expect(backend.getClipboardState().writes.at(0)).toEqual({ selector: "c", payload: "Zmlyc3Q=" })
      expect(response).not.toHaveBeenCalled()
      backend.reset()
      expect(backend.getClipboardState()).toEqual(state)
      feed("\x1bc")
      expect(backend.getClipboardState()).toEqual(state)
      backend.init({ cols: 12, rows: 3 })
      expect(backend.getClipboardState()).toEqual({ writes: [] })
    } finally {
      backend.destroy()
    }
    expect(() => backend.getClipboardState()).toThrow(/not initialized/)
  })
})

describe.skipIf(nativeBuildError !== null)(
  `Ghostty native backend attributes${nativeBuildError ? ` (unavailable: ${nativeBuildError})` : ""}`,
  () => {
    // Existing paste/key stale-addon cases cannot catch a missing CWD reader.
    test("an old addon missing native cwd gives the existing rebuild guidance", () => {
      const native = loadGhosttyNative()
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const original = native.getCwd
      try {
        Object.defineProperty(native, "getCwd", { value: undefined, configurable: true, writable: true })
        expect(() => backend.getCwd()).toThrow(
          "The loaded Ghostty native addon predates getCwd; rebuild it:\n  cd packages/ghostty-native && bash build/build.sh",
        )
      } finally {
        Object.defineProperty(native, "getCwd", { value: original, configurable: true, writable: true })
        backend.destroy()
      }
    })

    /** Existing progress/toast journeys cannot observe lost report_pwd transport or its native Terminal lifetime. */
    test("reads native cwd callbacks through the public getter and native lifecycle", () => {
      expect(() => createGhosttyNativeBackend().getCwd()).toThrow(/not initialized/)
      const backend = createGhosttyNativeBackend({ cols: 30, rows: 3 })
      const other = createGhosttyNativeBackend({ cols: 30, rows: 3 })
      const feed = (value: string | Uint8Array) => {
        backend.feed(typeof value === "string" ? new TextEncoder().encode(value) : value)
        return backend.getCwd()
      }
      try {
        expect(backend.getCwd()).toBeNull()
        expect(other.getCwd()).toBeNull()
        const literal = "file://remote/\u96ea\\path;part%20x?x=1#frag"
        expect(feed("\x1b]7;" + literal + "\x07")).toBe(literal)
        const first = backend.getCwd()
        expect(feed("\x1b]7;file:///next")).toBe(literal)
        // The real core dispatches pending OSC at lone ESC; the following backslash does not dispatch again.
        expect(feed("\x1b")).toBe("file:///next")
        expect(feed("\\")).toBe("file:///next")
        expect(first).toBe(literal)
        expect(other.getCwd()).toBeNull()
        expect(feed("\x1b]7;/st-control\x1b\\")).toBe("/st-control")
        expect(feed("\x1b]633;P;Cwd=/ignored-bel\x07")).toBe("/st-control")
        expect(feed("\x1b]633;P;Cwd=/ignored-st\x1b\\")).toBe("/st-control")
        expect(feed("\x1b]633;A\x07")).toBe("/st-control")
        expect(feed("\x1b]7;\x07")).toBeNull()
        expect(feed(new Uint8Array([27, 93, 55, 59, 47, 114, 97, 119, 47, 255, 192, 175, 226, 40, 161, 7]))).toBe(
          "/raw/\ufffd\ufffd\ufffd\ufffd(\ufffd",
        )
        const prior = backend.getCwd()
        expect(feed("\x1b]7;/" + "x".repeat(4096) + "\x1b\\")).toBe(prior)
        // These pin the native result on the rebuilt addon; never clear cwd in the adapter to satisfy them.
        backend.reset()
        expect(backend.getCwd()).toBeNull()
        expect(feed("\x1b]7;/before-ris\x07")).toBe("/before-ris")
        expect(feed("\x1bc")).toBeNull()
        expect(feed("\x1b]7;/before-init\x07")).toBe("/before-init")
        backend.init({ cols: 30, rows: 3 })
        expect(backend.getCwd()).toBeNull()
        other.feed(new TextEncoder().encode("\x1b]7;/other\x07"))
        expect(other.getCwd()).toBe("/other")
        expect(backend.getCwd()).toBeNull()
        expect(first).toBe(literal)
      } finally {
        backend.destroy()
        other.destroy()
      }
      expect(() => backend.getCwd()).toThrow(/not initialized/)
    })

    test("native key encoding follows the same handle's modes and lifecycle", () => {
      const spy = vi.spyOn(loadGhosttyNative(), "encodeKey")
      const anyHandle = expect.anything()
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const other = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      const onResponse = vi.fn()
      backend.onResponse = onResponse
      try {
        expect(backend.capabilities.extensions.has("key-encoding")).toBe(true)
        expect(decoder.decode(backend.encodeKey({ key: "ArrowUp" }))).toBe("\x1b[A")
        backend.feed(encoder.encode("one\r\ntwo\r\nthree\x1b[?1h"))
        const before = {
          text: backend.getText(),
          cursor: backend.getCursor(),
          lines: backend.getLines(),
          scrollback: backend.getScrollback(),
        }
        expect(backend.getMode("applicationCursor")).toBe(true)
        expect(decoder.decode(backend.encodeKey({ key: "ArrowUp" }))).toBe("\x1bOA")
        expect(decoder.decode(other.encodeKey({ key: "ArrowUp" }))).toBe("\x1b[A")
        expect({
          text: backend.getText(),
          cursor: backend.getCursor(),
          lines: backend.getLines(),
          scrollback: backend.getScrollback(),
        }).toEqual(before)
        expect(decoder.decode(backend.encodeKey({ key: "é" }))).toBe("é")
        expect(decoder.decode(backend.encodeKey({ key: "😀" }))).toBe("😀")
        expect(decoder.decode(backend.encodeKey({ key: "two scalars" }))).toBe("two scalars")
        expect([...backend.encodeKey({ key: "Control" })]).toEqual([])
        backend.encodeKey({ key: "F12", shift: true, ctrl: true, alt: true, super: true })
        expect(spy).toHaveBeenLastCalledWith(anyHandle, "press", "f12", "", 0, true, true, true, true)
        backend.encodeKey({ key: "A", shift: true })
        expect(spy).toHaveBeenLastCalledWith(anyHandle, "press", "unidentified", "A", 97, true, false, false, false)
        const ctrlI = (action: "press" | "release") => backend.encodeKey({ key: "i", ctrl: true, action })
        backend.feed(encoder.encode("\x1b[>3u"))
        expect(decoder.decode(ctrlI("press"))).toBe("\x1b[105;5u")
        expect(decoder.decode(ctrlI("release"))).toBe("\x1b[105;5:3u")
        backend.feed(encoder.encode("\x1b[<u"))
        expect(ctrlI("release")).toHaveLength(0)
        expect(onResponse).not.toHaveBeenCalled()
        backend.feed(encoder.encode("\x1b[?1l"))
        expect(decoder.decode(backend.encodeKey({ key: "ArrowUp" }))).toBe("\x1b[A")
        backend.feed(encoder.encode("\x1b[?1h"))
        backend.reset()
        expect(backend.getMode("applicationCursor")).toBe(false)
        expect(decoder.decode(backend.encodeKey({ key: "ArrowUp" }))).toBe("\x1b[A")
      } finally {
        spy.mockRestore()
        backend.destroy()
        other.destroy()
      }
      expect(() => backend.encodeKey({ key: "a" })).toThrow(/not initialized/)
      backend.init({ cols: 10, rows: 2 })
      try {
        expect(decoder.decode(backend.encodeKey({ key: "ArrowUp" }))).toBe("\x1b[A")
      } finally {
        backend.destroy()
      }
      expect(() => createGhosttyNativeBackend().encodeKey({ key: "a" })).toThrow(/not initialized/)
    })

    test("native key validation rejects ambiguous events and returns owned bytes", () => {
      const native = loadGhosttyNative()
      const handle = native.createTerminal(10, 2, 100)
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      let result: Uint8Array
      try {
        const encode = (tag: string, text: string, scalar: number, shift = false) =>
          native.encodeKey(handle, "press", tag, text, scalar, shift, false, false, false)
        expect(() => encode("unknown_native_tag", "", 0)).toThrow()
        expect(() => encode("unidentified", "a", 0xd800)).toThrow()
        expect(() => encode("unidentified", "a", 0x110000)).toThrow()
        expect(() => encode("unidentified", "ab", 97, true)).toThrow()
        expect(() => backend.encodeKey({ key: "\ud800" })).toThrow(/Unicode scalar/)
        expect(() => backend.encodeKey({ key: "ab", ctrl: true })).toThrow(/multi-scalar/)
        expect(() => backend.encodeKey({ key: "" })).toThrow(/Unicode scalar/)
        result = encode("unidentified", "é", 233)
        expect(result).toBeInstanceOf(Uint8Array)
        expect([...encode("control_left", "", 0)]).toEqual([])
      } finally {
        native.destroyTerminal(handle)
        backend.destroy()
      }
      expect([...result!]).toEqual([...new TextEncoder().encode("é")])
    })

    test("an old addon missing native key encoding gives the existing rebuild guidance", () => {
      const native = loadGhosttyNative()
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const original = native.encodeKey
      try {
        Object.defineProperty(native, "encodeKey", { value: undefined, configurable: true, writable: true })
        expect(() => backend.encodeKey({ key: "a" })).toThrow(/predates encodeKey.*rebuild/s)
        expect(() => backend.encodeKey({ key: "a" })).toThrow(/cd packages\/ghostty-native && bash build\/build.sh/)
        native.encodeKey = (handle, keyTag) => original(handle, "press", keyTag, "i", 105, false, true, false, false)
        expect(() => backend.encodeKey({ key: "i", ctrl: true, action: "release" })).toThrow(/UnknownKeyTag/)
      } finally {
        Object.defineProperty(native, "encodeKey", { value: original, configurable: true, writable: true })
        backend.destroy()
      }
    })

    // Native text rules and lifecycle belong to the real addon, not a shared host encoder.
    test("encodes native paste on the same handle without callbacks or state changes", () => {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const other = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const onResponse = vi.fn()
      backend.onResponse = onResponse
      try {
        expect(backend.capabilities.extensions.has("paste-encoding")).toBe(true)
        expect([...backend.encodePaste("")]).toEqual([])
        expect(decoder.decode(backend.encodePaste("é中😀\t\n\r\r\n\x1b\x00"))).toBe("é中😀\t\r\r\r\r  ")
        backend.feed(encoder.encode("one\r\ntwo\r\nthree\x1b[?2004h\x1b[20h"))
        const before = {
          text: backend.getText(),
          cursor: backend.getCursor(),
          scrollback: backend.getScrollback(),
          lines: backend.getLines(),
          mode: backend.getMode("bracketedPaste"),
        }
        const result = backend.encodePaste("é中😀\t\n\r\r\n\x1b[201~\x00")
        expect(result).toBeInstanceOf(Uint8Array)
        expect(decoder.decode(result)).toBe("\x1b[200~é中😀\t\n\r\r\n [201~ \x1b[201~")
        expect(decoder.decode(backend.encodePaste(""))).toBe("\x1b[200~\x1b[201~")
        expect(decoder.decode(other.encodePaste("x\n"))).toBe("x\r")
        expect({
          text: backend.getText(),
          cursor: backend.getCursor(),
          scrollback: backend.getScrollback(),
          lines: backend.getLines(),
          mode: backend.getMode("bracketedPaste"),
        }).toEqual(before)
        expect(onResponse).not.toHaveBeenCalled()
        backend.feed(encoder.encode("\x1b[?2004l"))
        expect(decoder.decode(backend.encodePaste("x\n"))).toBe("x\r")
        backend.feed(encoder.encode("\x1b[?2004h"))
        backend.reset()
        expect(backend.getMode("bracketedPaste")).toBe(false)
        expect(decoder.decode(backend.encodePaste("x\n"))).toBe("x\r")
      } finally {
        backend.destroy()
        other.destroy()
      }
      expect(() => backend.encodePaste("x")).toThrow(/not initialized/)
      backend.init({ cols: 10, rows: 2 })
      try {
        expect(decoder.decode(backend.encodePaste("x\n"))).toBe("x\r")
      } finally {
        backend.destroy()
      }
      const uninitialized = createGhosttyNativeBackend()
      expect(() => uninitialized.encodePaste("x")).toThrow(/not initialized/)
    })

    test("native paste copies byte views and returns owned bytes, including empty input", () => {
      const native = loadGhosttyNative()
      const handle = native.createTerminal(10, 2, 100)
      const encoder = new TextEncoder()
      const backing = encoder.encode("!é中\n\x1b?")
      const original = backing.slice()
      let result: Uint8Array
      try {
        const view = backing.subarray(1, backing.length - 1)
        result = native.encodePaste(handle, view)
        expect(result).toBeInstanceOf(Uint8Array)
        expect([...result]).toEqual([...encoder.encode("é中\r ")])
        expect(backing).toEqual(original)
        expect([...native.encodePaste(handle, new Uint8Array())]).toEqual([])
        expect(() => native.encodePaste(handle, new Uint16Array([1]) as unknown as Uint8Array)).toThrow()
      } finally {
        native.destroyTerminal(handle)
      }
      expect([...result!]).toEqual([...encoder.encode("é中\r ")])
    })

    test("an old addon missing native paste gives the existing rebuild guidance", () => {
      const native = loadGhosttyNative()
      const backend = createGhosttyNativeBackend({ cols: 10, rows: 2 })
      const original = native.encodePaste
      try {
        Object.defineProperty(native, "encodePaste", { value: undefined, configurable: true, writable: true })
        expect(() => backend.encodePaste("x")).toThrow(/predates encodePaste.*rebuild it:/s)
        expect(() => backend.encodePaste("x")).toThrow(/cd packages\/ghostty-native && bash build\/build.sh/)
      } finally {
        Object.defineProperty(native, "encodePaste", { value: original, configurable: true, writable: true })
        backend.destroy()
      }
    })

    /**
     * @failure #32271: Ghostty emits every OSC 9;4 as a progress_report action (332b2aef stream.zig:2042-2043), but the
     * embedding forwarded it to a readonly handler that ignores it, so no reader saw the report Ghostty parsed.
     * @consumer Terminfo extensions.osc9-progress through osc-metadata getProgress
     */
    test("reads the engine-emitted OSC 9;4 report verbatim, null before the first", () => {
      const backend = createGhosttyNativeBackend({ cols: 20, rows: 3 })
      const feed = (data: string) => backend.feed(new TextEncoder().encode(data))
      try {
        expect(backend.capabilities.extensions.has("osc-metadata")).toBe(true)
        expect(backend.getProgress()).toBeNull()
        // Ghostty's parser rejects an unknown state digit (osc9.zig:186), so no report is emitted.
        feed("\x1b]9;4;x\x07")
        expect(backend.getProgress()).toBeNull()
        feed("\x1b]9;4;1;37\x07")
        const first = backend.getProgress()
        expect(first).toEqual({ state: 1, value: 37 })
        first!.value = 99
        expect(backend.getProgress()).toEqual({ state: 1, value: 37 })
        feed("\x1b]9;4;2;64\x07")
        expect(backend.getProgress()).toEqual({ state: 2, value: 64 })
        // remove and indeterminate carry no progress in Ghostty's report (osc9.zig:188), so value is null.
        feed("\x1b]9;4;3\x1b\\")
        expect(backend.getProgress()).toEqual({ state: 3, value: null })
        feed("\x1b]9;4;0\x07X")
        expect(backend.getProgress()).toEqual({ state: 0, value: null })
        expect(backend.getCell(0, 0).char).toBe("X")
      } finally {
        backend.destroy()
      }
    })

    /**
     * @failure #32272: Ghostty emits every OSC 9 and OSC 777 notify as a show_desktop_notification action
     * (332b2aef stream.zig:2022-2027), but the embedding forwarded it to a readonly handler that ignores it
     * (stream_readonly.zig:187), so no reader saw the toasts Ghostty parsed.
     * @consumer Terminfo extensions.notifications and extensions.osc777-notify through osc-metadata getToasts
     */
    test("stores every engine-emitted toast verbatim and in order; init empties it", () => {
      const backend = createGhosttyNativeBackend({ cols: 20, rows: 3 })
      const feed = (data: string) => backend.feed(new TextEncoder().encode(data))
      try {
        expect(backend.getToasts()).toEqual([])
        // Non-toast sequences of both families store nothing: ConEmu progress, and an rxvt extension other than notify.
        feed("\x1b]9;4;0\x07\x1b]777;preexec\x07")
        expect(backend.getToasts()).toEqual([])
        // Ghostty requires the title separator for 777 notify (rxvt_extension.zig:30-34), so this stores nothing.
        feed("\x1b]777;notify;lonely\x07")
        expect(backend.getToasts()).toEqual([])
        feed("\x1b]9;nine body\x07")
        feed("\x1b]777;notify;T777;B777\x1b\\")
        feed("\x1b]777;notify;;empty title\x07X")
        // OSC 9 builds title "" (osc9.zig:279-281); 777 keeps its title, an empty one stays "".
        const toasts = backend.getToasts()
        expect(toasts).toEqual([
          { title: "", body: "nine body" },
          { title: "T777", body: "B777" },
          { title: "", body: "empty title" },
        ])
        toasts[0]!.body = "mutated"
        // The type is readonly; the runtime array is a copy the caller may change without touching the store.
        ;(toasts as { title: string | null; body: string }[]).pop()
        expect(backend.getToasts()).toHaveLength(3)
        expect(backend.getToasts()[0]).toEqual({ title: "", body: "nine body" })
        expect(backend.getCell(0, 0).char).toBe("X")
        backend.init({ cols: 20, rows: 3 })
        expect(backend.getToasts()).toEqual([])
      } finally {
        backend.destroy()
      }
      expect(() => backend.getToasts()).toThrow("not initialized")
    })

    // Cell and style readback cannot catch an engine title event dropped by the embedding.
    test.each([
      { name: "inert control", steps: [{ data: "X", title: "" }] },
      { name: "OSC 2 title", steps: [{ data: "\x1b]2;terminfo-title-control\x07X", title: "terminfo-title-control" }] },
      {
        name: "replacement title",
        steps: [
          { data: "\x1b]2;first-title\x07", title: "first-title" },
          { data: "\x1b]2;second-title\x07X", title: "second-title" },
        ],
      },
    ])("reads the engine window title: $name", ({ steps }) => {
      const backend = createGhosttyNativeBackend({ cols: 20, rows: 3 })
      try {
        for (const step of steps) {
          backend.feed(new TextEncoder().encode(step.data))
          expect(backend.getTitle()).toBe(step.title)
        }
        expect(backend.getCell(0, 0).char).toBe("X")
      } finally {
        backend.destroy()
      }
    })

    test("native unknown mode readback is null rather than a measured false", () => {
      const native = loadGhosttyNative()
      const handle = native.createTerminal(20, 3, 0)
      try {
        expect(native.getMode(handle, "cursorVisible")).toBe(true)
        expect(native.getMode(handle, "untracked-mode")).toBeNull()
      } finally {
        native.destroyTerminal(handle)
      }
    })

    test.each([
      ["altScroll", 1007],
      ["syncOutput", 2026],
      ["colorSchemeReporting", 2031],
      ["smoothScroll", 4],
    ] as const)("%s follows the native private-mode set/reset state", (mode, number) => {
      const backend = createGhosttyNativeBackend({ cols: 20, rows: 3 })
      try {
        backend.feed(new TextEncoder().encode(`\x1b[?${number}l`))
        expect(backend.getMode(mode)).toBe(false)
        backend.feed(new TextEncoder().encode(`\x1b[?${number}h`))
        expect(backend.getMode(mode)).toBe(true)
        if (mode === "smoothScroll") expect(backend.getMode("insertMode")).toBe(false)
        backend.feed(new TextEncoder().encode(`\x1b[?${number}l`))
        expect(backend.getMode(mode)).toBe(false)
      } finally {
        backend.destroy()
      }
    })

    // Existing style cases never observe conceal, which is independent of inverse video.
    test("preserves conceal enable and reset state through native cell and row readback", () => {
      const backend = createGhosttyNativeBackend({ cols: 6, rows: 1 })
      try {
        backend.feed(new TextEncoder().encode("A\x1b[8mB\x1b[28mC\x1b[7mD"))
        expect(backend.getCell(0, 0).hidden).toBe(false)
        expect(backend.getCell(0, 1).hidden).toBe(true)
        expect(backend.getCell(0, 2).hidden).toBe(false)
        expect(backend.getCell(0, 3)).toMatchObject({ inverse: true, hidden: false })
        expect(
          backend
            .getLine(0)
            .slice(0, 4)
            .map((cell) => cell.hidden),
        ).toEqual([false, true, false, false])
        expect(
          backend
            .getLines()[0]!
            .slice(0, 4)
            .map((cell) => cell.hidden),
        ).toEqual([false, true, false, false])
        backend.reset()
        expect(backend.getCell(0, 0).hidden).toBe(false)
      } finally {
        backend.destroy()
      }
    })

    // Existing URI/color cases never observe SGR 53/55 through the native cell projection.
    test("preserves overline enable and reset state through native cell and row readback", () => {
      const backend = createGhosttyNativeBackend({ cols: 6, rows: 1 })
      try {
        backend.feed(new TextEncoder().encode("A\x1b[53mB\x1b[55mC\x1b[53mD\x1b[0mE"))
        expect(backend.getCell(0, 1).overline).toBe(true)
        expect(
          backend
            .getLine(0)
            .slice(0, 5)
            .map((cell) => cell.overline),
        ).toEqual([false, true, false, true, false])

        backend.reset()
        expect(backend.getCell(0, 0).overline).toBe(false)
        expect(backend.getLines().map((row) => row.map((cell) => cell.overline))).toEqual([Array(6).fill(false)])
      } finally {
        backend.destroy()
      }
    })

    // Visible-cell and counter tests miss the absolute-buffer contract once retained rows precede the active screen.
    test("reads retained rows across viewport changes, alternate screens, resize and page eviction", () => {
      const backend = createGhosttyNativeBackend({ cols: 80, rows: 24, scrollbackLimit: 65536 })
      const encode = (text: string) => new TextEncoder().encode(text)
      const markers = Array.from(
        { length: 36 },
        (_, row) => `S${String(row).padStart(2, "0")}${row === 1 || row === 25 ? "界e\u0301" : ""}`,
      )
      const uri = "https://example.test:8443/retained:row"
      const lineText = (row: number) =>
        backend
          .getLine(row)
          .map((cell) => cell.char)
          .join("")
          .trimEnd()
      try {
        expect(backend.getLines()).toHaveLength(24)
        expect(backend.getLine(23)).toHaveLength(80)
        expect(lineText(23)).toBe("")
        backend.feed(
          encode(
            markers
              .map((marker, row) =>
                row === 0 || row === 24
                  ? `\x1b[1;38;2;17;34;51m\x1b]8;;${uri}\x1b\\${marker}\x1b]8;;\x1b\\\x1b[0m`
                  : marker,
              )
              .join("\r\n"),
          ),
        )
        expect(backend.getScrollback()).toMatchObject({ totalLines: 36, screenLines: 24 })
        expect(lineText(0)).toBe("S00")
        expect(
          backend.getLines().map((line) =>
            line
              .map((cell) => cell.char)
              .join("")
              .trimEnd(),
          ),
        ).toEqual(markers)
        for (const row of [0, 1, 11, 12, 24, 25, 35]) {
          expect(lineText(row)).toBe(markers[row])
          expect(backend.getTextRange(row, 0, row, 3)).toBe(markers[row]!.slice(0, 3))
        }
        expect(backend.getTextRange(11, 0, 12, 3)).toBe("S11".padEnd(80) + "\nS12")
        expect(
          backend
            .getText()
            .split("\n")
            .map((line) => line.trimEnd()),
        ).toEqual(markers)
        for (const row of [0, 24]) {
          const styled = { char: "S", bold: true, fg: { r: 17, g: 34, b: 51 }, hyperlink: uri }
          expect(backend.getCell(row, 0)).toMatchObject(styled)
          expect(backend.getLine(row)[0]).toMatchObject(styled)
          expect(backend.getLines()[row]?.[0]).toMatchObject(styled)
        }
        for (const row of [1, 25]) {
          expect(backend.getCell(row, 3)).toMatchObject({ char: "界", wide: true })
          expect(backend.getCell(row, 5).char).toBe("e\u0301")
        }
        // A JavaScript absolute row must not truncate to native u16 and alias row zero.
        expect(backend.getCell(65536, 0).char).toBe("")
        backend.scrollViewport(-5)
        expect(backend.getScrollback().viewportTop).toBe(7)
        expect(lineText(0)).toBe("S00")
        expect(lineText(12)).toBe("S12")
        backend.scrollViewport(5)
        backend.feed(encode("\x1b[?1049h\x1b[HALT"))
        expect(backend.getMode("altScreen")).toBe(true)
        expect(backend.getScrollback()).toMatchObject({ totalLines: 24, screenLines: 24, viewportTop: 0 })
        expect(backend.getLines()).toHaveLength(24)
        expect(lineText(0)).toBe("ALT")
        expect(lineText(23)).toBe("")
        expect(backend.getText()).not.toContain("S00")
        backend.feed(encode("\x1b[?1049l"))
        expect(backend.getMode("altScreen")).toBe(false)
        expect(backend.getLines()).toHaveLength(36)
        expect(lineText(0)).toBe("S00")
        expect(lineText(12)).toBe("S12")
        backend.resize(60, 24)
        expect(backend.getLines()).toHaveLength(36)
        expect(backend.getLines().every((line) => line.length === 60)).toBe(true)
        expect(
          backend
            .getText()
            .split("\n")
            .map((line) => line.trimEnd()),
        ).toEqual(markers)
        // Ghostty caps history by page memory; compare actual retained rows rather than assuming a line cap.
        const later = Array.from({ length: 2000 }, (_, row) => `R${String(row).padStart(4, "0")}`)
        backend.feed(encode("\r\n" + later.join("\r\n")))
        const total = backend.getScrollback().totalLines
        expect(total).toBeLessThan(markers.length + later.length)
        expect(total).toBeGreaterThanOrEqual(24)
        const retained = [...markers, ...later].slice(-total)
        expect(
          backend.getLines().map((line) =>
            line
              .map((cell) => cell.char)
              .join("")
              .trimEnd(),
          ),
        ).toEqual(retained)
        expect(lineText(0)).toBe(retained[0])
        expect(lineText(total - 1)).toBe("R1999")
      } finally {
        backend.destroy()
      }
    })

    // Existing URI scroll tests observe cells, not the absolute buffer coordinate or its legacy mirror.
    test("reports absolute viewport rows through scrolling", () => {
      const backend = createGhosttyNativeBackend({ cols: 20, rows: 3 })
      try {
        expect(backend.getScrollback()).toEqual({
          viewportTop: 0,
          totalRows: 3,
          screenRows: 3,
          viewportOffset: 0,
          totalLines: 3,
          screenLines: 3,
        })
        backend.feed(new TextEncoder().encode("0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7"))
        const expectPosition = (top: number): void => {
          expect(backend.getScrollback()).toEqual({
            viewportTop: top,
            totalRows: 8,
            screenRows: 3,
            viewportOffset: top,
            totalLines: 8,
            screenLines: 3,
          })
        }
        expectPosition(5)
        backend.scrollViewport(-2)
        expectPosition(3)
        backend.scrollViewport(-100)
        expectPosition(0)
        backend.scrollViewport(100)
        expectPosition(5)
      } finally {
        backend.destroy()
      }
    })

    // Existing URI/blink tests never observe the distinct stored SGR 58/59 color.
    test("preserves indexed, truecolor and reset underline colors through the cell ABI", () => {
      const backend = createGhosttyNativeBackend({ cols: 6, rows: 1 })
      try {
        backend.feed(new TextEncoder().encode("\x1b[4;38;5;5mC\x1b[58;5;5mI\x1b[58;2;255;0;128mR\x1b[59mD\x1b[0m"))
        const palette5 = { r: 178, g: 148, b: 187 }
        expect(backend.getCell(0, 0)).toMatchObject({ char: "C", fg: palette5, underlineColor: null })
        expect(backend.getCell(0, 1)).toMatchObject({ char: "I", underline: "single", underlineColor: palette5 })
        expect(backend.getCell(0, 2).underlineColor).toEqual({ r: 255, g: 0, b: 128 })
        expect(backend.getCell(0, 3).underlineColor).toBeNull()
        expect(
          backend
            .getLine(0)
            .slice(0, 4)
            .map((cell) => cell.underlineColor),
        ).toEqual([null, palette5, { r: 255, g: 0, b: 128 }, null])
      } finally {
        backend.destroy()
      }
    })

    test("surfaces native cell-read errors and malformed URI metadata", () => {
      const native = loadGhosttyNative()
      const backend = createGhosttyNativeBackend()
      backend.init({ cols: 4, rows: 1 })
      const error = new Error("native read failed")
      const spies = [
        vi.spyOn(native, "getCell").mockImplementation(() => {
          throw error
        }),
        vi.spyOn(native, "getLine").mockImplementation(() => {
          throw error
        }),
        vi.spyOn(native, "getLines").mockImplementation(() => {
          throw error
        }),
      ]
      try {
        expect(() => backend.getCell(0, 0)).toThrow(error)
        expect(() => backend.getLine(0)).toThrow(error)
        expect(() => backend.getLines()).toThrow(error)
      } finally {
        spies.forEach((spy) => spy.mockRestore())
      }
      const actual = native.getCell
      const malformed = vi.spyOn(native, "getCell").mockImplementation(
        (handle, row, col) =>
          ({
            ...actual(handle, row, col),
            hyperlink: undefined,
          }) as unknown as ReturnType<typeof actual>,
      )
      try {
        expect(() => backend.getCell(0, 0)).toThrow(/hyperlink/)
      } finally {
        malformed.mockRestore()
        backend.destroy()
      }
    })

    test("preserves stored URI through cell, line and extension reads across buffer changes", () => {
      const backend = createGhosttyNativeBackend() as ReturnType<typeof createGhosttyNativeBackend> & HyperlinkExtension
      backend.init({ cols: 20, rows: 3 })
      const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
      const uri = "https://example.com:8443/a:b"
      try {
        feed(`A\x1b]8;id=explicit;${uri}\x1b\\LINK\x1b]8;;\x1b\\Z`)
        expect(backend.getCell(0, 1).hyperlink).toBe(uri)
        expect(backend.capabilities.extensions.has("hyperlinks")).toBe(true)
        expect(
          backend
            .getLine(0)
            .slice(0, 6)
            .map((cell) => cell.hyperlink),
        ).toEqual([null, uri, uri, uri, uri, null])
        expect(Array.from({ length: 6 }, (_, col) => backend.getHyperlinkAt(0, col))).toEqual([
          null,
          uri,
          uri,
          uri,
          uri,
          null,
        ])
        const saved = backend.getCell(0, 1).hyperlink
        feed("\x1b[?1049h\x1b[H\x1b]8;;https://alt.example/\x1b\\Q\x1b]8;;\x1b\\")
        expect(backend.getHyperlinkAt(0, 0)).toBe("https://alt.example/")
        feed("\x1b[?1049l")
        expect(backend.getHyperlinkAt(0, 1)).toBe(uri)
        backend.resize(24, 4)
        expect(backend.getHyperlinkAt(0, 1)).toBe(uri)
        feed("\x1b[2J\x1b[Hplain")
        expect(backend.getHyperlinkAt(0, 1)).toBeNull()
        expect(saved).toBe(uri)
        backend.reset()
        backend.resize(20, 3)
        feed(`\x1b]8;;${uri}\x1b\\HIST\x1b]8;;\x1b\\\r\nmiddle\r\nlast\r\nbottom`)
        const firstScreenRow = backend.getScrollback().totalLines - backend.getScrollback().screenLines
        expect(backend.getCell(firstScreenRow, 0)).toMatchObject({ char: "m", hyperlink: null })
        expect(backend.getCell(0, 0)).toMatchObject({ char: "H", hyperlink: uri })
        backend.scrollViewport(-1)
        expect(backend.getCell(0, 0)).toMatchObject({ char: "H", hyperlink: uri })
        expect(backend.getHyperlinkAt(0, 0)).toBe(uri)
        expect(backend.getLine(0)[0]).toMatchObject({ char: "H", hyperlink: uri })
        backend.scrollViewport(1)
        expect(backend.getHyperlinkAt(firstScreenRow, 0)).toBeNull()
        expect(backend.getHyperlinkAt(0, 0)).toBe(uri)
      } finally {
        backend.destroy()
      }
      expect(() => backend.getHyperlinkAt(0, 0)).toThrow(/not initialized/)
    })

    test("reports all unset defaults, exact OSC overrides, resets and lifetime errors", () => {
      // The raw baseline read detects fabricated white/black before the public getter exists.
      const native = loadGhosttyNative()
      const handle = native.createTerminal(4, 1, 10)
      try {
        expect(native.getDefaultColors(handle)).toEqual({
          fg_r: -1,
          fg_g: -1,
          fg_b: -1,
          bg_r: -1,
          bg_g: -1,
          bg_b: -1,
          cursor_r: -1,
          cursor_g: -1,
          cursor_b: -1,
        })
      } finally {
        native.destroyTerminal(handle)
      }
      const backend = createGhosttyNativeBackend() as ReturnType<typeof createGhosttyNativeBackend> & {
        getDefaultColors(): { fg: Color | null; bg: Color | null; cursor: Color | null }
      }
      expect(() => backend.getDefaultColors()).toThrow(/not initialized/)
      backend.init({ cols: 4, rows: 1 })
      try {
        expect(backend.capabilities.extensions.has("default-colors")).toBe(true)
        const baseline = { fg: null, bg: null, cursor: null }
        expect(backend.getDefaultColors()).toEqual(baseline)
        const slots = ["fg", "bg", "cursor"] as const
        for (const [index, slot] of slots.entries()) {
          backend.feed(new TextEncoder().encode(`\x1b]${10 + index};rgb:12/34/56\x1b\\`))
          expect(backend.getDefaultColors()).toEqual({ ...baseline, [slot]: { r: 0x12, g: 0x34, b: 0x56 } })
          backend.feed(new TextEncoder().encode(`\x1b]${110 + index}\x1b\\`))
          expect(backend.getDefaultColors()).toEqual(baseline)
        }
      } finally {
        backend.destroy()
      }
      expect(() => backend.getDefaultColors()).toThrow(/not initialized/)
    })

    test("reports blink set and reset on distinct cells", () => {
      const backend = createGhosttyNativeBackend()
      backend.init({ cols: 4, rows: 1 })
      try {
        backend.feed(new TextEncoder().encode("\x1b[5mA\x1b[25mB"))
        expect(backend.getCell(0, 0).blink).toBe(true)
        expect(backend.getCell(0, 1).blink).toBe(false)
      } finally {
        backend.destroy()
      }
    })
  },
)

type NativeBackend = ReturnType<typeof createGhosttyNativeBackend>

describe.skipIf(nativeBuildError !== null)("Ghostty native: 30,000 reads of a full screen don't add 40 MB", () => {
  test.each([
    ["getText", 30_000, (backend: NativeBackend) => backend.getText()],
    ["getTextRange", 30_000, (backend: NativeBackend) => backend.getTextRange(0, 0, 23, 80)],
  ] as const)("%s", (_name, reads, read) => {
    const backend = createGhosttyNativeBackend()
    try {
      backend.init({ cols: 80, rows: 24 })
      backend.feed(new TextEncoder().encode("x".repeat(80 * 24)))
      const megabytes = (count: number) => {
        for (let i = 0; i < count; i++) read(backend)
        return process.memoryUsage().rss / 1e6
      }
      const before = megabytes(reads / 3)
      expect(megabytes(reads) - before).toBeLessThan(40)
    } finally {
      backend.destroy()
    }
  })
})

// @failure libghostty-vt reports unknown OSC numbers through its unknown_sequence callback, and this adapter left that
//   capture disabled, so OSC 633 and 633 E stayed To do for the native Ghostty library.
// @level l0
// @consumer Terminfo extensions.osc633-* and extensions.osc-633-vscode through osc-metadata getUnhandledSequences
describe.skipIf(nativeBuildError !== null)("Ghostty native unknown-sequence capture", () => {
  test("names the unimplemented OSC number and says nothing about a handled one", () => {
    const backend = createGhosttyNativeBackend({ cols: 80, rows: 24 })
    try {
      const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
      feed("\x1b]633;E;echo hi;id\x07")
      expect(backend.getUnhandledSequences()).toEqual([{ kind: "osc", code: "633" }])
      feed("\x1b]633;E;echo hi;id\x07")
      expect(backend.getUnhandledSequences(), "a repeated number is kept once").toEqual([{ kind: "osc", code: "633" }])
      feed("\x1b]0;a title\x07")
      expect(backend.getUnhandledSequences(), "a handled OSC adds nothing").toEqual([{ kind: "osc", code: "633" }])
      feed("\x1b]74000;x\x07")
      expect(
        backend.getUnhandledSequences().map((sequence) => sequence.code),
        "the whole number, not 7400",
      ).toEqual(["633", "74000"])
    } finally {
      backend.destroy()
    }
  })

  test.each([false, true])("names what Ghostty reads and refuses only in its log, as shipped: %s", (asShipped) => {
    const size = { cols: 80, rows: 24 }
    const [one, other] = [createGhosttyNativeBackend(size), createGhosttyNativeBackend(size)]
    try {
      for (const backend of [one, other]) backend.init({ ...size, asShipped })
      const feed = (text: string) => one.feed(new TextEncoder().encode(text))
      feed("\x1b]2;known\x07\x1b[!p\x1b[1 q\x1b]4;0;?\x07")
      expect(one.getUnhandledSequences(), "known commands").toEqual([])
      feed("\x1b[9 p\x1b[9%p\x1b]3008;start=x\x1b\\")
      const refused = [
        { kind: "csi", code: " p" },
        { kind: "csi", code: "%p" },
        { kind: "osc", code: "3008" },
      ]
      expect(one.getUnhandledSequences()).toEqual(refused)
      expect(other.getUnhandledSequences(), "another terminal's log").toEqual([])
    } finally {
      one.destroy()
      other.destroy()
    }
  })

  test.each([false, true])("hands OSC 5 over and does nothing with it, as shipped: %s", (asShipped) => {
    const size = { cols: 80, rows: 24 }
    const backend = createGhosttyNativeBackend(size)
    try {
      backend.init({ ...size, asShipped })
      let reply = ""
      backend.onResponse = (data) => (reply += new TextDecoder().decode(data))
      const feed = (text: string) => backend.feed(new TextEncoder().encode(text))
      const count = (name: string) => backend.getEngineEvents().find((event) => event.name === name)?.count ?? 0
      feed("\x1b]4;0;?\x07")
      expect([reply.startsWith("\x1b]4;0;rgb:"), count("color_operation"), count("color_operation.special")]).toEqual([
        true,
        1,
        0,
      ])
      reply = ""
      feed("\x1b]5;0;rgb:12/34/56\x07\x1b]5;0;?\x07\x1b]105\x07")
      expect([reply, count("color_operation"), count("color_operation.special")]).toEqual(["", 4, 3])
      expect(backend.getUnhandledSequences()).toEqual([])
    } finally {
      backend.destroy()
    }
  })
})
