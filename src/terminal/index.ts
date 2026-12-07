/**
 * `@termless/core/terminal`: the terminal-model pieces that load no backend — region views over a readable screen,
 * the adapter from a TerminalBackend onto the io Emulator shape, and the helpers the bundled backends share (the
 * warning registry, key encoding, the mouse-tracking scan).
 *
 * Import these from here, not from the package root, when a module must keep termless backends out of its graph. The
 * root also exports the backend registry (src/backend/backend-loaders.ts), and a bundler following it reaches every
 * backend package and, through the vterm backend, vterm itself. A long-running process whose closure is measured (the
 * km daemon, #41726) would then restart for a backend bump it never runs.
 */
export { createRow, createScreenView, createScrollbackView } from "./views.ts"
export { emulatorFromBackend } from "./io-compat.ts"
// The warning registry is stateful: a backend must reach it through this package specifier, never a relative path that
// a published bundle would inline into a private copy (see packages/ghostty/src/backend.ts).
export { pushWarning } from "./warnings.ts"
export { encodeKeyToAnsi } from "./key-encoding.ts"
export { scanMouseDecsetTracking } from "./escape-scans.ts"
export type { Cell, Cursor } from "./types.ts"
