/**
 * @failure A release emits another press when the adapter drops the key action.
 * @level l0
 * @consumer TerminalBackend.encodeKey
 * @testonly none
 */
import { expect, test } from "vitest"
import { createGhosttyBackend, initGhostty } from "../packages/ghostty/src/backend.ts"

test("ghostty-web sends Ctrl+I once across press and release", async () => {
  const backend = createGhosttyBackend(undefined, await initGhostty())
  backend.init({ cols: 80, rows: 24 })
  try {
    const key = { key: "i", ctrl: true }
    expect(new TextDecoder().decode(backend.encodeKey(key))).toBe("\x1b[105;5u")
    expect(backend.encodeKey({ ...key, action: "release" })).toHaveLength(0)
  } finally {
    backend.destroy()
  }
})
