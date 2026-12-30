/**
 * @failure A backend that needs Nix didn't build when Termless stood in a folder whose name isn't one plain word.
 * @level l2
 * @consumer `termless backend install` and `buildBackend` for backends built from source.
 * @testonly none
 * @reach fs-walk vendor/termless/src/** vendor/termless/package.json vendor/termless/backends.json vendor/termless/node_modules/*
 */

import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { expect, test } from "vitest"

const repo = resolve(import.meta.dirname, "..")

test.skipIf(process.platform === "win32")("Nix gets Termless's own folder as one word", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "termless-folder-")))
  try {
    // A Termless of its own: its real source, one backend whose build fails, and a `nix` that says what it was given.
    const root = join(dir, "my  $PWD (old)")
    const modules = join(root, "node_modules")
    const backend = join(modules, "@termless", "alacritty")
    mkdirSync(join(backend, "build"), { recursive: true })
    cpSync(join(repo, "src"), join(root, "src"), { recursive: true })
    for (const file of ["package.json", "backends.json"]) cpSync(join(repo, file), join(root, file))
    writeFileSync(join(root, "flake.nix"), "")
    for (const name of readdirSync(join(repo, "node_modules"))) {
      if (name !== "@termless" && !name.startsWith(".")) {
        symlinkSync(join(repo, "node_modules", name), join(modules, name))
      }
    }
    writeFileSync(join(backend, "package.json"), JSON.stringify({ name: "@termless/alacritty", main: "index.js" }))
    writeFileSync(join(backend, "index.js"), "")
    writeFileSync(join(backend, "build", "build.sh"), "exit 1\n")
    writeFileSync(
      join(root, "build.ts"),
      'import { buildBackend } from "./src/backend/backends.ts"\nbuildBackend("alacritty")\n',
    )
    const bin = join(dir, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "nix"), `#!/usr/bin/env bash\nprintf '<%s>' "$@"\n`)
    chmodSync(join(bin, "nix"), 0o755)

    const run = spawnSync("bun", ["build.ts"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    })
    expect(run.stdout, run.stderr).toContain(`<develop><${root}><--command><bash><build/build.sh>`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
