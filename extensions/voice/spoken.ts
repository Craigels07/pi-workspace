// Which spoken words belong together. Only this decides it; the bridge just passes words on.
import type { ToPi } from "../../voice/link.ts";

export type Words = Extract<ToPi, { type: "request" }>;

// A request and everything that was added to it.
export type Spoken = {
  id: string; // of its first part
  parts: Map<string, string>; // the owner's words by message id, in order
  at: number; // when the newest part arrived
  done?: boolean; // Pi has finished it
  over?: number; // when it was refused, stopped or aborted: nothing continues it after that
};

const FOLLOW_MS = 5_000; // words that begin this soon after a request belong to it

export function place(latest: Spoken | undefined, { at, handed }: Pick<Words, "at" | "handed">): "new" | "addition" | "dropped" | "unused" | "leftover" {
  if (latest && at - latest.at <= FOLLOW_MS) {
    if (latest.over === undefined) {
      // Pi is done with it, and GPT-Live takes this for a request: a new one.
      if (!(latest.done && handed)) return "addition";
    } else if (at < latest.over) {
      return "dropped"; // the rest of a sentence whose first half is gone
    }
  }
  // OpenAI has no event that tells an addition from a remark, so without a hand-over this may be ordinary talk.
  if (handed) return "new";
  return latest?.over !== undefined && at - latest.over <= FOLLOW_MS ? "leftover" : "unused";
}

export const adds = ({ id, to }: { id: string; to: Spoken }): boolean => id !== to.id;
