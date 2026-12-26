/**
 * What the CLI prints may come from a file somebody else made: a setting, a file name, the text of a screen, an error
 * that quotes one of them. A terminal carries out the control characters in it, so they are shown instead ("\x1b").
 * Line breaks and tabs stay.
 */
export function visible(text: string): string {
  return text.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
  )
}

export function say(text: string): void {
  console.log(visible(text))
}

export function complain(text: string): void {
  console.error(visible(text))
}

/** Clear the user's screen and show `text` on it. */
export function redraw(text: string): void {
  process.stdout.write(`\x1b[2J\x1b[H${visible(text)}`)
}
