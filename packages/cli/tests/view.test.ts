/**
 * `termless view` — the view verb. Scrub mode writes a self-contained
 * `viewer.html`; animate mode (`--format gif`) writes a GIF.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { packRecording } from "../../../src/index.ts"
import { viewAction } from "../src/view-cmd.ts"

// `viewAction` is a CLI verb — it intentionally writes user-facing progress
// (`Viewer: …`, `Saved: …`) and error (`Error: …`) lines to the console. The
// shared vitest setup fails any test that emits console output, so suppress it
// here (these tests assert on files / exit code, not the chatter). Spying also
// overrides the setup's capture spy so the guard sees no output. Restored
// automatically by the setup's afterEach `vi.restoreAllMocks()`.
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

const here = dirname(fileURLToPath(import.meta.url))
/** The legacy frame-trace fixture — a bare `index.jsonl` + `00001.png`. */
const FIXTURE = join(here, "../../../tests/fixtures/legacy-frame-trace")

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "view-cmd-test-"))
}

/** Upgrade a copied legacy fixture into a valid `.tty` bundle: add the manifest. */
function addManifest(dir: string): void {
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
}

describe("termless view — scrub mode (default)", () => {
  it("writes a self-contained viewer.html alongside a frame-trace recording", async () => {
    const dir = tmp()
    try {
      const recording = join(dir, "trace")
      cpSync(FIXTURE, recording, { recursive: true })
      addManifest(recording)

      await viewAction({ recording })

      const viewer = join(recording, "viewer.html")
      expect(existsSync(viewer)).toBe(true)
      const html = readFileSync(viewer, "utf-8")
      expect(html.toLowerCase()).toContain("<!doctype html>")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("termless view — a received folder", () => {
  it("replaces a link beside the archive, the file it leads to stays", async () => {
    const dir = tmp()
    try {
      const bundle = join(dir, "s.tty")
      cpSync(FIXTURE, bundle, { recursive: true })
      addManifest(bundle)
      packRecording(bundle, join(dir, "s.ttyz"))
      writeFileSync(join(dir, "mine.txt"), "mine")
      const viewer = join(dir, "s.viewer.html")
      symlinkSync(join(dir, "mine.txt"), viewer)
      await viewAction({ recording: join(dir, "s.ttyz") })
      expect(readFileSync(join(dir, "mine.txt"), "utf-8")).toBe("mine")
      expect(lstatSync(viewer).isFile()).toBe(true)
    } finally {
      // raw-delete-allow: test fixture cleanup is physically contained by mkdtempSync.
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("termless view — animate mode (--format)", () => {
  it("rejects --format gif without an output path", async () => {
    const dir = tmp()
    const prevExit = process.exitCode
    try {
      const recording = join(dir, "trace")
      cpSync(FIXTURE, recording, { recursive: true })

      await viewAction({ recording, format: "gif" })
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = prevExit
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects an unsupported animation format", async () => {
    const dir = tmp()
    const prevExit = process.exitCode
    try {
      const recording = join(dir, "trace")
      cpSync(FIXTURE, recording, { recursive: true })

      await viewAction({ recording, format: "apng", output: join(dir, "out.apng") })
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = prevExit
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("encodes a recording's frames into a GIF", async () => {
    const dir = tmp()
    try {
      const recording = join(dir, "trace")
      cpSync(FIXTURE, recording, { recursive: true })
      addManifest(recording)
      const out = join(dir, "demo.gif")

      await viewAction({ recording, format: "gif", output: out })

      expect(existsSync(out)).toBe(true)
      // GIF89a magic header.
      const head = readFileSync(out).subarray(0, 6).toString("latin1")
      expect(head).toBe("GIF89a")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
