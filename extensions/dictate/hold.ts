// Finds a held space bar in what the terminal sends. Most terminals do not say when a key is let go, so a hold is
// known by its rhythm: one space, a long gap, then fast repeats. Typing does not look like that.
export const rhythm = {
  firstGapMs: [180, 1200], // before a held key starts to repeat
  repeatMs: [10, 70], // between repeats, on average: a busy Pi reads several at once
  repeats: 3, // so many make it a hold
  lostMs: 220, // no repeat for so long: let go
  tapMs: 100, // a single space so long after the last repeat was typed after letting go
};

// erase and start also remove one of the spaces that the hold has typed.
export type Do = "pass" | "swallow" | "erase" | "start" | "stop";

// Caps lock and num lock count as modifiers in the Kitty protocol, but change nothing here.
const plain = (modifiers = "1") => ((Number(modifiers || 1) - 1) & ~192) === 0;
function isSpace(data: string): boolean {
  const code = /^\x1b\[32(?::\d*)*(?:;(\d*)(?::[12])?)?(?:;[\d:]*)?u$/.exec(data);
  return data === " " || (code !== null && plain(code[1]));
}
export const isSpaceRelease = (data: string) => /^\x1b\[32(?::\d*)*;\d*:3(?:;[\d:]*)?u$/.test(data);
// Other keys let go, the mouse, the window's focus, and answers of the terminal. Nobody typed these.
export const isTyped = (data: string) =>
  !/^\x1b\[[\d;:]*:3[A-Za-z~]$/.test(data) && !/^\x1b\[(?:<|M|[IO]$|\?|>)/.test(data) && !/^\x1b[\]P_]./s.test(data);

export class Hold {
  private state: "idle" | "erasing" | "on" = "idle";
  private last = -Infinity; // the last space
  private lastInBox = false;
  private since: number | undefined; // the first repeat after a long gap
  private repeats = 0;
  private inBox = 0;
  private erased = 0;
  private lastGap = 0;

  input(data: string, now: number): Do {
    if (isSpaceRelease(data)) {
      const was = this.state;
      this.reset();
      return was === "on" ? "stop" : "pass";
    }
    if (!isTyped(data)) return "pass";
    if (!isSpace(data)) {
      const was = this.state;
      this.reset();
      return was === "on" ? "stop" : "pass"; // this key still counts as typed
    }
    const gap = now - this.last;
    this.last = now;
    this.lastGap = gap;
    if (this.state === "on") {
      this.lastInBox = false;
      return "swallow";
    }
    if (this.state === "erasing") return this.erase();
    const [shortest, longest] = rhythm.firstGapMs;
    if (gap >= shortest) {
      this.since = gap <= longest ? now : undefined;
      this.repeats = 0;
      this.inBox = this.since !== undefined && this.lastInBox ? 1 : 0;
    } else if (this.since !== undefined) {
      const average = (now - this.since) / ++this.repeats;
      if (this.repeats >= rhythm.repeats && average >= rhythm.repeatMs[0] && average <= rhythm.repeatMs[1]) {
        this.state = "erasing";
        return this.erase();
      }
    }
    this.inBox++;
    this.lastInBox = true;
    return "pass";
  }

  private erase(): Do {
    this.erased += 2; // the one in the box, and this one
    if (--this.inBox > 0) return "erase";
    this.state = "on";
    this.erased = 0;
    return "start";
  }

  // Of this press, in the input box.
  get spaces(): number {
    return this.inBox;
  }

  // No repeat has come for too long.
  lost(now: number): boolean {
    return this.state !== "idle" && now - this.last > rhythm.lostMs;
  }

  // This press may still become a hold and then removes its spaces, so nothing else may be put into the box now.
  open(now: number): boolean {
    return this.state === "erasing" || (this.state === "idle" && this.inBox > 0 && now - this.last < rhythm.firstGapMs[1]);
  }

  // Spaces that were removed for a hold that then ended too early. They belong back into the box.
  owed(): number {
    if (this.state === "erasing") return 0;
    const owed = this.erased;
    this.erased = 0;
    return owed;
  }

  // The last space that was swallowed did not belong to the hold: it was typed right after letting go.
  get tapped(): boolean {
    return this.lastGap >= rhythm.tapMs && this.lastGap <= rhythm.lostMs;
  }

  // The time of the last space stays, because the next press may already be under way.
  letGo(): void {
    const last = this.last;
    this.reset();
    this.last = last;
  }

  reset(): void {
    this.state = "idle";
    this.last = -Infinity;
    this.lastInBox = false;
    this.since = undefined;
    this.repeats = this.inBox = 0;
  }
}
