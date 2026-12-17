/**
 * @failure A released adapter declaration names a blob id its own files no longer have, so a consumer that checks
 *   those sources before trusting a library's rows refuses a library that works.
 * @level l0
 * @consumer Every consumer that verifies an adapter's declared sources; Terminfo's library identity check does.
 * @testonly none
 * @reach fs-walk vendor/termless/packages/**
 */
import { describe, expect, test } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repo = fileURLToPath(new URL("../", import.meta.url))
const declarations = readdirSync(join(repo, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join("packages", entry.name, "src", "adapter-sources.ts"))
  .filter((path) => existsSync(join(repo, path)))

const blobOid = (bytes: Buffer) =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")

describe("adapter source declarations", () => {
  test("every adapter package ships one", () => {
    expect(declarations).toHaveLength(11)
  })

  test("each names the files at this commit", async () => {
    for (const path of declarations) {
      const { adapterDeclaration } = await import(pathToFileURL(join(repo, path)).href)
      const actual = adapterDeclaration.sources.map((source: { path: string }) => ({
        path: source.path,
        blobOid: blobOid(readFileSync(join(repo, source.path))),
      }))
      expect(actual, path).toEqual(adapterDeclaration.sources)
    }
  })
})
