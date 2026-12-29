/**
 * @failure An adapter that doesn't know asShipped dropped it without a word, so our own additions were measured as the
 *   library's.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import { expect, test } from "vitest"
import { createGhosttyBackend } from "../packages/ghostty/src/backend.ts"
import { createKittyBackend } from "../packages/kitty/src/backend.ts"
import { createWeztermBackend } from "../packages/wezterm/src/backend.ts"

const asShipped = { cols: 80, rows: 24, asShipped: true }

test.each([
  ["ghostty", createGhosttyBackend, "patched"],
  ["kitty", createKittyBackend, "clipboard"],
  ["wezterm", (options?: typeof asShipped) => createWeztermBackend(options, {} as never), "this adapter"], // an older native build
])("%s refuses asShipped, given at the start or at init", (name, create, reason) => {
  const refusal = new RegExp(`^${name} backend: asShipped is not supported.*${reason}`)
  expect(() => create(asShipped)).toThrow(refusal)
  expect(() => create().init(asShipped)).toThrow(refusal)
})
