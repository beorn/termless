import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createRecording, micros, writeRecording, type Recording } from "../../../src/index.ts"
import { parseTape } from "../../../src/recording/tape/parser.ts"
import { compareAction } from "../src/compare-cmd.ts"
import {
  compareSeparateOutputDir,
  playFrameReplayFromTape,
  playAction,
  resolveBackendNames,
  writeComparisonOutput,
} from "../src/play-cmd.ts"

vi.mock("../../../src/backend/backends.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/backend/backends.ts")>()
  const { createVt100Backend } = await import("../../vt100/src/backend.ts")
  return { ...actual, backend: async () => createVt100Backend() }
})

const catalog = {
  names: () => ["vterm", "ghostty", "alacritty", "vt100"],
  ready: (name: string) => name !== "alacritty",
}

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "")
}

describe("resolveBackendNames", () => {
  it("leaves unspecified backend selection to the player default", () => {
    expect(resolveBackendNames(undefined, catalog)).toBeUndefined()
  })

  it("parses comma-separated backend names", () => {
    expect(resolveBackendNames("vterm, ghostty", catalog)).toEqual(["vterm", "ghostty"])
  })

  it("expands all to installed ready backends", () => {
    expect(resolveBackendNames("all", catalog)).toEqual(["vterm", "ghostty", "vt100"])
  })

  it("deduplicates explicit and all-expanded backend names while preserving order", () => {
    expect(resolveBackendNames("vt100,all,vterm", catalog)).toEqual(["vt100", "vterm", "ghostty"])
  })

  it("reports a useful error when all has no ready backends", () => {
    expect(() =>
      resolveBackendNames("all", {
        names: () => ["native"],
        ready: () => false,
      }),
    ).toThrow("No installed, ready backends")
  })
})

describe("comparison output helpers", () => {
  it("treats a trailing-slash separate comparison output as a directory", () => {
    expect(compareSeparateOutputDir("./screens/")).toBe("./screens")
  })

  it("uses the parent directory when separate comparison output names a file", () => {
    expect(compareSeparateOutputDir("./comparison.svg")).toBe(".")
    expect(compareSeparateOutputDir("artifacts/comparison.svg")).toBe("artifacts")
  })

  it("rasterizes composed comparison SVG when the output extension is .png", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-"))
    try {
      const output = join(dir, "comparison.png")
      await writeComparisonOutput(
        output,
        '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#ff00ff"/></svg>',
      )

      expect(readFileSync(output).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it("documents native source precedence at the CLI help door", () => {
  const result = spawnSync("bun", [cli, "play", "--help"], { encoding: "utf8" })
  const stdout = stripAnsi(result.stdout)

  expect(result.status, result.stderr).toBe(0)
  expect(stdout).toContain("--source <track>")
  expect(stdout).toContain("auto prefers non-empty commands, then discloses io fallback")
  expect(stdout).toContain("termless play --source=io demo.tty")
})

describe("native Recording playback source", () => {
  function nativeRecording(dir: string, name: "commands.tty" | "io.ttyz", tracks: Pick<Recording, "commands" | "io">) {
    const path = join(dir, name)
    writeRecording(
      path,
      createRecording({
        cols: 20,
        rows: 4,
        durationMicros: micros(0),
        ...tracks,
      }),
    )
    return path
  }

  function captureConsole(): { logs: string[]; errors: string[] } {
    const logs: string[] = []
    const errors: string[] = []
    vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")))
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")))
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    return { logs, errors }
  }

  it("starts no shell and writes no picture that a recording asks for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      captureConsole()
      const marker = join(dir, "marker")
      const shell = nativeRecording(dir, "commands.tty", {
        commands: [
          { kind: "set", at: micros(0), key: "Shell", value: "bash" },
          { kind: "type", at: micros(1), text: `touch ${marker}` },
          { kind: "key", at: micros(2), key: "Enter" },
          { kind: "sleep", at: micros(3), durationMicros: micros(500_000) },
        ],
      })
      await expect(playAction(shell, { speed: 0 })).rejects.toThrow(/"Set Shell"/)
      const picture = nativeRecording(dir, "io.ttyz", {
        commands: [{ kind: "screenshot", at: micros(0), path: marker }],
      })
      await expect(playAction(picture, { speed: 0 })).rejects.toThrow(/"Screenshot" with a path/)
      const result = spawnSync("bun", [cli, "play", shell], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(stripAnsi(result.stderr).trim()).toMatch(
        /^termless: generateTape: [^\n]*"Set Shell"[^\n]*own \.tape for that\.$/,
      )
      expect(existsSync(marker)).toBe(false)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("never reads anything but a .tape as the text of a tape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      captureConsole()
      const marker = join(dir, "marker")
      const opts = { backend: "vterm,xtermjs", mode: "separate" }
      for (const name of ["text.ttyz", "text.TTYZ", "text.cast", "text.CAST", "text.txt", "text"]) {
        writeFileSync(join(dir, name), `Set Shell bash\nSleep 300ms\nType "touch ${marker}"\nEnter\nSleep 500ms\n`)
        await expect(compareAction(join(dir, name), opts), name).rejects.toThrow()
        await expect(playAction(join(dir, name), { speed: 0 }), name).rejects.toThrow()
      }
      const shell = nativeRecording(dir, "commands.tty", {
        commands: [{ kind: "set", at: micros(0), key: "Shell", value: "bash" }],
      })
      await expect(compareAction(shell, opts)).rejects.toThrow(/"Set Shell"/)
      expect(existsSync(marker)).toBe(false)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("replaces links where a command picks the file name itself, the files they lead to stay", () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      const shot = nativeRecording(dir, "commands.tty", { commands: [{ kind: "screenshot", at: micros(0) }] })
      const runs: [string, string[]][] = [
        ["screenshot.png", ["play", shot]],
        ["vterm.png", ["compare", shot, "-b", "vterm,xtermjs", "--mode", "separate"]],
        ["out.gif", ["record", "--", "echo", "hi"]],
      ]
      for (const [name, args] of runs) {
        writeFileSync(join(dir, `mine-${name}`), "mine")
        symlinkSync(join(dir, `mine-${name}`), join(dir, name))
        const result = spawnSync("bun", [cli, ...args], { cwd: dir, encoding: "utf8", input: "" })
        expect(lstatSync(join(dir, name)).isFile(), `${name}: ${result.stderr}`).toBe(true)
        expect(readFileSync(join(dir, `mine-${name}`), "utf8"), name).toBe("mine")
      }
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes every -o file, wherever -o stands", () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-output-"))
    try {
      writeFileSync(join(dir, "demo.tape"), 'Type "hi"\nSleep 100ms\nScreenshot\n')
      const runs = [
        ["-o", "before.gif", "demo.tape"],
        ["demo.tape", "-o", "after.gif"],
        ["-o", "one.gif", "-o", "two.png", "demo.tape"],
      ]
      for (const args of runs) {
        const result = spawnSync("bun", [cli, "play", ...args], { cwd: dir, encoding: "utf8", input: "" })
        expect(result.status, result.stderr).toBe(0)
      }
      for (const name of ["before.gif", "after.gif", "one.gif", "two.png"])
        expect(readFileSync(join(dir, name)).length, name).toBeGreaterThan(0)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("records frames into a received folder without following its links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      captureConsole()
      const frames = join(dir, "t.frames")
      mkdirSync(frames)
      const names = ["index.jsonl", "manifest.json", "00001.png"]
      for (const name of names) {
        writeFileSync(join(dir, `mine-${name}`), "mine")
        symlinkSync(join(dir, `mine-${name}`), join(frames, name))
      }
      writeFileSync(join(dir, "f.tape"), `Set Frames "${frames}"\nType "hi"\nSleep 200ms\n`)
      await playAction(join(dir, "f.tape"), { speed: 0 })
      for (const name of names) {
        expect(lstatSync(join(frames, name)).isFile(), name).toBe(true)
        expect(readFileSync(join(dir, `mine-${name}`), "utf8"), name).toBe("mine")
      }
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("auto replays a .tty recording from non-empty commands without fallback disclosure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      const path = nativeRecording(dir, "commands.tty", {
        commands: [{ kind: "type", at: micros(0), text: "cmd-track" }],
      })
      const output = captureConsole()

      await playAction(path, { speed: 0 })

      expect(output.logs.join("\n")).toContain("cmd-track")
      expect(output.errors).toEqual([])
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("auto replays an io-only .ttyz recording and discloses the fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      const path = nativeRecording(dir, "io.ttyz", {
        commands: [],
        io: [{ at: micros(0), direction: "out", data: "io-track" }],
      })
      const output = captureConsole()

      await playAction(path, { speed: 0 })

      expect(output.logs.join("\n")).toContain("io-track")
      expect(output.errors).toEqual(["replaying from io (no commands present)"])
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("auto replays a dual-track .tty from commands through the CLI door", () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-cli-"))
    try {
      const path = nativeRecording(dir, "commands.tty", {
        commands: [{ kind: "type", at: micros(0), text: "cli-command-track" }],
        io: [{ at: micros(0), direction: "out", data: "cli-io-track" }],
      })

      const result = spawnSync("bun", [cli, "play", "--speed", "0", path], { encoding: "utf8" })

      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("cli-command-track")
      expect(result.stdout).not.toContain("cli-io-track")
      expect(result.stderr).not.toContain("replaying from io")
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("auto replays an io-only .ttyz through the CLI door and discloses the fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-cli-"))
    try {
      const path = nativeRecording(dir, "io.ttyz", {
        commands: [],
        io: [{ at: micros(0), direction: "out", data: "cli-io-track" }],
      })

      const result = spawnSync("bun", [cli, "play", "--speed", "0", path], { encoding: "utf8" })

      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("cli-io-track")
      expect(result.stderr).toContain("replaying from io (no commands present)")
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    [
      "commands" as const,
      "commands.tty" as const,
      { commands: [{ kind: "type" as const, at: micros(0), text: "forced-cmd" }] },
      "forced-cmd",
    ],
    [
      "io" as const,
      "io.ttyz" as const,
      { io: [{ at: micros(0), direction: "out" as const, data: "forced-io" }] },
      "forced-io",
    ],
  ])("honors a forced %s source when its track is non-empty", async (source, name, tracks, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      const path = nativeRecording(dir, name, tracks)
      const output = captureConsole()

      await playAction(path, { source, speed: 0 })

      expect(output.logs.join("\n")).toContain(expected)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    [
      "commands" as const,
      "io.ttyz" as const,
      { io: [{ at: micros(0), direction: "out" as const, data: "only-io" }] },
      "play --source=commands: recording has no non-empty commands track; use --source=io",
    ],
    [
      "io" as const,
      "commands.tty" as const,
      { commands: [{ kind: "type" as const, at: micros(0), text: "only-commands" }] },
      "play --source=io: recording has no non-empty io track; use --source=commands",
    ],
  ])("refuses forced %s when that track is absent", async (source, name, tracks, message) => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-native-"))
    try {
      const path = nativeRecording(dir, name, tracks)
      captureConsole()

      await expect(playAction(path, { source, speed: 0 })).rejects.toThrow(message)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it.each(["demo.tape", "demo.cast"])("refuses --source for non-native %s input", async (name) => {
  const dir = mkdtempSync(join(tmpdir(), "termless-play-source-scope-"))
  try {
    const path = join(dir, name)
    writeFileSync(path, "")

    await expect(playAction(path, { source: "io" })).rejects.toThrow(
      "play --source is only valid for native .tty/.ttyz recordings; omit it for .tape/.cast/stdin",
    )
  } finally {
    // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("frame replay", () => {
  // Frame-replay verbs print a user-facing `Frame replay saved: …` line; the
  // shared vitest setup fails on any console output, so suppress it (these
  // tests assert on the emitted GIF, not the chatter). Restored by the setup's
  // afterEach `vi.restoreAllMocks()`.
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  const onePixelPng = new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    ),
  )

  function writeTrace(dir: string): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "00001.png"), onePixelPng)
    writeFileSync(join(dir, "00002.png"), onePixelPng)
    // The manifest that makes the sidecar a valid .tty bundle.
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        ttyVersion: 1,
        recordingVersion: 1,
        cols: 0,
        rows: 0,
        durationMicros: 0,
        reproducible: false,
        members: [{ path: "index.jsonl", type: "frames", encoding: "trace-index" }],
      }),
    )
    writeFileSync(
      join(dir, "index.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          ts: 1000,
          iso: "2026-05-29T00:00:01.000Z",
          hash: "a",
          duplicate_of: null,
          bytes_in_since_last: 4,
          ansi_input_preview: "test",
          buffer: { cols: 1, rows: 1, cursor: { row: 0, col: 0 } },
          duration_since_prev_ms: 0,
          render_ms: 1,
          png: "00001.png",
        }),
        JSON.stringify({
          seq: 2,
          ts: 1042,
          iso: "2026-05-29T00:00:01.042Z",
          hash: "b",
          duplicate_of: null,
          bytes_in_since_last: 0,
          ansi_input_preview: "",
          buffer: { cols: 1, rows: 1, cursor: { row: 0, col: 0 } },
          duration_since_prev_ms: 42,
          render_ms: 1,
          png: "00002.png",
        }),
      ].join("\n") + "\n",
    )
  }

  it("renders a GIF from the tape's frame trace without executing the tape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-frames-"))
    try {
      const tapePath = join(dir, "demo.tape")
      const framesDir = join(dir, "demo.frames")
      const output = join(dir, "demo.gif")
      writeTrace(framesDir)
      writeFileSync(tapePath, 'Set Frames "./demo.frames"\nRequire "this-command-must-not-run"\n')

      const result = await playFrameReplayFromTape(tapePath, parseTape(readFileSync(tapePath, "utf-8")), {
        output: [output],
      })

      expect(result.framesDir).toBe(framesDir)
      expect(result.frameCount).toBe(2)
      expect(readFileSync(output).subarray(0, 6).toString("ascii")).toBe("GIF89a")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses the recorded frame trace for plain GIF output when the sidecar exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-frames-"))
    try {
      const tapePath = join(dir, "demo.tape")
      const framesDir = join(dir, "demo.frames")
      const output = join(dir, "demo.gif")
      writeTrace(framesDir)
      writeFileSync(tapePath, 'Set Frames "./demo.frames"\nExpect "this-text-never-appears" 1ms\n')

      await playAction(tapePath, { output: [output] })

      expect(readFileSync(output).subarray(0, 6).toString("ascii")).toBe("GIF89a")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("play compare", () => {
  it("delegates side-by-side canvas comparison through the play alias", async () => {
    const dir = mkdtempSync(join(tmpdir(), "termless-play-compare-"))
    const calls: Array<{ file: string; opts: { backend?: string; mode?: string; output?: string } }> = []
    try {
      const tapePath = join(dir, "demo.tape")
      const output = join(dir, "comparison.png")
      writeFileSync(tapePath, 'Set Width 8\nSet Height 3\nType "hi"\nScreenshot\n')
      vi.doMock("../src/compare-cmd.ts", () => ({
        compareAction: async (file: string, opts: { backend?: string; mode?: string; output?: string }) => {
          calls.push({ file, opts })
          writeFileSync(opts.output!, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        },
      }))

      await playAction(tapePath, {
        backend: "xtermjs,vt100",
        compare: "side-by-side",
        output: [output],
      })

      expect(calls).toEqual([{ file: tapePath, opts: { backend: "xtermjs,vt100", mode: "side-by-side", output } }])
      expect(readFileSync(output).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    } finally {
      vi.doUnmock("../src/compare-cmd.ts")
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
