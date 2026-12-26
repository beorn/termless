import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { readBundle, unpackRecording } from "@termless/core"
import { resolveInside } from "../../../src/recording/native/inside.ts"

export function openRecordingBundle(path: string) {
  const source = resolve(path)
  let rootDir = source
  let cleanup = () => {}

  if (existsSync(source) && statSync(source).isFile()) {
    rootDir = mkdtempSync(join(tmpdir(), "termless-view-"))
    cleanup = () => rmSync(rootDir, { recursive: true, force: true })
  }

  try {
    if (rootDir !== source) unpackRecording(source, rootDir)
    const result = readBundle(rootDir)
    const framesMember = result.manifest.members.find((member) => member.type === "frames")
    if (!framesMember) {
      throw new Error(`recording bundle has no frames member: ${source}`)
    }
    return {
      ...result,
      framesDir: resolve(dirname(resolveInside(rootDir, framesMember.path))),
      [Symbol.dispose]: cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
