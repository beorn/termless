import { expect, test } from "vitest"
import { createGhosttyBackend, initGhostty } from "../packages/ghostty/src/backend.ts"

test("getUnhandledSequences names each control sequence Ghostty refuses, made-up ones too", async () => {
  const backend = createGhosttyBackend({ cols: 80, rows: 24 }, await initGhostty())
  backend.init({ cols: 80, rows: 24 })
  const report = (text: string) => {
    const before = backend.getUnhandledSequences().length
    backend.feed(new TextEncoder().encode(text))
    return backend
      .getUnhandledSequences()
      .slice(before)
      .map(({ kind, code }) => `${kind} ${code}`)
  }
  expect(report("\x1b[1 q\x1b[31mred")).toEqual([])
  expect(["\x1b[#P", "\x1b[9 p", "\x1b[12345%p", "\x1b[#Q", "\x1b[2*x"].map(report)).toEqual([
    ["csi #P"],
    ["csi  p"],
    ["csi %p"],
    ["csi #Q"],
    ["csi *2x"],
  ])
  backend.destroy()
})
