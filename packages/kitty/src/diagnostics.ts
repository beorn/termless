/**
 * Kitty's native diagnostic-parser rows as unhandled-sequence reports (#45555).
 *
 * Kitty 0.51.1 words a rejection in four shapes we know: "Unknown OSC escape code: 113", the same with a payload after
 * ";", "Ignoring OSC 633, use by Windows Terminal…" for codes kitty deliberately drops, the same with prose and no
 * comma ("Ignoring OSC 440 used for audio by mintty"), and its CSI modifier form. A rejection naming several codes
 * ("Ignoring OSC 5/105", "6/106", "13,14,15,16 and 18", "60/61") is one message for all of them. A code is reported
 * only when its whole parameter is digits and any prose after it holds no digits: "1a0" or "52x" is not code 1 or 52,
 * it is a wording we do not know, and the guard below throws on it every time instead of quietly reporting a wrong
 * number.
 */

export interface UnhandledSequence {
  readonly kind: "osc" | "csi"
  readonly code: string
}

/** Kitty's version whose error wording this reader is pinned to. */
export const DIAGNOSTIC_VERSION = "0.51.1"

const REJECTION = /^(?:Unknown OSC|Ignoring OSC|Unknown CSI)\b/u

/** "633", "5/105", "6/106", "13,14,15,16 and 18", "60/61" — every member must be digits, or nothing is a code. */
function codes(parameter: string): string[] | undefined {
  const parts = parameter.split(/\s*(?:\/|,|\band\b)\s*/u)
  return parts.every((part) => /^[0-9]+$/u.test(part)) ? parts : undefined
}

/**
 * The code list at the front of an "Ignoring OSC" parameter, with trailing prose allowed only when it starts on a
 * boundary and holds no digits: kitty drops OSC 440 as "Ignoring OSC 440 used for audio by mintty". A parameter whose
 * prose starts on the code itself ("52x", "5/x") is a wording we do not know and yields nothing, so the caller throws.
 */
function leadingCodes(parameter: string): string[] | undefined {
  const list = /^\s*([0-9]+(?:\s*(?:\/|,|\band\b)\s*[0-9]+)*)(.*)$/u.exec(parameter)
  if (!list) return undefined
  const rest = list[2]!
  if (rest !== "" && (!/^[\s,;]/u.test(rest) || /[0-9]/u.test(rest))) return undefined
  return codes(list[1]!)
}

/**
 * Every report one native diagnostic row carries. A row we cannot read returns none; such a row that still names an
 * OSC or CSI rejection throws every time, because kitty changed its wording and a silent drop would read as "handled"
 * to whoever asked.
 */
export function unhandledFromDiagnostic(version: string, message: string): UnhandledSequence[] {
  if (version !== DIAGNOSTIC_VERSION) {
    if (REJECTION.test(message)) {
      throw new Error(
        `Diagnostics from kitty ${version}; this reader knows ${DIAGNOSTIC_VERSION}. ` +
          `Unread rejection ${JSON.stringify(message)}; update packages/kitty/src/diagnostics.ts rather than dropping codes.`,
      )
    }
    return []
  }
  const unknown = /^Unknown OSC escape code: ([^;]*)(?:;[\s\S]*)?$/u.exec(message)
  if (unknown) {
    const parsed = codes(unknown[1]!)
    if (parsed) return parsed.map((code) => ({ kind: "osc" as const, code }))
  }
  const ignoring = /^Ignoring OSC (.*)$/u.exec(message)
  if (ignoring) {
    const parsed = leadingCodes(ignoring[1]!)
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
  if (REJECTION.test(message)) {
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
): UnhandledSequence[] {
  return rows.flatMap((row) => unhandledFromDiagnostic(row.version, row.message))
}
