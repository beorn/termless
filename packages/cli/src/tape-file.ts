import { readFileSync } from "node:fs"
import { extname, resolve } from "node:path"

/**
 * Reads the text of a tape: a `.tape` file, or stdin for `-`.
 *
 * A tape may start programs, so nothing else is ever read as one, whatever its text says.
 *
 * @throws {Error} when the file has another ending.
 */
export async function readTape(file: string): Promise<string> {
  if (file === "-") {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString("utf-8")
  }
  if (extname(file).toLowerCase() !== ".tape") {
    throw new Error(
      `${file} is not a .tape, and only a .tape may start programs. If it is a tape you trust, name it .tape or pass it as "-" on stdin.`,
    )
  }
  return readFileSync(resolve(file), "utf-8")
}
