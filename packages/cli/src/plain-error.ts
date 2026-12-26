import { complain } from "./say.ts"

/** Runs a command on a file from somebody else: what is wrong with the file is said in one line, not as a stack trace. */
export async function withPlainErrors(run: () => void | Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    complain(`termless: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
