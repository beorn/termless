/**
 * @failure A kitty diagnostic names an OSC or CSI rejection and the adapter reports no code, reports a code cut short
 * ("10x" as 10), or reads a changed native wording as silence.
 * @level l1
 * @consumer packages/kitty/src/backend.ts getUnhandledSequences (#45555)
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { DIAGNOSTIC_VERSION, unhandledFromDiagnostic, type DiagnosticWording } from "../src/diagnostics.ts"

const wording = (): DiagnosticWording => ({ checked: false })
const osc = (...codes: string[]) => codes.map((code) => ({ kind: "osc" as const, code }))
const read = (message: string, state: DiagnosticWording = wording()) =>
  unhandledFromDiagnostic(DIAGNOSTIC_VERSION, message, state)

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

  test("reads the CSI shape", () => {
    expect(read("Unknown CSI ( sequence with start and end modifiers: '1' '2'")).toEqual([{ kind: "csi", code: "12(" }])
    expect(read("Unknown CSI ( sequence with start and end modifiers: '\0' '2'")).toEqual([{ kind: "csi", code: "2(" }])
  })

  test("reports no code when any part of the parameter is not digits, and says so once", () => {
    for (const message of [
      "Unknown OSC escape code: 1a0",
      "Unknown OSC escape code: 10x",
      "Ignoring OSC 52x, unsupported",
      "Ignoring OSC 5/x, unsupported",
    ]) {
      const state = wording()
      expect(() => read(message, state), message).toThrow(/wording changed/u)
      expect(state.checked, "the guard fires once").toBe(true)
      // The same unreadable row a second time is ignored rather than throwing again.
      expect(read(message, state)).toEqual([])
    }
  })

  test("throws once when kitty's wording changes, then stays quiet", () => {
    const state = wording()
    // A wording that keeps the known opening but no longer parses: "Ignoring OSC codes 633, …".
    expect(() => read("Ignoring OSC codes 633, new wording", state)).toThrow(/Unrecognized kitty 0\.51\.1 diagnostic/u)
    expect(state.checked).toBe(true)
    expect(read("Ignoring OSC codes 633, new wording", state)).toEqual([])
    // A version we are not pinned to decides nothing, and does not touch the guard.
    const other = wording()
    expect(read("Some unrelated native warning", other)).toEqual([])
    expect(unhandledFromDiagnostic("0.49.2", "Ignore anything", other)).toEqual([])
    expect(other.checked).toBe(false)
  })
})
