/** Paths that come out of a recording: they name files inside its folder, nothing else. */

import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"

/** Whether a path out of a recording stays inside the folder it counts from, on every system. */
export function staysInside(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !/[\\\0]|^[a-z]:/i.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  )
}

/**
 * Call before writing to a name the user didn't type. A received folder may hold a link of that name:
 * the link is removed, so that the file it leads to stays as it is.
 */
export function dropLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(path)
}

/**
 * The place of `path` inside `dir`. A link inside the folder that leads out of it counts as outside.
 *
 * @throws {Error} when the path leaves the folder.
 */
export function resolveInside(dir: string, path: string): string {
  const full = join(dir, path)
  if (staysInside(path)) {
    if (!existsSync(full)) return full
    const real = relative(realpathSync(dir), realpathSync(full))
    if (real.split(sep)[0] !== ".." && !isAbsolute(real)) return full
  }
  throw new Error(`${JSON.stringify(path)} leads out of the recording's folder ${dir}; it was not read`)
}
