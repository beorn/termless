/**
 * @failure The adapter answers or draws something the original vt100.js doesn't, so a library is measured by what we add.
 * @level l0
 * @consumer Terminfo's library results (#48916).
 * @testonly none
 */
import { expect, test } from "vitest"
import { createVt100Screen } from "vt100.js"
import { createVt100Backend } from "../src/backend.ts"

const trimmed = (text: string) => text.replace(/ +$/gm, "")

test.each([
  ["its own answers", "\x1b[c\x1b[6n"],
  ["colors asked for", "\x1b]10;?\x07\x1b]4;1;?\x07"],
  ["sizes asked for", "\x1b[14t\x1b[16t\x1b[18t"],
  ["text on a second screen", "one\x1b[?1049h\r\ntwo"],
])("%s: asShipped shows what the original package does", (_name, bytes) => {
  const data = new TextEncoder().encode(bytes)
  let own = ""
  const original = createVt100Screen({ cols: 80, rows: 24, onResponse: (reply) => (own += reply) })
  original.process(data)
  const backend = createVt100Backend({ cols: 80, rows: 24, asShipped: true })
  let ours = ""
  backend.onResponse = (reply) => (ours += new TextDecoder().decode(reply))
  backend.feed(data)
  expect({ replies: ours, text: trimmed(backend.getText()) }).toEqual({
    replies: own,
    text: trimmed(original.getText()),
  })
  expect(backend.capabilities.extensions.has("mouse-encoding")).toBe(false)
})
