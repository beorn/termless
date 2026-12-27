/**
 * @failure An adapter that doesn't know asShipped dropped it without a word, so our own additions were measured as the
 *   library's.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import { expect, test } from "vitest"
import { createAlacrittyBackend } from "../packages/alacritty/src/backend.ts"
import { createGhosttyNativeBackend } from "../packages/ghostty-native/src/backend.ts"
import { createGhosttyBackend } from "../packages/ghostty/src/backend.ts"
import { createKittyBackend } from "../packages/kitty/src/backend.ts"
import { createLibvtermBackend } from "../packages/libvterm/src/backend.ts"
import { resolve as resolvePeekaboo } from "../packages/peekaboo/src/index.ts"
import { createVt100RustBackend } from "../packages/vt100-rust/src/backend.ts"
import { createVt100Backend } from "../packages/vt100/src/backend.ts"
import { createVt220Backend } from "../packages/vt220/src/backend.ts"
import { createVtermBackend } from "../packages/vterm/src/backend.ts"
import { createWeztermBackend } from "../packages/wezterm/src/backend.ts"

const asShipped = { cols: 80, rows: 24, asShipped: true }

test.each([
  ["alacritty", createAlacrittyBackend],
  ["ghostty-native", createGhosttyNativeBackend],
  ["ghostty", createGhosttyBackend],
  ["kitty", createKittyBackend],
  ["libvterm", createLibvtermBackend],
  ["vt100-rust", createVt100RustBackend],
  ["vt100", createVt100Backend],
  ["vt220", createVt220Backend],
  ["vterm", createVtermBackend],
  ["wezterm", createWeztermBackend],
])("%s refuses asShipped, given at the start or at init", (name, create) => {
  const refusal = `${name} backend: asShipped is not supported`
  expect(() => create(asShipped)).toThrow(refusal)
  expect(() => create().init(asShipped)).toThrow(refusal)
})

test("peekaboo refuses it where it is asked for", async () => {
  await expect(resolvePeekaboo(asShipped)).rejects.toThrow("peekaboo backend: asShipped is not supported")
})
