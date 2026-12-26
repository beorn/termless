import type { Terminal } from "@xterm/xterm"
import { assertTerminalSize } from "../../../src/io/picture.ts"
import { compilePlaybackSource } from "./compile.ts"
import { createPlaybackController } from "./controller.ts"
import type { CompiledPlayback, TermlessPlayer, TermlessPlayerOptions } from "./types.ts"

export function createPlayerFactory(loadTerminal: () => typeof Terminal) {
  return function createTermlessPlayer(
    element: HTMLElement,
    source: string | CompiledPlayback,
    options: TermlessPlayerOptions = {},
  ): TermlessPlayer {
    const playback = typeof source === "string" ? compilePlaybackSource(source, options) : source
    assertTerminalSize(playback)
    const providedTerminal = options.terminal
    const terminal =
      providedTerminal ??
      new (loadTerminal())({
        cols: playback.cols,
        rows: playback.rows,
        convertEol: true,
        ...options.xtermOptions,
      })

    if (!providedTerminal) {
      terminal.open(element)
    }

    const controller = createPlaybackController(
      playback,
      {
        reset: () => terminal.reset(),
        resize: (cols, rows) => {
          assertTerminalSize({ cols, rows })
          terminal.resize(cols, rows)
        },
        write: (data) => terminal.write(data),
      },
      options,
    )

    const dispose = (): void => {
      controller.dispose()
      if (!providedTerminal) {
        terminal.dispose()
      }
    }

    const player: TermlessPlayer = {
      ...controller,
      dispose,
      terminal,
      playback,
    }

    if (options.autoplay ?? false) {
      void player.play()
    }

    return player
  }
}
