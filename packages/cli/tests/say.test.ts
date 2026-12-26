import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { formatInspectSummary } from "../src/inspect-cmd.ts"
import { redraw, visible } from "../src/say.ts"

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const clipboard = "\x1b]52;c;aGk=\x07"
const nameRefusedBySystem = process.platform === "win32"
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "termless-say-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(...args: string[]): string {
  const { stdout, stderr } = spawnSync("bun", [cli, ...args], { cwd: dir, encoding: "utf8" })
  return stdout + stderr
}

describe("a file's control characters are shown, never carried out", () => {
  test("inspect: in a setting", () => {
    writeFileSync(join(dir, "a.tape"), `Set Backend "x${clipboard}"\nType "hi"\n`)
    const out = run("inspect", "a.tape")
    expect(out).toContain("Backend: x\\x1b]52;c;aGk=\\x07")
    expect(out).not.toContain("\x1b]52")
  })

  test("inspect: in the name of a frame file, line breaks too", () => {
    const summary = formatInspectSummary({
      tapePath: "a.tape",
      backend: "vterm",
      commandCount: 0,
      frameDebounceMs: null,
      frameTrace: {
        dir: "a.frames",
        frameCount: 0,
        uniqueCount: 0,
        duplicateRatio: 0,
        durationMs: 0,
        files: ["a\nTape: b"],
      },
    })
    expect(summary.split("\n").at(-1)).toBe("Files: a\\nTape: b")
  })

  test("play: in the name of a screenshot", () => {
    mkdirSync(join(dir, "shots"))
    writeFileSync(join(dir, "a.tape"), `Screenshot shots/${clipboard}.png\n`)
    const out = run("play", "-b", "xtermjs", "a.tape")
    expect(out).toContain(nameRefusedBySystem ? "ENOENT" : "Screenshot saved: shots/\\x1b]52;c;aGk=\\x07.png")
    expect(out).not.toContain("\x1b]52")
  })

  test("an error that quotes the file", () => {
    writeFileSync(join(dir, "a.cast"), `{"version":"${JSON.stringify(clipboard).slice(1, -1)}"}\n`)
    const out = run("play", "a.cast")
    expect(out).toContain("Unsupported asciicast version: \\x1b]52;c;aGk=\\x07")
    expect(out).not.toContain("\x1b]52")
  })
})

test("a redrawn screen clears the user's terminal and adds nothing of its own", () => {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  try {
    redraw(`one\n${clipboard}`)
    expect(write.mock.calls).toEqual([["\x1b[2J\x1b[Hone\n\\x1b]52;c;aGk=\\x07"]])
  } finally {
    write.mockRestore()
  }
})

test("line breaks, tabs and other scripts stay as they are", () => {
  expect(visible("a\tb\nč 語 👍")).toBe("a\tb\nč 語 👍")
  expect(visible("\r\x7f\x9b")).toBe("\\x0d\\x7f\\x9b")
})
