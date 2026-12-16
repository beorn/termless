/**
 * Kitty's native diagnostic-parser rows as unhandled-sequence reports (#45555).
 *
 * Kitty 0.51.1 words a rejection in four shapes we know: "Unknown OSC escape code: 113", the same with a payload after
 * ";", "Ignoring OSC 633, use by Windows Terminal…" for codes kitty deliberately drops, and its CSI modifier form. A
 * rejection naming several codes ("Ignoring OSC 5/105", "6/106", "13,14,15,16 and 18", "60/61") is one message for all
 * of them. A code is reported only when its whole parameter is digits: "1a0" or "52x" is not code 1 or 52, it is a
 * wording we do not know, and the one-time guard below says so instead of quietly reporting a wrong number.
 */

export interface UnhandledSequence {
  readonly kind: "osc" | "csi"
  readonly code: string
}

/** The once-per-process wording guard: the first unrecognized diagnostic throws, later ones are ignored. */
export interface DiagnosticWording {
  checked: boolean
}

/** Kitty's version whose error wording this reader is pinned to. Other versions decide nothing. */
export const DIAGNOSTIC_VERSION = "0.51.1"

/** "633", "5/105", "6/106", "13,14,15,16 and 18", "60/61" — every member must be digits, or nothing is a code. */
function codes(parameter: string): string[] | undefined {
  const parts = parameter.split(/\s*(?:\/|,|\band\b)\s*/u)
  return parts.every((part) => /^[0-9]+$/u.test(part)) ? parts : undefined
}

/**
 * Every report one native diagnostic row carries. A row we cannot read returns none; the first such row that still
 * names an OSC or CSI rejection throws once, because kitty changed its wording and a silent drop would read as
 * "handled" to whoever asked.
 */
export function unhandledFromDiagnostic(
  version: string,
  message: string,
  wording: DiagnosticWording,
): UnhandledSequence[] {
  if (version !== DIAGNOSTIC_VERSION) return []
  const unknown = /^Unknown OSC escape code: ([^;]*)(?:;[\s\S]*)?$/u.exec(message)
  if (unknown) {
    const parsed = codes(unknown[1]!)
    if (parsed) return parsed.map((code) => ({ kind: "osc" as const, code }))
  }
  const ignoring = /^Ignoring OSC (.+?)(?:, .*)?$/u.exec(message)
  if (ignoring) {
    const parsed = codes(ignoring[1]!)
    if (parsed) return parsed.map((code) => ({ kind: "osc" as const, code }))
  }
  const csi = /^Unknown CSI (.) sequence with start and end modifiers: '(.)' '(.)'$/u.exec(message)
  if (csi) {
    const [, final, start, end] = csi
    if (final !== undefined && start !== undefined && end !== undefined) {
      const modifier = (value: string) => (value === "\0" ? "" : value)
      return [{ kind: "csi", code: modifier(start) + modifier(end) + final }]
    }
  }
  // OSC 77119 is kitty's own bug: it logs "Ignoring OSC 7777" for it, naming a code nobody sent. Nothing here can turn
  // that row into an answer about OSC 7777, and nothing of ours sends 77119; the log names the wrong code, so the row
  // is read as the code kitty printed and never as an answer about another one.
  if (!wording.checked && /^(?:Unknown OSC|Ignoring OSC|Unknown CSI)\b/u.test(message)) {
    wording.checked = true
    throw new Error(
      `Unrecognized kitty ${DIAGNOSTIC_VERSION} diagnostic: ${JSON.stringify(message)}. ` +
        "The error wording changed; update packages/kitty/src/diagnostics.ts rather than dropping codes.",
    )
  }
  return []
}

/** Every report the retained rows carry, in feed order. */
export function unhandledFromDiagnostics(
  rows: readonly { readonly version: string; readonly message: string }[],
  wording: DiagnosticWording,
): UnhandledSequence[] {
  return rows.flatMap((row) => unhandledFromDiagnostic(row.version, row.message, wording))
}
