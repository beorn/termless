/** The line that hands a POSIX shell exactly these words, whatever characters they hold. */
export function shellLine(words: readonly string[]): string {
  return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ")
}
