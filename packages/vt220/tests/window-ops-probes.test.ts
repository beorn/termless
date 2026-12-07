/**
 * Historical DEC engines ignore window queries and preserve genuine DEC reports.
 * Split UTF-8 input continues through the engine's streaming decoder.
 */

import { describe, test, expect } from "vitest"
import { createVt220Backend } from "../src/backend.ts"
import type { TerminalBackend } from "../../../src/terminal/types.ts"

const CSI_4_TEXT_AREA_PIXELS_RE = /^\x1b\[4;(\d+);(\d+)t$/

async function probeBackend(backend: TerminalBackend, query: string): Promise<string[]> {
  backend.init?.({ cols: 80, rows: 24 })
  const responses: string[] = []
  backend.onResponse = (b: Uint8Array): void => {
    responses.push(new TextDecoder().decode(b))
  }
  backend.feed(new TextEncoder().encode(query))
  await new Promise<void>((r) => setTimeout(r, 50))
  return responses
}

describe("window-op probe responses — vt220 backend", () => {
  test("does not synthesize a constant-factor CSI 14t pixel response", async () => {
    const responses = await probeBackend(createVt220Backend(), "\x1b[14t")
    const pixelResponse = responses.find((r) => CSI_4_TEXT_AREA_PIXELS_RE.test(r))
    expect(pixelResponse, `unexpected synthetic CSI 4;h;w t response in ${JSON.stringify(responses)}`).toBeUndefined()
  })

  test("ignores CSI 18t and returns only subsequent DA1", async () => {
    const backend = createVt220Backend()
    const responses = await probeBackend(backend, "\x1b[18t\x1b[c")
    expect(responses.join("")).toBe("\x1b[?62;1;2;6;7;8;9c")

    backend.resize(132, 30)
    const resizedResponses: string[] = []
    backend.onResponse = (b: Uint8Array): void => {
      resizedResponses.push(new TextDecoder().decode(b))
    }
    backend.feed(new TextEncoder().encode("\x1b[18t\x1b[c"))
    expect(resizedResponses.join("")).toBe("\x1b[?62;1;2;6;7;8;9c")
  })

  test("keeps a DEC Multinational character split across chunks when a chunk contains CSI 18t (#41643)", () => {
    const backend = createVt220Backend({ cols: 80, rows: 24 })
    const responses: string[] = []
    backend.onResponse = (b: Uint8Array): void => {
      responses.push(new TextDecoder().decode(b))
    }

    // "é" (U+00E9, inside vt220.js's 0xA0-0xFF) is [0xc3, 0xa9] in UTF-8. Split it across two feed() calls
    // where the second chunk also contains CSI 18t followed by "!".
    backend.feed(new Uint8Array([0xc3]))
    backend.feed(new Uint8Array([0xa9, 0x1b, 0x5b, 0x31, 0x38, 0x74, 0x21]))

    expect(backend.getCell(0, 0).char).toBe("é")
    expect(backend.getCell(0, 1).char).toBe("!")
    expect(responses).toEqual([])
  })
})
