/**
 * @failure `record --compat -- <command>` changed the command's words on their way to the real terminal.
 * @level l2
 * @consumer Termless CLI users capturing a program in a real terminal app.
 * @testonly none
 */

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { buildWrapperScript } from "../../peekaboo/src/compat-screenshot.ts"
import { compatRecord } from "../src/record-cmd.ts"

const captured = vi.hoisted(() => ({ cmd: "" }))
vi.mock("@termless/peekaboo", () => ({
  compatScreenshot: async ({ cmd }: { cmd: string }) => {
    captured.cmd = cmd
    return { path: "unused.png", terminal: "ghostty" }
  },
}))

test.skipIf(process.platform === "win32")("--compat hands the program its words unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "termless-words-"))
  try {
    const words = [
      "plain",
      "two  spaces",
      "",
      "it's",
      '"quoted"',
      "$PWD",
      "*",
      "a;b",
      "back\\slash",
      "-n",
      "two\nlines",
    ]
    const show = join(dir, "show.mjs")
    writeFileSync(show, "process.stdout.write(JSON.stringify(process.argv.slice(2)))")
    await compatRecord([process.execPath, show, ...words], { cols: 80, rows: 24 })

    const home = join(dir, "home")
    mkdirSync(home)
    const script = join(dir, "wrapper.sh")
    writeFileSync(script, buildWrapperScript(captured.cmd, dir))
    const run = spawnSync("bash", [script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    })
    expect(JSON.parse(run.stdout)).toEqual(words)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
