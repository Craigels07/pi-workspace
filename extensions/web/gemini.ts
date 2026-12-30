// Gemini charges for searches. So the owner hears about the first one, and is asked after many. Searches of
// subagents count too.
import { appendFileSync, rmSync, statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askOwner } from "../questions/ask.ts";
import type { knownAddresses } from "./addresses.ts";

const most = 30;
// What /reload must not forget. Pi then loads this file again, so it is kept here meanwhile.
const key = Symbol.for("pi-workspace.gemini-searches");
type Kept = { counter: string; told: boolean; limit: number };
const shared = globalThis as { [key]?: Kept };

export function countGemini(pi: ExtensionAPI, { counter, newCounter, keepCounter }: Pick<ReturnType<typeof knownAddresses>, "counter" | "newCounter" | "keepCounter">, subagent: boolean) {
  const kept = shared[key];
  delete shared[key];
  if (kept) keepCounter(kept.counter);
  let { told, limit } = kept ?? { told: false, limit: most };
  const count = () => statSync(counter(), { throwIfNoEntry: false })?.size ?? 0;

  function tell(ctx: ExtensionContext) {
    if (told) return;
    told = true;
    const text = "Searching with Gemini, because ChatGPT is not available. This can cost money: about 1.4 cents a search once the free ones are used up.";
    if (ctx.hasUI) ctx.ui.notify(text, "warning");
    else console.error(text);
  }
  if (!subagent) {
    // Only now extensions/safety has made this Pi's own temporary folder. What a killed Pi leaves there gets removed.
    if (!kept) pi.on("session_start", () => keepCounter(newCounter()));
    // A subagent may have been first.
    pi.on("turn_end", (_event, ctx) => void (count() > 0 && tell(ctx)));
    pi.on("session_shutdown", ({ reason }) => {
      if (reason === "reload") shared[key] = { counter: counter(), told, limit };
      else rmSync(counter(), { force: true });
    });
  }

  // Throws if this search must not start. One question at a time.
  let questions: Promise<unknown> = Promise.resolve();
  return (ctx: ExtensionContext, signal?: AbortSignal): Promise<void> => {
    const allowed = questions.then(async () => {
      signal?.throwIfAborted();
      if (count() >= limit) {
        const full = `ChatGPT is not available, and this session has used its ${limit} Gemini searches, which can cost money.`;
        if (subagent || !ctx.hasUI) throw new Error(`${full} Nobody can be asked here. Say in your answer what you wanted to find.`);
        const yes = `Yes, ${most} more`;
        if ((await askOwner(ctx, `Go on searching with Gemini?\n${full}`, ["No", yes], { signal })) !== yes) throw new Error("The owner said no to more searches with Gemini.");
        limit += most;
      }
      appendFileSync(counter(), "x", { mode: 0o600 });
      if (!subagent) tell(ctx);
    });
    questions = allowed.catch(() => {});
    return allowed;
  };
}
