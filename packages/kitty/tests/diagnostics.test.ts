/**
 * @failure A kitty diagnostic names an OSC or CSI rejection and the adapter reports no code, reports a code cut short
 * ("10x" as 10), or reads a changed native wording as silence.
 * @level l1
 * @consumer packages/kitty/src/backend.ts getUnhandledSequences (#45555)
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { DIAGNOSTIC_VERSION, unhandledFromDiagnostic } from "../src/diagnostics.ts"

const osc = (...codes: string[]) => codes.map((code) => ({ kind: "osc" as const, code }))
const read = (message: string) => unhandledFromDiagnostic(DIAGNOSTIC_VERSION, message)

describe("kitty's native diagnostic wording", () => {
  test("reads the single-code shapes", () => {
    expect(read("Unknown OSC escape code: 113")).toEqual(osc("113"))
    expect(read("Unknown OSC escape code: 59999;x")).toEqual(osc("59999"))
    expect(read("Ignoring OSC 633, use by Windows Terminal for VSCode actions")).toEqual(osc("633"))
  })

  test("reads a message that names several codes, so 6 and 106 are never missing", () => {
    expect(read("Ignoring OSC 5/105, unsupported")).toEqual(osc("5", "105"))
    // Kitty logs 6/106 once per process; the retained rows must still carry both, or a quiet run would read as handled.
    expect(read("Ignoring OSC 6/106, unsupported")).toEqual(osc("6", "106"))
    expect(read("Ignoring OSC 13,14,15,16 and 18, unsupported")).toEqual(osc("13", "14", "15", "16", "18"))
    expect(read("Ignoring OSC 60/61")).toEqual(osc("60", "61"))
  })

  test("reads a rejection kitty words with prose and no comma", () => {
    // Kitty 0.51.1 drops OSC 440 this way; without the reader a row that decided a No read as To do (#45555).
    expect(read("Ignoring OSC 440 used for audio by mintty")).toEqual(osc("440"))
    expect(read("Ignoring OSC 113 used for pointer foreground")).toEqual(osc("113"))
  })

  test("reads the CSI shape", () => {
    expect(read("Unknown CSI ( sequence with start and end modifiers: '1' '2'")).toEqual([{ kind: "csi", code: "12(" }])
    expect(read("Unknown CSI ( sequence with start and end modifiers: '\0' '2'")).toEqual([{ kind: "csi", code: "2(" }])
  })

  test("throws every time any part of the parameter is not digits", () => {
    for (const message of [
      "Unknown OSC escape code: 1a0",
      "Unknown OSC escape code: 10x",
      "Ignoring OSC 52x, unsupported",
      "Ignoring OSC 5/x, unsupported",
      // Prose is allowed to trail the list, never to carry digits of its own.
      "Ignoring OSC 440 used 2 times",
    ]) {
      // The same unreadable row throws on every read: a later measurement never sees a list that looks complete.
      expect(() => read(message), message).toThrow(/wording changed/u)
      expect(() => read(message), message).toThrow(/wording changed/u)
    }
  })

  test("throws every time kitty's wording changes", () => {
    // A wording that keeps the known opening but no longer parses: "Ignoring OSC codes 633, …".
    expect(() => read("Ignoring OSC codes 633, new wording")).toThrow(/Unrecognized kitty 0\.51\.1 diagnostic/u)
    expect(() => read("Ignoring OSC codes 633, new wording")).toThrow(/Unrecognized kitty 0\.51\.1 diagnostic/u)
    expect(() => unhandledFromDiagnostic("0.52.0", "Ignoring OSC 52, unsupported")).toThrow(
      /Diagnostics from kitty 0\.52\.0; this reader knows 0\.51\.1/u,
    )
    expect(() => unhandledFromDiagnostic("0.49.2", "Unknown OSC escape code: 113")).toThrow(
      /Diagnostics from kitty 0\.49\.2; this reader knows 0\.51\.1/u,
    )
    expect(unhandledFromDiagnostic("0.52.0", "Some unrelated native warning")).toEqual([])
    expect(unhandledFromDiagnostic("0.49.2", "Ignore anything")).toEqual([])
  })

  test("leaves a 0.51.1 warning that names no rejection quiet", () => {
    expect(read("Some unrelated native warning")).toEqual([])
    expect(read("kitty: warning: config value ignored")).toEqual([])
  })
})
