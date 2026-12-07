/**
 * @failure  @termless/core/terminal starts loading a backend or the backend registry, so a consumer that imports it to
 *           keep backends out of its module graph (silvery ag-term, and through it the km daemon) gets them all back
 * @level    l1
 * @consumer #41726: silvery ag-term ansi/term.ts and strict-terminal-backends.ts; the xtermjs and ghostty backends
 * @testonly none
 */
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

describe("@termless/core/terminal", () => {
  test("exports the backend-free pieces", async () => {
    const terminal = await import("@termless/core/terminal")
    for (const name of [
      "createRow",
      "createScreenView",
      "createScrollbackView",
      "emulatorFromBackend",
      "pushWarning",
      "encodeKeyToAnsi",
      "scanMouseDecsetTracking",
    ] as const) {
      expect(typeof terminal[name], name).toBe("function")
    }
  })

  test("its module graph reaches no backend package and no backend registry", async () => {
    // The export's own target (package.json "./terminal"), by relative path: Bun on the Windows runner cannot resolve the
    // package's self-reference through import.meta.resolve, and the test above already proves the export resolves.
    const manifest = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
      exports: Record<string, unknown>
    }
    expect(manifest.exports["./terminal"]).toBe("./src/terminal/index.ts")
    const entry = fileURLToPath(new URL("../src/terminal/index.ts", import.meta.url))
    const build = await Bun.build({ entrypoints: [entry], target: "bun", metafile: true, throw: false } as Parameters<
      typeof Bun.build
    >[0])
    const inputs = (build as unknown as { metafile?: { inputs?: Record<string, unknown> } }).metafile?.inputs
    if (!build.success || inputs === undefined) {
      throw new Error(`${entry} did not build: ${build.logs.map((log) => String(log.message ?? log)).join("; ")}`)
    }
    // Bun reports metafile input paths with the platform separator; on Windows they are backslashed, so normalize
    // before matching or the checks below fail (endsWith) or pass vacuously (the backend filter).
    const graph = Object.keys(inputs).map((path) => path.replaceAll("\\", "/"))
    expect(
      graph.some((path) => path.endsWith("src/terminal/index.ts")),
      graph.join("\n"),
    ).toBe(true)
    expect(graph.filter((path) => /(^|\/)packages\//.test(path) || /(^|\/)src\/backend\//.test(path))).toEqual([])
  })
})
