# Changelog

## [Unreleased]

### Changed

- CLI help, MCP tool descriptions, and assertion error text match the current
  commands, backends, and defaults.

## 0.16.1 - 2026-12-30

### Changed

- The guides now start with npm and are corrected in 38 places.

### Fixed

- `termless play -o demo.gif demo.tape` writes the GIF. It took the tape as a
  second output and only printed the help. For several outputs repeat `-o`.
- `termless record -- <command>` works after installing only `@termless/cli`:
  the CLI brings `@termless/ghostty`, which draws the recording.
- `npm install @termless/cli` goes through while a release is only partly on npm:
  `@termless/core` accepts every `@termless/ghostty` from 0.15.5 on.

## 0.16.0 - 2026-12-30

### Added

- `asShipped: true` in the options of a terminal runs a library with the
  settings it ships, and the adapter adds nothing of its own: no switched-on
  option, no reply, no record. For xterm.js, libvterm, vterm.js, vt100.js,
  vt220.js, Alacritty, WezTerm, Ghostty (native), vt100 (Rust) and Peekaboo.
  Ghostty web and Kitty refuse it with an error that says why.
- `getUnhandledSequences()` names more of what a library refuses: with
  Alacritty and WezTerm control sequences besides OSC commands, with xterm.js
  and both Ghostty backends what the library mentions only in its own log.
- `getEngineEvents()` in Alacritty and Ghostty (native) lists every event the
  engine sent to its app, by name and count.
- A key can be released: `encodeKey` takes `action: "release"`. Ghostty, Kitty
  and WezTerm encode it; a backend that can't throws an error.
- The Kitty backend answers the OSC 7501 question from Kitty's own status store.
- `getScrollback()` with xterm.js also says how many rows the alternate screen
  has (`alternateRows`).

### Changed

- WezTerm: OSC 3, 5, 6, 46, 50 and 51 are listed by `getUnhandledSequences()`.
  The parser names them and does nothing with them.
- `termless record --compat -- <command>` hands the program its words exactly as
  given, empty ones and double spaces included. To run a shell line, name the
  shell: `-- sh -c "…"`.
- Needs silvery 0.34.0 or newer where it's used with silvery.

### Fixed

- With the packages from npm, libvterm, Alacritty, WezTerm, vt100 (Rust) and
  Ghostty (native) load by name: `backend("alacritty")` and
  `termless record -b alacritty`. The core looked for their files in its own
  folder.
- `termless --version` shows the installed version. It always said 0.3.1.
- xterm.js: the cursor's shape is right after the program changes it, and an
  underline keeps its form and color when there is history in front of it.
- vt100 (Rust): the mouse encoding the library has stored can be read.
- Kitty: a capital letter with Shift is encoded.
- A backend that is built through Nix also builds when Termless stands in a
  folder with a space in its name.

## 0.15.5 - 2026-12-26

### Security

- With the libvterm and alacritty backends a few kilobytes of output could keep
  the process busy for many seconds or take any amount of memory, by asking for
  a large clipboard again and again. The replies to one `feed` now stop at
  8 MiB. A query beyond that gets no reply and is listed by
  `getUnhandledSequences()` as OSC 52.

### Fixed

- The ghostty-native backend lost the memory of every text it returned: about
  4 KB for each `getText()` of a full 80 by 24 screen.

## 0.15.4 - 2026-12-26

### Security

- With the wezterm backend a program's output could open any local file and
  delete one in a temporary folder or shared memory, by naming it as a picture.
  The kitty backend could delete shared memory the same way. Both now take a
  picture's data only from the output itself and answer anything else with an
  error.
- With the wezterm backend one small picture could end the whole process, or keep
  it busy for minutes. A picture that has no place is now left out: the terminal
  has no cell size in pixels, the part to show or to copy is empty or outside, or
  it would cover over a million cells or take over 100 MB. One larger than the
  terminal is fitted without a rounding error.
- The colours of a theme can no longer add elements to an exported SVG.
- The command line printed control characters from a received file as they were:
  a setting, a file name or an error that quotes one could write to the
  clipboard or change the window. They are now shown, such as `\x1b`.
- A recording could ask for a terminal of any size and so for any amount of
  memory. A size is now a whole number from 1 to 65,535 on each side, with at
  most 4,000,000 cells; anything else is refused with a `RangeError`.

## 0.15.3 - 2026-12-26

### Security

- Opening an untrusted recording could write files, read files or run commands;
  update.
  - `view`, `inspect`, `play --frame-replay` and `unpackRecording` wrote an
    archive's files to any path their names led to. A name that leaves the
    folder is now refused before anything is written.
  - `play` and `compare` could start a shell, type into it, and write pictures
    or frames to paths of the recording's choice. A recording may now only type
    into the terminal and set its size, looks and speed. For anything else use
    your own `.tape`, and play only tapes you trust.
  - `compare` ran the text of a `.cast` as a tape, and `play` that of a `.CAST`.
    Only a `.tape` file or stdin is now read as a tape.
  - A recording's manifest, its frames and links in its folder could name files
    outside it. `view` could overwrite a file there, and pictures from there
    could end up in an export. All of these are now refused.
  - `view`, `compare`, `play` and `record` wrote through a link that stood at a
    file name they pick themselves, such as `out.gif` or `demo.viewer.html`.
    The link is now replaced and the file it led to stays.
  - A small `.ttyz` could fill the memory. An entry now stops at the size it
    says, entries can't share their data, and an archive may unpack to 1 GiB.
- A margin colour can no longer add elements to an exported SVG.
- Uses vterm.js, vt220.js and vt100.js 0.17.1. Until now a program's output, or a
  recording of it, could make these three terminals fail or never return.

### Changed

- `generateTape` refuses a recording that sets a shell, a frames folder, a
  picture path or an unknown setting. Pass `trusted: true` for a recording you
  made yourself. It always refuses a line break inside a command.
- `compare` reads a `.tty` or `.ttyz` as a recording, not as tape text.
- `play` and `compare` refuse a file whose ending they don't know. Name a tape
  `.tape`, or pass it as `-` on stdin.
- `play`, `view`, `inspect` and `compare` report an error in one line.
- Version bump: all eighteen Termless packages now use matching 0.15.3 versions
  and sibling ranges.

## 0.15.2 - 2026-12-18

### Fixed

- Kitty's diagnostic reader reads the rejection Kitty 0.51.1 words with prose
  and no comma ("Ignoring OSC 440 used for audio by mintty"). OSC 113, 114 and
  440 report as unhandled again instead of falling back to To do, and a
  parameter whose prose starts on the code itself ("52x", "5/x") still throws.

### Changed

- Version bump: all eighteen Termless packages now use matching 0.15.2 versions
  and sibling ranges.

## 0.15.1 - 2026-12-16

### Fixed

- The xterm.js, Kitty and native Ghostty adapter declarations name the files
  their 0.15.0 packages ship. The release wrote them before the last edits to
  each `backend.ts` (and Kitty's `diagnostics.ts`), so the declared blob OIDs
  did not match the published sources and a checkout-identity check refused
  those three libraries. One test now rebuilds every adapter package's
  declaration from the files on disk, so a release cannot ship a stale one again.

### Changed

- Version bump: all eighteen Termless packages now use matching 0.15.1 versions
  and sibling ranges.

## 0.15.0 - 2026-12-16

### Added

- The Alacritty, WezTerm and native Ghostty backends report the OSC and
  CSI codes their engine says it does not implement, so a probe can tell an
  unimplemented sequence from one the terminal accepted silently. Native Ghostty
  names the OSC numbers libghostty reports through its unknown-sequence
  callback, keeps each number once, and throws rather than answer from a list it
  had to cut short.
- The xterm.js adapter takes a `winLines` option for the 80- and 132-column
  switch (DECCOLM). It is off by default: with it on, the standard reset string
  would otherwise shrink a wider terminal to 80 columns.

### Changed

- The Kitty backend's unhandled-sequence reader throws when it cannot read a
  diagnostic message, instead of returning an empty list, which read as
  "handled". A rejection row from a kitty version other than the pinned 0.51.1
  throws naming both versions; a message that names no rejection stays quiet.
- All eighteen Termless packages use matching 0.15.0 versions and sibling ranges.

## 0.14.0 - 2026-12-16

### Added

- Ghostty native encodes mouse input using the engine's active tracking mode and
  report format. It forwards terminal replies and answers window-size queries
  using the geometry supplied by the host.

### Changed

- vt100-rust uses vt100 0.18.1. Explicit cursor requests report block, underline
  or beam. Shrinking the terminal moves rows into scrollback, and growing it
  brings them back into view. A zero width or height returns an error.
- Ghostty native builds against the standalone libghostty-vt 1.1.0 release.
- All eighteen Termless packages use matching 0.14.0 versions and sibling ranges.

### Fixed

- The xterm.js adapter answers palette, foreground, background, and cursor color
  queries. It answers window and cell size queries when the caller supplies
  pixel geometry.

## 0.13.0 - 2026-12-14

### Added

- `@termless/core` exports the terminal spawn module `tools/` imports (#43878).
- Alacritty's native adapter enables the kitty keyboard protocol.

### Fixed

- vt100, vt220, vt100-rust, xterm.js headless and Ghostty WASM report an
  unknown cursor style as `null` instead of a constant `"block"`. A consumer
  that read `"block"` there now reads unknown, so a probe reports a to-do
  instead of a wrong Unsupported verdict.
- vt220 gains the `tsdown` build script its siblings have (#41850).
- The suite is 41 files, down from 162, with the nine tests the cut left
  uncovered restored and viterm's svg-serializer snapshot put back (#42491).

### Changed

- Follows silvery 0.30.0, loggily 0.14.0, vitepress-enrich 0.5.0 and oxfmt
  0.82.0; the web-player chunks are rebuilt (#41964).
- Publish all eighteen packages together at 0.13.0 with matching sibling ranges.

## 0.12.0 - 2026-12-08

### Added

- `@termless/core/terminal`: the backend-free terminal pieces as their own
  subpath, so a consumer can build a terminal without the package root, whose
  backend registry reaches every backend. Silvery imports it; no published
  `@termless/core` had it before this release.
- Backends expose live native cell keys for runtime observations.
- vterm forwards declared pixel geometry through the adapter lifecycle.
- OSC 52 write witness for vterm.js and libvterm.
- vt100 and vt220 declare that the engine keeps no host history.
- ghostty-native moves to v1.4.0 (Zig 0.17); the kitty layout to 0.51.1.

### Fixed

- xtermjs streams its stdout decoder and gives input its own decoder.
- The live recording overlay installs the process crash handler.
- kitty stops claiming an input mark its getter does not return, and its
  native module is identified by the reviewed archive.
- The Node peer for Vitest matcher augmentation is aligned; the build resolves
  core from the standalone repository root.

### Changed

- Publish all eighteen packages together at 0.12.0 with matching sibling ranges.

## 0.11.0 - 2026-11-06

### Changed

- **Breaking API change:** remove `ReplyDeliveryExtension`, the backend
  `replyDelivery` property and the `reply-delivery` capability. Source identity
  remains available through `AdapterSourcesExtension` and `getAdapterSources()`
  with the same readonly path/blob OID shape. Observe actual responses through
  `onResponse`, `feed()` and the backend's immediate drain.
- Publish all eighteen packages together at 0.11.0 with matching sibling ranges.

## 0.10.2 (unreleased)

### Changed

- **Breaking type change:** `Cell.hidden` and `EngineSnapshotCell.hidden` are
  `boolean | null`; null means the producer does not report conceal. Kitty and
  vt100-rust now retain null, and boolean consumers must handle unknown readback.
- Ghostty native cells add `hidden`; use the matching JavaScript and addon pair from the same build.
- **Breaking type change (Track A compatibility reader):** `SemanticMark` is now
  a union of the unchanged exported `SemanticStartMark` and
  `{ type: "command-end", rawStatus: string }`. Consumers must narrow `type`
  before accessing start coordinates. Kitty exposes raw native command ends
  through the existing getter under `semantic-command-end`; `semantic-marks`
  retains its start-marker meaning. Ships with the next Termless publication
  after bridge step 3; no publication between bridge steps 1 and 3.
- `getMode` and mode snapshots expose `ModeState` (`boolean | null`): null means
  the adapter does not expose the mode, separately from a measured reset state.
  The vocabulary adds `altScroll`, `syncOutput`, `colorSchemeReporting` and
  `smoothScroll` (DECSCLM, not DECSSCLS). Scope: #32013, @cto scope ruling 2026-10-31.

### Fixed

- `@termless/cli` pins its native canvas dependency to 1.0.9, the version already resolved by the lockfile.
- `@termless/test` pins its optional native canvas dependency to 1.0.9, the version already resolved by the lockfile.
- Complete the coordinated release with all 18 public packages at 0.10.2.
  Only `@termless/core@0.10.1` reached npm; the other 17 members did not.
- The earlier core publication used older metadata and package configuration:
  its archive pins vterm.js 0.7.0 and an older verifier configuration. The
  qualified archive pins vterm.js 0.7.1 and the current packaging checks.
  Their compiled payloads match, but these metadata differences make the
  archives differ in bytes and SHA-512; immutable 0.10.1 cannot be reused.
- Carry the already-landed vterm.js 0.7.1 corpus metadata and lock correction,
  and the libvterm native builder repair for checkout paths containing `%`.

The prepared changes in the earlier candidate notes below remain included.
This carrier changes release metadata; it introduces no additional API changes.

## 0.10.1 (partial release)

The 0.10.0 candidate did not reach npm; its prepared changes are carried into
this release.

This candidate also includes the Ghostty font fixes prepared in the unpublished
0.9.2 draft below.

### Changed

- `TerminalCapabilities.version` now reports the upstream engine release pinned by the backend in `backends.json`. Backends without an upstream report `"not-applicable"`; requesting a non-default backend version is refused because it cannot be loaded reliably by the package resolver.
- The obsolete `ensureCachedVersion` cache installer and its public re-exports
  are removed; the backend resolver does not load cached alternate releases.
- `@termless/cli` now requires Zod 4 (`^4.6.5`) for its MCP tool schemas;
  applications that supply Zod 3 must upgrade that dependency.
- `@termless/wezterm` reports `osc8Hyperlinks: false`. Its native cell bridge
  does not expose parsed hyperlink URIs, so the adapter cannot provide the
  OSC 8 metadata that a `true` capability promises.
- `@termless/libvterm` reports unobserved `getCursor().visible` and `.style` as
  `null` instead of inventing `true` and `"block"` values.
- The public `encodePng()` result is a `Uint8Array` of PNG bytes rather than an
  `ArrayBuffer`.
- `@termless/web-player/browser` resolves a server-safe entry in Node and Bun;
  browser bundlers continue to use the browser entry. The server entry loads
  xterm only when `createTermlessPlayer()` needs to create a terminal.

Code that assumed alternate-version resolution or imported `ensureCachedVersion`,
OSC 8 support from WezTerm, non-null libvterm cursor properties, an `ArrayBuffer`
PNG result, or the browser entry's static xterm import under Node/Bun should
account for these changed values and exports.

### Fixed

- Publishability verification allows up to 20 minutes per build step and retains
  bounded build diagnostics. A stopped live diagnostic stream is reported
  separately from the build result.
- The `@termless/ghostty-native` archive now includes the native addon required to initialize its installed backend.
- `@termless/libvterm` rejects unknown raw underline codes with the code and
  cell position instead of treating them as no underline.

## Unpublished 0.9.2 draft - 2026-09-26 (`@termless/ghostty` only)

Neither `@termless/core` nor `@termless/ghostty` 0.9.2 was published. These
prepared fixes are carried into the 0.10.0 candidate; the dated draft is
retained to explain their origin.

### Fixed

- `@termless/ghostty` finds the bundled fonts. `@termless/core` owns the font
  bundle, and the ghostty build (which inlines the font module into
  its own `dist/`) now probes from where `@termless/core` resolves as well as
  upward from itself. In 0.9.1 no ancestor of its `dist/` held them, so every
  canvas render measured a zero-width cell and threw a `RangeError` on a
  canvas of width 0.

### Changed

- A missing bundled primary font now throws, naming the path it looked at. It
  used to warn and render 0-width. A missing symbol or emoji face still only
  warns: a partial fallback chain still renders.

## 0.9.1 - 2026-09-03

### Changed

- Publishability verification now uses the shared `verify-publishable` gate for the exact 18-package release set, including packed exports, declarations, fresh Node installs, imports, and CLI execution.

### Fixed

- `@termless/cli` bundles its optional Ghostty integration so a fresh install can run `termless --help` without separately installing the optional peer.

## 0.9.0 - 2026-09-02

### Added

- **The io module — the unterm primitives** (`@termless/core`): `Session`, `Event`/`OutputEvent`, `Emulator`, `Recording` and `pipe`, on a microsecond clock (`micros()`), are the vocabulary the rest of the package is being re-expressed in; `emulatorFromBackend()` adapts any `TerminalBackend`. See `src/io/README.md`.
- **Views over the Emulator** — `Emulator` carries its `scrollback` extent, and `createScreenView` / `createScrollbackView` / `createBufferView` / `createRangeView` / `createViewportView` read a `PictureReadable` (an Emulator) as well as the legacy `Terminal`; all five are exported from the root barrel.
- **io conformance seed** — `tests/io/conformance.test.ts` replays one event stream through the vterm and xterm.js emulators and compares screen, cursor, scrollback and, on a styled resize, every cell by painted RGB (`Color.index` is engine identity, never part of a verdict).
- **Conformance corpus** — the libvterm suite (MIT), a `resize` step verb that converts the reflow cases, and a gap ledger that names its engine: `vtermEngineIdentity()` and the `_engine` header fail the suite when a different vterm.js resolves than the one the rows were graded against.
- **`.tty` / `.ttyz` — one recording format, two encodings.** `.tty` is the live bundle directory (a manifest plus typed, declaratively-pathed members); `.ttyz` is the sealed, reproducible ZIP of the same members. `readRecording` accepts either and no consumer can tell which it was handed. The `hts1` io encoding decodes the session writer's binary journal natively, and a ttyrec import codec rides along. `docs/reference/formats/tty.md` is the normative reference and now also carries the live-read (session access) contract.
- **CLI recordings** — native recordings replay by track authority, recording bundles are canonical, and a native-source flag on another format is refused.
- **OSC 8 hyperlinks** — emulator-owned link URIs are carried through both the xterm and vterm guest cell adapters (fail-loud on an unresolvable link id); `termless` validates OSC 8 raw passthrough.
- **`@termless/vterm` projects nested terminal graphics**, and no longer advertises graphics it does not project.
- **`snapshotView()`** wraps a vterm-family `EngineSnapshot` as a `Terminal` read view, so region selectors and matchers run over a frozen snapshot exactly as over a live backend (a type-only dependency; core still imports no engine).
- **`termless` umbrella package** (the bare name, 0.9.0) — Effect-style subpaths `.`, `./contract`, `./fmt`, `./rec` and `./backends`; every subpath is a thin re-export of `@termless/core`, and only `./backends` knows more than one engine.
- **`Trace` is now the multi-track captured-session container** (`src/recording/recording.ts`), split from the single-track `Recording`, which is reserved for the io shape (`@termless/core/io`): `RecordingHeader.theme`, `RecordingHeader.sourceResolution` and `Event.derived` are new on the io side, and `recordingFromTrace`/`traceFromRecording` (`src/recording/trace-bridges.ts`) bridge the two, tallying what the other container cannot carry rather than dropping it.
- **io transforms** (`@termless/core/io`): `trim`, `retime` and `filter` (paired with the `byType` predicate helper) are pure functions over an io `Recording` that compose, since each returns one.
- **`readAsciicast`/`writeAsciicast`** (`@termless/core`) are the io-shaped `.cast` pair: total on read for all four asciicast v2 event codes — including the `r` resize event the old codec used to mis-file as input — and byte-symmetric on write, tallying `mode`/`signal`/`exit` events instead of losing them; `parseAsciicast` now validates the event code and throws naming the malformed line.
- **`loadRecording`/`loadBundle`** (`@termless/core`) are the io-shaped `.tty`/`.ttyz` door: output/input frames keep their raw payload bytes with no UTF-8 decode, a recorded resize becomes a captured (non-`derived`) control event, and every member this slice does not load is tallied by path instead of silently skipped.
- **Golden asciicast fixtures** (`tests/asciicast/fixtures/`) pin today's parser/writer/codec behavior — eight `.cast` files covering a full header, interleaved markers, unicode/SGR, timing edges, JSON escapes and a generated 100-event trace — as a committed oracle ahead of the format changes above.

### Changed

- **`@termless/vterm` follows vterm.js 0.7.0** (`^0.7.0`), which retires seven gap-ledger rows: two scroll cases, Newline/Linefeed mode, DEC Auto Wrap, double-width/height rows, resize-shorter, and protected areas.
- **CLI sessions default to vterm**, the production engine, instead of the retired xterm.js reference, and an unknown backend name is refused instead of silently substituted. `@termless/peekaboo` and the `termless rec` live overlay run the production engine and shell guest on the data path.
- Phase A4 of the io migration is named on the deprecated 07-09 read-API names and on the `Cursor.x`/`Cursor.y` markers.
- **Node 24 is the floor for `@termless/cli` and the `termless` umbrella** — their `silvery` dependency (`^0.21.0`) ships `using` declarations and `AsyncDisposableStack`, which Node 23 cannot parse; the publishable-verify job runs Node 24 accordingly. `@termless/core` and the backends keep `>=23.6.0`. Bun is unaffected.
- The golden `.cast` fixtures are pinned to LF on every checkout (`.gitattributes`) — a Windows runner previously read them back as CRLF and broke every byte-identity round-trip assertion.

### Deprecated

- `Recording`, `CreateRecordingInput` and `createRecording` (`@termless/core`) — renamed to `Trace`/`CreateTraceInput`/`createTrace`, kept as transparent aliases, removed at unterm phase A4a.
- `readRecording`/`readBundle` (`@termless/core`) — the Trace-shaped `.tty`/`.ttyz` readers; `loadRecording`/`loadBundle` are the io-shaped replacements, removed at unterm phase A4a.
- `decodeAsciicast`/`encodeAsciicast` (`@termless/core`) — now thin wrappers over `readAsciicast`/`writeAsciicast` plus the Trace bridges, removed at unterm phase A4a.

### Removed

- **`.rec`** — deleted, not aliased (zero shipped artifacts existed); a frame trace becomes a valid `.tty` bundle by gaining a manifest, which the tracer now writes.
- The §9-naming pure type aliases in `@termless/core` and `@termless/vterm`, and `@termless/test`'s `createTerminalFixture` aliases.

### Fixed

- **`@termless/cli` installs from a fresh clone again** — `silvery` `^0.16.6` → `^0.21.0` (the older bundle imported an undeclared `@silvery/ag-react` under Bun's export condition) and `loggily` `^0.4.0` → `^0.10.2` (the older range resolved to a package shipping TypeScript source); the root workspace now links the pure backends (`@termless/vt100`, `vt220`, `vterm`, `xtermjs`) so a standalone checkout resolves them by name.
- **`@termless/ghostty` bounds native canvas allocations.**
- **Cross-platform perceptual hashes** in the compare tools.
- **The terminal preserves unrelated escape prefixes**, and the corpus runner replays a file's preamble into segment state.
- CLI: the `termless` bin entry is committed executable, and the cursor probe keeps its nullable types.

## 0.7.0 – 0.8.4 - 2026-04-09 → 2026-07-27

The entries below shipped across the 0.7.0 through 0.8.4 tags; they were listed under Unreleased until the 0.9.0 entry was written.

### Changed

- **`termless rec` default live chrome restored to centered `macos`** — the live overlay now mounts recorded PTY output through silvery `<Island guest={xtermGuest}>`, so the old compositing-leak class is isolated at the island boundary instead of patched by disabling chrome. Bare `termless rec` shows the centered REC chrome again; concrete `--chrome macos|windows` styles also set the live style; `--live-chrome none` remains the explicit raw-stdout passthrough.

### Added

- **`compat-screenshot` — real desktop-terminal capture** — `termless compat-screenshot -- <cmd>` (CLI) and the `compat-screenshot` MCP tool spawn the user's actual macOS terminal app (Ghostty / kitty / iTerm / Terminal.app), run a TUI command, `screencapture` the window, and clean up. Pixel-perfect for that specific terminal + the user's real font/theme config — the **compat** path. macOS-only; auto-detects the terminal (ghostty > kitty > iterm > terminal) and returns terminal version/font/theme metadata. For routine visual iteration use the canvas renderer instead. New `@termless/peekaboo` exports: `compatScreenshot()`, `assertCompatCapable()`, `detectTerminal()`, `getTerminalAdapter()`. See [@termless/peekaboo README](packages/peekaboo/README.md).
- **Canvas-rendered screenshots** — `screenshotCanvasPng()` and `terminal.screenshot({ renderer: "canvas" })` route through `@termless/ghostty`'s native canvas path: ghostty-web's CanvasRenderer backed by `@napi-rs/canvas`, with no Playwright/Chromium process. Real-fidelity truecolor + glyph shaping + DPR 2 retina output. SVG/resvg remains available for deterministic snapshots.
- **Frame-trace mode** — `createFrameTracer(terminal, { dir, debounceMs, maxFrames, dedupe })` captures every render-relevant buffer change with timestamp + xxHash64 content dedupe. Append-only streaming-readable `index.jsonl` + `NNNNN.png` per unique frame. New `TerminalCreateOptions.onAfterWrite` hook wires it transparently.
- **Tape `Set Frames` directive** — `Set Frames "/path/to/trace/"` + optional `Set FrameDebounceMs 16` in `.tape` files enables frame-trace during execution; summary surfaces on `result.frameTrace`. See [Frame-Trace Mode](docs/guide/frame-trace.md).

### Fixed

- **Bounded native-canvas screenshots** — `renderTerminalPng()` now sizes inferred renders to the visible viewport instead of the scrollback-backed buffer, and every Skia surface has a fail-loud 64-MiPixel ceiling checked before allocation. The renderer uses a 1×1 measurement canvas, applies DPR once at the measured resize, and reports attempted dimensions when a render or resample exceeds the ceiling.
- **Ghostty backend initialization under Bun** — `initGhostty()` now provides the browser-style `self` global expected by `ghostty-web`, so the backend and native-canvas screenshot tests run directly in Bun without a browser harness.

## 0.6.0 - 2026-04-09

### Added

- **Recording themes**: 77 built-in themes (imported from silvery), `Set Theme` in .tape, `--theme` CLI flag
- **SVG chrome**: padding, border radius, window bar, margin options for polished SVG output
- **Asciicast v2 recording/playback**: capture PTY output events with timestamps, play .cast files with real-time streaming
- **GIF output**: generate animated GIFs from terminal recordings
- **Keyboard overlay**: visual key overlay during recording playback
- **Expect command**: assert terminal content during tape execution
- **Play streaming**: real-time asciicast playback with configurable speed
- **Interactive recording**: capture keystrokes and generate .tape files
- **Browser web player**: `@termless/web-player` for xterm.js playback of `.cast` recordings and browser-safe `.tape` timelines
- **Animation formats**: tape executor/compare tests, VHS tape format support
- **Composable matchers**: `toHaveAttrs` and `toHaveCursor` matchers
- **@termless/vt220 backend**: VT220 emulator backend
- **Glossary**: expanded from 47 to 99 terms, composed from terminfo.dev
- **SEO**: sitemap, robots.txt, OG tags, Twitter cards, JSON-LD breadcrumbs, canonical URLs
- **Footer**: author info and ecosystem cross-links
- **Docs**: Why Termless page, problem summary, navigation submenus, deprecation notices for individual matcher pages

### Changed

- CLI migrated to typed `.argument()` and `.actionMerged()` for commander
- CLI uses `@silvery/commander` typed options
- Renamed `@bearly/vitepress-enrich` to `vitepress-enrich`
- Glossary URLs point to specific terminfo.dev feature pages
- Bjorn → Bjørn in author references
- Removed km references from public docs

### Fixed

- System font loading in resvg (fixes broken font rendering in GIF/PNG output)
- Auto-detect terminal font (Ghostty), moderate SVG defaults
- Zero-dimension crash and empty frame capture in screenshot rendering
- CI: skip silvery theme tests when `@silvery/theme` not available
- CI: use relative imports for standalone compatibility
- `isTerminalReadable` accepts Proxy-based objects
- Various VitePress build and SEO fixes

### Note

Versions 0.3.0 through 0.5.1 were released without changelog entries.

## 0.2.0

- Renamed all packages to `@termless/*` scoped names
- Added `@termless/core` as the published core package (types, Terminal, PTY, SVG/PNG, key mapping, region views)
- Added PNG screenshot support via optional `@resvg/resvg-js`
- Added VitePress documentation site at termless.dev
- Added visual diff, mock timer, and recording/replay APIs
- Improved docs: composable region selectors, Quick Start examples, multi-backend setup
- Renamed internal references from inkx to hightea to silvery

## 0.1.0

Initial release.

### termless (core)

- Terminal abstraction with pluggable backends
- PTY support (Bun PTY) for spawning real processes
- SVG screenshots with customizable themes
- Key mapping and encoding (Playwright key format)
- Text search (find, findAll)
- Wait conditions (waitFor text, waitForStable)

### @termless/xtermjs

- xterm.js backend using @xterm/headless
- Full TerminalBackend implementation (~18 methods)
- True color, 256-color palette support
- Terminal mode detection

### @termless/ghostty

- Ghostty backend via ghostty-web WASM
- Full TerminalBackend implementation (text, styles, colors, cursor, modes, scrollback, key encoding)
- 35 backend-specific tests + 47 cross-backend conformance tests

### @termless/test

- 25 Vitest matchers for terminal assertions
- Terminal fixture with automatic cleanup
- Snapshot serializer for terminal state

### @termless/vt100

- Pure TypeScript VT100 emulator (zero native dependencies)
- Full SGR support: 16/256/truecolor colors, all underline styles
- Terminal modes: alt screen, bracketed paste, mouse tracking, auto wrap
- OSC 2 title, wide character detection, scroll regions
- 53 backend tests passing in 22ms

### @termless/alacritty

- Alacritty backend via `alacritty_terminal` crate + napi-rs
- Full Rust native bindings (~350 lines) + TypeScript wrapper
- 35 backend tests (skip gracefully without Rust toolchain)
- Requires: `cd native && cargo build --release`

### @termless/wezterm

- WezTerm backend via `tattoy-wezterm-term` crate + napi-rs
- Full Rust native bindings + TypeScript wrapper
- 35 backend tests (skip gracefully without Rust toolchain)
- Requires: `cd native && cargo build --release`

### @termless/peekaboo

- Dual-layer backend: xterm.js for data + real terminal app for visual
- OS-level automation via MCP peekaboo tools
- Screenshot capture, command spawning, key injection
- 14 integration tests

### @termless/cli

- CLI: `termless capture` for one-shot terminal operations
- MCP server: `termless mcp` for AI agent integration
- SVG screenshots (no Chromium required)
