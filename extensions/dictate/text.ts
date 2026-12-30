// Transcribed text as it may go into the input box.

// One line, without control or invisible characters: it is only ever text.
export const plainText = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();

// Where the first space of a press went, by comparing the box before and after. In a row of spaces this is its end.
export function cursorAt(before: string, after: string): number {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  return at;
}

// The spaces that new text needs before and after it at this place. exact: the cursor is known to stand there. If not,
// it can be anywhere in a row of spaces: then one space too many is better than two words in one.
export function spacesAround(text: string, cursor: number, exact: boolean): [string, string] {
  let before = text.slice(0, cursor);
  if (!exact && cursor < text.length) before = before.replace(/ +$/, "");
  return [/[^\s([{]$/.test(before) ? " " : "", /^[^\s.,;:!?)\]}]/.test(text.slice(cursor)) ? " " : ""];
}
