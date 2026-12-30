/**
 * @failure Our xterm.js adapter kept three things the library can do behind its own back: colour report requests were
 *   parsed and handed to the host, and nobody answered; the default colour slots (256 fg, 257 bg, 258 cursor) were
 *   dropped because the adapter took indices under 256 only; CSI 14 t and 16 t raised xterm.js's own renderer report
 *   event and headless had no host listening.
 * @level l0
 * @consumer Terminfo's library probes (LIST-A, #45555 part 1).
 * @testonly none
 */
import { describe, test, expect } from "vitest"
import { createXtermBackend } from "../src/backend.ts"

/** One backend and the bytes it answers with, as the terminal layer would collect them. */
function open(options: {
  cols: number
  rows: number
  pixelGeometry?: { cellWidth: number; cellHeight: number }
  winLines?: boolean
}) {
  const backend = createXtermBackend(options)
  const replies: string[] = []
  backend.onResponse = (data) => replies.push(new TextDecoder().decode(data))
  return {
    replies,
    feed: (text: string) => backend.feed(new TextEncoder().encode(text)),
    backend,
  }
}

describe("xterm.js colour reports (#45555)", () => {
  test("OSC 11 query is answered with the background the terminal has", () => {
    const { replies, feed, backend } = open({ cols: 80, rows: 24 })
    try {
      feed("\x1b]11;rgb:1111/2222/3333\x07")
      feed("\x1b]11;?\x07")
      expect(replies).toEqual(["\x1b]11;rgb:1111/2222/3333\x07"])
    } finally {
      backend.destroy()
    }
  })

  test("OSC 10 and 12 queries are answered, and each reset goes back to its default", () => {
    const { replies, feed, backend } = open({ cols: 80, rows: 24 })
    try {
      feed("\x1b]10;rgb:aaaa/bbbb/cccc\x07")
      feed("\x1b]10;?\x07")
      feed("\x1b]12;rgb:dddd/eeee/ffff\x07")
      feed("\x1b]12;?\x07")
      expect(replies).toEqual(["\x1b]10;rgb:aaaa/bbbb/cccc\x07", "\x1b]12;rgb:dddd/eeee/ffff\x07"])
      replies.length = 0
      feed("\x1b]110\x07")
      feed("\x1b]111\x07")
      feed("\x1b]112\x07")
      feed("\x1b]10;?\x07")
      feed("\x1b]11;?\x07")
      feed("\x1b]12;?\x07")
      // The resets go back to the defaults this adapter declares from PALETTE_256 (#c0c0c0 on #000000, cursor
      // #c0c0c0), answered in the same report form; the colours set above would fail every one of these. xterm.js's
      // own defaults are #ffffff on #000000, which headless does not paint.
      expect(replies).toEqual([
        "\x1b]10;rgb:c0c0/c0c0/c0c0\x07",
        "\x1b]11;rgb:0000/0000/0000\x07",
        "\x1b]12;rgb:c0c0/c0c0/c0c0\x07",
      ])
    } finally {
      backend.destroy()
    }
  })

  test("reset() puts the OSC 10, 11 and 12 slots back to their defaults", () => {
    const { replies, feed, backend } = open({ cols: 80, rows: 24 })
    try {
      feed("\x1b]10;rgb:aaaa/bbbb/cccc\x07")
      feed("\x1b]11;rgb:1111/2222/3333\x07")
      feed("\x1b]12;rgb:dddd/eeee/ffff\x07")
      backend.reset()
      replies.length = 0
      feed("\x1b]10;?\x07")
      feed("\x1b]11;?\x07")
      feed("\x1b]12;?\x07")
      expect(replies).toEqual([
        "\x1b]10;rgb:c0c0/c0c0/c0c0\x07",
        "\x1b]11;rgb:0000/0000/0000\x07",
        "\x1b]12;rgb:c0c0/c0c0/c0c0\x07",
      ])
    } finally {
      backend.destroy()
    }
  })

  test("OSC 4 query answers the palette entry it was set to, in the OSC 4 report form", () => {
    const { replies, feed, backend } = open({ cols: 80, rows: 24 })
    try {
      feed("\x1b]4;1;rgb:aaaa/bbbb/cccc\x07")
      feed("\x1b]4;1;?\x07")
      expect(replies).toEqual(["\x1b]4;1;rgb:aaaa/bbbb/cccc\x07"])
      replies.length = 0
      feed("\x1b]104;1\x07")
      feed("\x1b]4;1;?\x07")
      expect(replies).toEqual(["\x1b]4;1;rgb:8080/0000/0000\x07"])
    } finally {
      backend.destroy()
    }
  })
})

describe("xterm.js window operations (#45555)", () => {
  const geometry = { cellWidth: 8, cellHeight: 16 }

  test("CSI 14 t reports the declared text area in pixels", () => {
    const { replies, feed, backend } = open({ cols: 100, rows: 30, pixelGeometry: geometry })
    try {
      feed("\x1b[14t")
      expect(replies).toEqual(["\x1b[4;480;800t"])
    } finally {
      backend.destroy()
    }
  })

  test("CSI 16 t reports the declared cell size in pixels", () => {
    const { replies, feed, backend } = open({ cols: 80, rows: 24, pixelGeometry: geometry })
    try {
      feed("\x1b[16t")
      expect(replies).toEqual(["\x1b[6;16;8t"])
    } finally {
      backend.destroy()
    }
  })

  test("14 t and 16 t stay silent when no pixel geometry is declared", () => {
    // xterm.js still raises its report event; we are the host and have no size to declare, so we add nothing.
    const { replies, feed, backend } = open({ cols: 80, rows: 24 })
    try {
      feed("\x1b[14t")
      feed("\x1b[16t")
      expect(replies).toEqual([])
    } finally {
      backend.destroy()
    }
  })

  test("the answer follows xterm.js's own report event: a query that raises none gets none", () => {
    // CSI 14 ; 2 t asks for the whole window in pixels (the text area plus frame and scroll-bar, per xterm's ctlseqs),
    // which xterm.js marks "not implemented": InputHandler.windowOptions raises no report event when the second
    // parameter is 2, so the host has nothing to answer. If the library ever stops raising the event for 14t/16t, our
    // answer disappears with it.
    const { replies, feed, backend } = open({ cols: 100, rows: 30, pixelGeometry: geometry })
    try {
      feed("\x1b[14;2t")
      expect(replies).toEqual([])
    } finally {
      backend.destroy()
    }
  })
})

test("an underline keeps its form and color with history in front of it", () => {
  const { feed, backend } = open({ cols: 20, rows: 4 })
  try {
    feed(`${"line\r\n".repeat(17)}\x1b[4:3;58:2::255:0:0mX`)
    expect(backend.getCell(17, 0)).toMatchObject({
      char: "X",
      underline: "curly",
      underlineColor: { r: 255, g: 0, b: 0 },
    })
  } finally {
    backend.destroy()
  }
})

describe("xterm.js column switch (#45555)", () => {
  test("DECCOLM moves between 80 and 132 columns only when setWinLines is on", () => {
    const plain = open({ cols: 120, rows: 30 })
    try {
      plain.feed("\x1b[?3h")
      expect(plain.backend.getLine(0).length, "off by default").toBe(120)
    } finally {
      plain.backend.destroy()
    }
    const switched = open({ cols: 120, rows: 30, winLines: true })
    try {
      switched.feed("\x1b[?3h")
      expect(switched.backend.getLine(0).length).toBe(132)
      switched.feed("\x1b[?3l")
      expect(switched.backend.getLine(0).length).toBe(80)
    } finally {
      switched.backend.destroy()
    }
  })
})
