/**
 * @failure A released adapter declaration names a blob id its own files no longer have, so a consumer that checks
 *   those sources before trusting a library's rows refuses a library that works.
 * @level l0
 * @consumer Every consumer that verifies an adapter's declared sources; Terminfo's library identity check does.
 * @testonly none
 * @reach fs-walk vendor/termless/packages/**
 */
import { describe, expect, test } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repo = fileURLToPath(new URL("../", import.meta.url))
const declarations = readdirSync(join(repo, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join("packages", entry.name, "src", "adapter-sources.ts"))
  .filter((path) => existsSync(join(repo, path)))

const gitBlobOid = (path: string) =>
  execFileSync("git", ["hash-object", "--", path], { cwd: repo, encoding: "utf8" }).trim()

describe("adapter source declarations", () => {
  test("every adapter package ships one", () => {
    expect(declarations).toHaveLength(11)
  })

  test("each names the files at this commit", async () => {
    const stale: string[] = []
    for (const path of declarations) {
      const { adapterDeclaration } = await import(pathToFileURL(join(repo, path)).href)
      for (const source of adapterDeclaration.sources as Array<{ path: string; blobOid: string }>) {
        const actual = gitBlobOid(source.path)
        if (actual !== source.blobOid)
          stale.push(`${path}: ${source.path} declares ${source.blobOid}, its blob is ${actual}`)
      }
    }
    expect(stale).toEqual([])
  })
})
