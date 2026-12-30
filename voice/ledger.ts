// What the calls cost. Kept in a file, so that the daily limit holds across restarts and crashes.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACTIVE_PER_S, AUDIO_PER_S, LIMITS, MIN_SECONDS, STANDBY_PER_S, VIDEO_PER_S } from "./limits.ts";

export type Usage = Partial<Record<"seconds" | "active_seconds" | "paused_seconds" | "video_seconds", number>>;
type State = "open" | "closed" | "unconfirmed" | "refused";
export type Entry = { startedAt: string; endedAt?: string; sessionId: string | null; usd: number; state: State };

export class Ledger {
  file: string;
  now: () => Date;
  calls: Entry[] = [];

  constructor(file: string, now = () => new Date()) {
    this.file = file;
    this.now = now;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file)) this.calls = read(file);
    // Still marked open: the last bridge died. The page ends such a call within about ten seconds,
    // so one extra minute is enough.
    for (const call of this.calls.filter(({ state }) => state === "open")) this.finish(call, false);
    this.save();
  }

  // A call over midnight counts for both days. A call from a later day counts too: the clock was set back,
  // which must not start the day again. Both can only make the limit stricter.
  get today(): number {
    const today = new Date(this.now()).setHours(0, 0, 0, 0);
    const counts = (call: Entry) =>
      call.state === "open" || [call.startedAt, call.endedAt].some((at) => at && Date.parse(at) >= today);
    return this.calls.filter(counts).reduce((sum, { usd }) => sum + usd, 0);
  }

  get left(): number {
    return Math.max(0, LIMITS.dailyUsd - this.today);
  }

  open(): Entry {
    const call: Entry = { startedAt: this.now().toISOString(), sessionId: null, usd: MIN_SECONDS * ACTIVE_PER_S, state: "open" };
    this.calls.push(call);
    this.save();
    return call;
  }

  // confirmed: OpenAI said that the session is closed.
  finish(call: Entry, confirmed: boolean): void {
    call.state = confirmed ? "closed" : "unconfirmed";
    call.endedAt = this.now().toISOString();
    if (!confirmed) call.usd += 60 * ACTIVE_PER_S;
    this.save();
  }

  // OpenAI refused to create the session, so nothing was billed.
  cancel(call: Entry): void {
    call.usd = 0;
    call.state = "refused";
    this.save();
  }

  save(): void {
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify({ calls: this.calls }, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

// A file that makes no sense must stop the voice, never reset the count.
function read(file: string): Entry[] {
  try {
    const { calls } = JSON.parse(readFileSync(file, "utf8"));
    const fine = (call: Entry) => Number.isFinite(call.usd) && call.usd >= 0 && Number.isFinite(Date.parse(call.startedAt));
    if (Array.isArray(calls) && calls.every(fine)) return calls;
  } catch {
    // Reported below.
  }
  throw new Error(`${file} is damaged, so the money already spent is unknown. The live call does not start.`);
}

// What OpenAI's own usage numbers cost. The breakdown is optional in the API.
export function serverCost(usage?: Usage | null): number {
  const n = (value?: number) => (value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0);
  if (!usage) return 0;
  if (usage.active_seconds === undefined && usage.paused_seconds === undefined) return n(usage.seconds) * ACTIVE_PER_S;
  return n(usage.active_seconds) * AUDIO_PER_S + n(usage.paused_seconds) * STANDBY_PER_S + n(usage.video_seconds) * VIDEO_PER_S;
}
