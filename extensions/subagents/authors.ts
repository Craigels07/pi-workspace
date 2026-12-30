// Who may have made the changes that a review looks at, so that another model family can judge them.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openSandboxShell, type SandboxShell } from "../check-gate/sandbox-shell.ts";
import { editFamilies } from "../model-roles/edits.ts";
import { lookScript } from "./git.ts";

const entryType = "project-at-start";
// `commit` is the last one from before, if the project had no other changes then.
type Look = { commit?: string };
const timeoutMs = 30_000;

export function trackAuthors(pi: ExtensionAPI) {
  let looking: Promise<void> | undefined;
  let shell: SandboxShell | undefined;
  let closed = false;

  // A change that the agent makes meanwhile counts as an old one. That errs on the safe side.
  async function look(ctx: ExtensionContext) {
    let commit: string | undefined;
    try {
      shell = openSandboxShell(ctx.cwd);
      const { output, exitCode, timedOut } = await shell.run(lookScript, { timeoutMs });
      if (exitCode === 0 && !timedOut) commit = /^[0-9a-f]{40,64}$/m.exec(output)?.[0];
    } catch {
      // Then it is not known.
    }
    await shell?.close();
    if (!closed) pi.appendEntry<Look>(entryType, { commit });
  }

  const looks = (ctx: ExtensionContext) =>
    ctx.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom" && entry.customType === entryType ? [entry.data as Look] : []));

  pi.on("session_start", ({ reason }, ctx) => {
    // The changes there are now may well be this session's own.
    if (reason === "reload" && looks(ctx).length > 0) looking = Promise.resolve();
  });
  // While the model is still thinking.
  pi.on("agent_start", (_event, ctx) => void (looking ??= look(ctx)));
  pi.on("session_shutdown", async () => {
    closed = true;
    await shell?.close();
  });

  // The families of all authors in this session, with "" if some changes are older or not all are known, and
  // the commit it started from.
  return async (ctx: ExtensionContext): Promise<{ families: string[]; commit?: string }> => {
    await (looking ??= look(ctx));
    const known = looks(ctx).length > 0 && looks(ctx).every(({ commit }) => commit);
    return { families: [...editFamilies(ctx.sessionManager), ...(known ? [] : [""])], commit: looks(ctx).at(-1)?.commit };
  };
}
