// Asks the owner to choose. The first choice is the selected one, so it must be the safe one.
import { ExtensionSelectorComponent, type ExtensionContext, type ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, matchesKey } from "@earendil-works/pi-tui";

const quietMs = 500;
const longestTurnMs = 10 * 60_000;
// Reports of the mouse and the focus, and the terminal's answers to Pi, are not typing.
const notTyped = /^\x1b(\]|P|\[(\?|<|M|[IO]$))/;
// Text, also when it arrives in one piece, and a paste.
const isText = (keys: string) => /^([^\x00-\x1f\x7f]|\x1b\[200~)/.test(keys) || decodePrintableKey(keys) !== undefined;

// Every extension has its own copy of this file, so what the copies share is kept globally.
// last: the newest question in the queue. open: those that the owner sees. dictated: when dictation last had a key or words.
type Shared = { last: Promise<void>; open: Set<object>; dictated: number };
const shared: Shared = ((globalThis as any)[Symbol.for("pi-workspace.questions")] ??= { last: Promise.resolve(), open: new Set(), dictated: 0 });

// For extensions/dictate: a key pressed for it, or just after its words arrive, is not meant for a question.
export const questionOpen = () => shared.open.size > 0;
export const dictating = () => void (shared.dictated = Date.now());

// A question takes the keys from the input box, and the owner may be typing there. So text never reaches it,
// because "j" and "k" move the selection. Other keys do only after half a second without any.
// Also used by the question in patches/pi-sandbox-0.9.2.patch.
export function ignoreTyping() {
  let last = Date.now();
  return (keys: string) => {
    // Escape and Ctrl+C say no, which is always safe.
    if (notTyped.test(keys) || matchesKey(keys, "escape") || matchesKey(keys, "ctrl+c")) return;
    if (Date.now() - Math.max(last, shared.dictated) >= quietMs && !isText(keys)) return;
    last = Date.now();
    return { consume: true };
  };
}

// The question about trust comes before there is a session, and Pi then has no way to listen to keys. So this changes a
// method of Pi 1.12.0 while the question is open. extensions/safety/trust.ts checks that Pi has it.
function listenToSelector(listener: ReturnType<typeof ignoreTyping>) {
  const { handleInput } = ExtensionSelectorComponent.prototype;
  ExtensionSelectorComponent.prototype.handleInput = function (keys) {
    if (!listener(keys)) handleInput.call(this, keys);
  };
  return () => void (ExtensionSelectorComponent.prototype.handleInput = handleInput);
}

// Only one question is open at a time, because one would take the keys from a text field above it.
// Opens a question when those before it have ended. Undefined if it was aborted before that.
export async function inTurn<T>(open: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return;
  const before = shared.last;
  const mine = {};
  let leave!: () => void;
  const left = new Promise<void>((done) => (leave = () => (shared.open.delete(mine), done())));
  shared.last = before.then(() => left);
  signal?.addEventListener("abort", leave, { once: true });
  try {
    await Promise.race([before, left]);
    if (signal?.aborted) return;
    setTimeout(leave, longestTurnMs).unref(); // if it never ends
    shared.open.add(mine);
    return await open();
  } finally {
    leave();
  }
}

// For the end of a session: Pi then closes its questions without an answer.
export function forgetQuestions() {
  shared.last = Promise.resolve();
  shared.open.clear();
}

type Asker = { mode: ExtensionContext["mode"]; ui: Pick<ExtensionContext["ui"], "select"> & Partial<ExtensionContext["ui"]> };

export async function askOwner(ctx: Asker, title: string, choices: string[], options?: ExtensionUIDialogOptions): Promise<string | undefined> {
  return inTurn(() => ask(ctx, title, choices, options), options?.signal);
}

async function ask(ctx: Asker, title: string, choices: string[], options?: ExtensionUIDialogOptions): Promise<string | undefined> {
  const listener = ignoreTyping();
  const stop = ctx.ui.onTerminalInput?.(listener) ?? listenToSelector(listener);
  try {
    const hint = ctx.mode === "tui" ? "\nKeys count after a short pause." : "";
    return await ctx.ui.select(title + hint, choices, { blockedKind: "permission", ...options });
  } finally {
    stop();
  }
}
