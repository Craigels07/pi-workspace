// Reading spoken words, and preparing text to be spoken.
import type { Used } from "./link.ts";

const polite = "(?:ok|okay|please|now|no|wait|stop|hey|pi|just|and|then|so|bitte|can you|could you)";
const stops = [
  "(?:stop|cancel|abort)\\s+(?:(?:the|that|this|your|my)\\s+)?(?:current\\s+|running\\s+)?(?:task|work|job|run|agent)",
  "stop\\s+(?:pi|working)",
  "(?:stoppe?|beende|brich)\\s+(?:die|den|das)\\s+(?:aufgabe|arbeit|auftrag)(?:\\s+ab)?",
].join("|");
const stopClause = new RegExp(`^(?:${polite}\\s+)*(?:${stops})(?<end>(?:\\s+(?:please|now|immediately|right now|bitte|jetzt))*$|\\s+(?:and|then|instead)\\b)`);

// Does this ask to stop Pi's task? "with more": it also asks for something else.
export function stopRequest(text: string): "only" | "with more" | undefined {
  const clauses = text.toLowerCase().split(/[.!?;,\n]+/).map((clause) => clause.trim().replace(/\s+/g, " ")).filter(Boolean);
  const found = clauses.map((clause) => stopClause.exec(clause));
  if (!found.some(Boolean)) return;
  const rest = clauses.filter((clause, i) => !found[i] && !new RegExp(`^(?:${polite}\\s*)+$`).test(clause));
  const more = rest.length > 0 || found.some((match) => /^\s+(and|then|instead)\b/.test(match?.groups?.end ?? ""));
  return more ? "with more" : "only";
}

// A short answer to the voice. It never changes a request.
export const courtesy = (text: string): boolean =>
  /^(?:(?:thanks|thank you|okay|ok|yes|yeah|yep|great|good|perfect|cool|nice|alright|all right|got it|mm-?hm+|mhm|uh-?huh|danke|ja|gut|super|very much|a lot)[\s.,!]*)+$/i.test(text.trim());

const screenWords = new RegExp(
  [
    "\\b(?:screen|screenshot|on (?:my|the) (?:display|monitor)|bildschirm|fenster)",
    "\\b(?:this|that|these|those|the) (?:window|page|tab|dialog|popup|picture|image|chart|error|message|button|line|text)(?: here)?\\b",
    "\\b(?:looking at|you see|can see|do you see|see (?:this|that|here)|showing you|right here|over here|siehst du|schau)\\b",
  ].join("|"),
  "i",
);
export const aboutScreen = (text: string): boolean => screenWords.test(text);

// At most `bytes` of UTF-8, cut after a sentence or a word.
export function clip(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  let cut = "";
  let size = 3; // the ellipsis
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > bytes) break;
    cut += character;
  }
  const sentence = Math.max(...[". ", "! ", "? "].map((end) => cut.lastIndexOf(end)));
  if (sentence > cut.length / 2) return cut.slice(0, sentence + 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > cut.length / 2 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

// Split into pieces of at most `bytes`, and no more than `count` of them.
export function pieces(text: string, bytes: number, count: number): string[] {
  const parts: string[] = [];
  for (let rest = text.trim(); rest && parts.length < count; ) {
    const part = clip(rest, bytes);
    parts.push(part);
    rest = rest.slice(part.endsWith("…") && !rest.startsWith(part) ? part.length - 1 : part.length).trim();
    if (rest && parts.length === count) parts[count - 1] = `${clip(part, bytes - 40).replace(/…$/, "")} The rest is in Pi.`;
  }
  return parts;
}

// Pi's answer without the marks of Markdown.
export function forSpeech(markdown: string): string {
  return markdown
    .replace(/^```[\s\S]*?^```\s*$/gm, "(code is shown in Pi)")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+(.*?)[.:]?\s*$/gm, "$1.")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

type Who = "owner" | "voice";
// heard: when its last word came. told: Pi's session shows it. passed: it became a request.
type Line = { id: number; who: Who; text: string; start: number; end: number; heard: number; used?: boolean; apart?: boolean; told?: boolean; passed?: boolean };
const NEW_LINE_MS = 1_500; // a pause this long starts a new line
const TOGETHER_MS = 30_000; // words further apart than this are not one request

// What was said, from the transcript events. Pi's session gets it line by line.
export class Transcript {
  lines: Line[] = [];
  private newest = Date.now(); // the lines' ids go on in the next call

  // start and end: milliseconds since the session began.
  add(who: Who, text: string, start: number, end: number): void {
    const last = this.lines.findLast((line) => line.who === who);
    // The two can speak at once, so each continues its own line.
    const newest = this.lines.at(-1);
    const answered = last && newest && newest !== last && newest.start >= last.end;
    if (last && !last.used && !last.told && !answered && start - last.end < NEW_LINE_MS) {
      last.text += text;
      last.end = Math.max(last.end, end);
      last.heard = Date.now();
      return;
    }
    this.lines.push({ id: ++this.newest, who, text, start, end, heard: Date.now() });
    if (this.lines.length > 200) this.lines.shift();
  }

  // The owner's lines that no request has used yet, back to the first long pause.
  private open(): Line[] {
    const lines = this.lines.filter(({ who, used }) => who === "owner" && !used);
    let from = lines.length - 1;
    while (from > 0 && lines[from].start - lines[from - 1].end < TOGETHER_MS) from--;
    return lines.slice(Math.max(0, from)).filter(({ text }) => text.trim());
  }

  // Finished turns that Pi's session does not show yet, in order. Without those that became a request.
  // before: when their last word came at the latest. undecided: the owner's newest words may still become one.
  untold(before: number, undecided: boolean): Array<Pick<Line, "id" | "who" | "text">> {
    const found = [];
    for (const line of this.lines) {
      if (line.told) continue;
      if (!line.passed && (line.heard > before || (undecided && line.who === "owner"))) break;
      line.told = true;
      if (!line.passed && line.text.trim()) found.push({ id: line.id, who: line.who, text: line.text.trim() });
    }
    return found;
  }

  given(ids: number[]): void {
    for (const line of this.lines) if (ids.includes(line.id)) line.used = true;
  }

  // Voice moved: the old conversation belongs to the other session.
  clear(): void {
    this.lines = [];
  }

  // A new sentence begins.
  leaveApart(): void {
    for (const line of this.lines) if (line.apart) line.used = true;
  }

  fresh(): string {
    return this.open().map(({ text }) => text.trim()).join(" ");
  }

  // The new request and what was said before it. Its words cannot start a second one.
  // used: the lines in both. end: when they ended. undo: they were not used after all. apart: later words do not
  // continue them. passed: they became a request.
  take(): { text: string; earlier: string[]; used: Used[]; end: number; undo: (apart?: boolean) => void; passed: () => void } {
    const lines = this.open();
    const text = this.fresh();
    const context = this.lines.filter((line) => !lines.includes(line) && line.text.trim()).slice(-8);
    const earlier = context.map(({ who, text }) => `${who === "owner" ? "Owner" : "Voice"}: ${clip(text.trim(), 400)}`);
    const used = [
      ...context.map(({ id, text }) => ({ id, size: clip(text.trim(), 400).length, own: false })),
      ...lines.map(({ id, text }) => ({ id, size: text.trim().length, own: true })),
    ];
    const taken = this.lines.filter(({ who, used }) => who === "owner" && !used);
    for (const line of taken) line.used = true;
    const undo = (apart = false) => {
      for (const line of taken) Object.assign(line, { used: false, apart });
    };
    const passed = () => {
      for (const line of lines) line.passed = true;
    };
    return { text, earlier, used, end: lines.at(-1)?.end ?? -Infinity, undo, passed };
  }
}
