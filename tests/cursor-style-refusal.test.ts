/**
 * A reader that cannot observe cursor style must report null (unknown), never
 * invent "block". Terminfo's cursor.shape probe reads getCursor().style after
 * DECSCUSR; an invented block turns "not observable" into a wrong Unsupported
 * answer for the library under test.
 */
import { describe, test, expect, beforeAll } from "vitest"
import { createVt100Backend } from "../packages/vt100/src/backend.ts"
import { createXtermBackend } from "../packages/xtermjs/src/backend.ts"
import { createGhosttyBackend, initGhostty } from "../packages/ghostty/src/backend.ts"
import type { TerminalBackend } from "../src/terminal/types.ts"

let ghostty: Awaited<ReturnType<typeof initGhostty>>

beforeAll(async () => {
  ghostty = await initGhostty()
})

const readers: [string, () => TerminalBackend][] = [
  ["vt100", () => createVt100Backend()],
  ["xterm", () => createXtermBackend()],
  ["ghostty", () => createGhosttyBackend(undefined, ghostty)],
]

describe.each(readers)("%s cursor-style readback", (_name, create) => {
  test("DECSCUSR beam reports unknown, not an invented block", () => {
    const backend = create()
    backend.init({ cols: 80, rows: 24 })
    backend.feed(new TextEncoder().encode("\x1b[6 q"))
    expect(backend.getCursor().style).toBeNull()
    backend.destroy()
  })
})
