import { describe, expect, test, vi } from "vitest"
import { createXtermBackend } from "../packages/xtermjs/src/index.ts"
import { createPlayerFactory } from "../packages/web-player/src/player.ts"
import { parseAsciicast } from "../src/recording/asciicast/reader.ts"
import { readAsciicast } from "../src/recording/asciicast/io-codec.ts"
import { replayJournal } from "../src/recording/journal-replay.ts"
import { micros } from "../src/recording/recording.ts"
import { emulatorFromBackend } from "../src/terminal/io-compat.ts"
import { createTerminal } from "../src/terminal/terminal.ts"

const refused = [
  ["huge", 1_000_000_000, 24],
  ["too many cells", 60_000, 60_000],
  ["just over the longest side", 65_536, 2],
  ["zero", 0, 24],
  ["a fraction", 80.5, 24],
  ["negative", 80, -1],
  ["not a number", Number.NaN, 24],
] as const

const stub = () => {
  const backend = createXtermBackend()
  const init = vi.spyOn(backend, "init").mockImplementation(() => {})
  const resize = vi.spyOn(backend, "resize").mockImplementation(() => {})
  return { backend, init, resize }
}

describe.each(refused)("a terminal size that is %s never reaches an engine", (_name, cols, rows) => {
  test("when a terminal is created or resized", () => {
    const { backend, init, resize } = stub()
    expect(() => createTerminal({ backend, cols, rows })).toThrow("terminal size")
    expect(init).not.toHaveBeenCalled()
    const terminal = createTerminal({ backend, cols: 80, rows: 24 })
    expect(() => terminal.resize(cols, rows)).toThrow("terminal size")
    expect(resize).not.toHaveBeenCalled()
    expect([terminal.cols, terminal.rows]).toEqual([80, 24])
  })

  test("when a recording is replayed through a backend", () => {
    const { backend, resize } = stub()
    const emulator = emulatorFromBackend(backend, { cols: 80, rows: 24 })
    expect(() => emulator.apply({ at: micros(0), type: "control", control: "resize", size: { cols, rows } })).toThrow(
      "terminal size",
    )
    expect(() => replayJournal({ size: { cols, rows }, events: [] }, backend)).toThrow("terminal size")
    const events = [{ kind: "resize" as const, offset: 0, at: 0, size: { cols, rows } }]
    expect(() => replayJournal({ events }, backend)).toThrow("terminal size")
    expect(resize).not.toHaveBeenCalled()
  })

  test("when an asciicast names it", () => {
    const header = JSON.stringify({ version: 2, width: cols, height: rows })
    expect(() => parseAsciicast(header)).toThrow("terminal size")
  })

  test("when the web player is given it", async () => {
    const playback = { format: "asciicast" as const, cols, rows, durationMs: 0, events: [], warnings: [] }
    const terminal = { reset: vi.fn(), resize: vi.fn(), write: vi.fn() }
    expect(() => createPlayerFactory(vi.fn())({} as HTMLElement, playback, { terminal: terminal as never })).toThrow(
      "terminal size",
    )
    const events = [{ at: 0, type: "resize" as const, cols, rows }]
    const player = createPlayerFactory(vi.fn())(
      {} as HTMLElement,
      { ...playback, cols: 80, rows: 24, events },
      { terminal: terminal as never },
    )
    await expect(player.play({ speed: Infinity })).rejects.toThrow("terminal size")
    expect(terminal.resize.mock.calls).toEqual([[80, 24]])
  })
})

test("an asciicast's resize event is held to the same limit", () => {
  const cast = (size: string) => `{"version":2,"width":80,"height":24}\n[1,"r","${size}"]`
  expect(() => readAsciicast(cast("999999999x24"))).toThrow("terminal size")
  expect(() => readAsciicast(cast("0x24"))).toThrow("terminal size")
  expect(() => readAsciicast(cast("120x40"))).not.toThrow()
})

test("the largest side and a long page still work", () => {
  const { backend, init } = stub()
  createTerminal({ backend, cols: 1, rows: 65_535 })
  createTerminal({ backend, cols: 200, rows: 20_000 })
  expect(init).toHaveBeenCalledTimes(2)
})
