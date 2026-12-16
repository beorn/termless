#!/usr/bin/env bun
/** Record the Ghostty source and Zig inputs for the addon just copied by build.sh. */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

const [binaryArg, sourceArg, zigVersion] = process.argv.slice(2)
if (!binaryArg || !sourceArg || !/^\d+\.\d+\.\d+/.test(zigVersion ?? "") || process.argv.length !== 5) {
  throw new Error("Usage: write-receipt.ts COPIED_ADDON GHOSTTY_SOURCE ZIG_VERSION")
}

const packageDir = realpathSync(resolve(import.meta.dir, ".."))
const termlessRepo = realpathSync(resolve(packageDir, "../.."))
const binaryPath = realpathSync(binaryArg)
const sourceDir = realpathSync(sourceArg)
if (dirname(binaryPath) !== packageDir) throw new Error(`Addon is outside ghostty-native package: ${binaryPath}`)
if (sourceDir !== realpathSync(join(packageDir, "native", ".ghostty-source"))) {
  throw new Error(`Unexpected Ghostty source path: ${sourceDir}`)
}

const dirtyWrapper = git(
  termlessRepo,
  "status",
  "--porcelain",
  "--",
  "flake.nix",
  "flake.lock",
  "packages/ghostty-native/native",
  "packages/ghostty-native/build",
)
if (dirtyWrapper) throw new Error(`Cannot attest uncommitted Ghostty addon inputs:\n${dirtyWrapper}`)

const pin: unknown = JSON.parse(readFileSync(join(packageDir, "native", "source-pin.json"), "utf8"))
if (
  typeof pin !== "object" ||
  pin === null ||
  !("rev" in pin) ||
  typeof pin.rev !== "string" ||
  !("version" in pin) ||
  typeof pin.version !== "string" ||
  !("hash" in pin) ||
  typeof pin.hash !== "string"
) {
  throw new Error("Ghostty source pin must contain string rev, version, and hash fields")
}
const { rev: sourceCommit, version: engineVersion, hash: expectedSourceHash } = pin
if (!/^[a-f0-9]{40}$/.test(sourceCommit) || !/^\d+\.\d+\.\d+$/.test(engineVersion)) {
  throw new Error("Ghostty source pin must name a commit and a stable libghostty-vt version")
}
const sourceNarHash = execFileSync("nix", ["hash", "path", "--sri", sourceDir], { encoding: "utf8" }).trim()
if (sourceNarHash !== expectedSourceHash) {
  throw new Error(`Ghostty source hash mismatch at ${sourceDir}: expected ${expectedSourceHash}, got ${sourceNarHash}`)
}
const tag = `vt-${engineVersion}`
const wrapperSourceCommit = git(termlessRepo, "rev-parse", "HEAD")
const nativeTreeOid = git(termlessRepo, "rev-parse", "HEAD:packages/ghostty-native/native")
const lockSha256 = sha256(readFileSync(join(sourceDir, "flake.lock")))
const buildZonSha256 = sha256(readFileSync(join(packageDir, "native", "build.zig.zon")))
const toolchain = `zig ${zigVersion}`
const buildHash = sha256(
  JSON.stringify({ sourceCommit, sourceNarHash, wrapperSourceCommit, nativeTreeOid, lockSha256, buildZonSha256, toolchain }),
)
const receipt = {
  sha256: sha256(readFileSync(binaryPath)),
  engineVersion,
  sourceCommit,
  sourceNarHash,
  buildHash,
  toolchain,
  lockSha256,
  nativeTreeOid,
  wrapperSourceCommit,
  buildZonSha256,
  upstreamTag: tag,
}
const destination = `${binaryPath}.receipt.json`
const temporary = `${destination}.tmp-${process.pid}`
writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`)
renameSync(temporary, destination)
console.log(`Ghostty native build receipt ready: ${destination} (${tag}, ${receipt.sha256})`)
