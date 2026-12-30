// Runs the project's own checks, from .pi/checks.json, when the agent has finished and files changed.
// A failure goes back to the agent, at most twice. Then the owner sees it.
import { getAgentDir, ProjectTrustStore, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  checksFile,
  checksFileExists,
  failureMessage,
  parseChecks,
  readChecksFile,
  shorten,
  type Check,
  type ChecksFile,
  type Failure,
} from "./checks.ts";
import { openSandboxShell, startMs, type SandboxShell } from "./sandbox-shell.ts";
import { stateCommand } from "./project-state.ts";

const maxRounds = 2;
// How long looking at the files may take. On a Windows drive it takes seconds.
const firstLookMs = 60_000; // in the background, while the model works
const firstWaitMs = 2_000; // what the first change of a run waits for it, once the gate's own Pi has started
const secondLookMs = 5_000; // when the agent has finished
const maxNotice = 300;
const readTools = ["read", "grep", "find", "ls", "web_search", "web_read"];

export default function (pi: ExtensionAPI) {
  // As read at the session start. The agent cannot change them afterwards.
  let checks: Check[] = [];
  let trusted = false;
  let startFile: string | undefined;
  let reportedFile: string | undefined;

  let shell: SandboxShell | undefined;
  // The project's files before the first change that no check has covered yet.
  let before: Promise<string | undefined> | undefined;
  let leftOver = false; // `before` is from an earlier run, which ended unchecked
  let acted = false; // the agent used a tool that can change files
  let measuring = true; // until looking at the files fails once
  const looking = new AbortController();
  let rounds = 0; // failures sent back to the agent
  let failures: Failure[] = []; // the last time
  let usedTool = false; // one that can change something, since that time
  let questions = 0; // dialogs waiting for the owner

  function tell(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error") {
    if (ctx.hasUI) ctx.ui.notify(shorten(text, maxNotice), level);
    else console.error(text);
  }

  // To compare what the file holds, or what is wrong with it.
  const asText = (file: ChecksFile | undefined) => file && JSON.stringify(file);

  // Plan mode records its state in the session. Without write and edit, the same holds.
  function planning(ctx: ExtensionContext): boolean {
    const tools = pi.getActiveTools();
    if (!tools.includes("write") && !tools.includes("edit")) return true;
    const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === "plan-mode-state");
    return entry?.type === "custom" && (entry.data as { enabled?: boolean } | undefined)?.enabled === true;
  }

  // A shell that has died is replaced.
  function openShell(ctx: ExtensionContext): SandboxShell {
    if (!shell || shell.hasEnded()) shell = openSandboxShell(ctx.cwd);
    return shell;
  }

  // Undefined if it cannot be told. That counts as changed.
  async function projectState(ctx: ExtensionContext, timeoutMs: number): Promise<string | undefined> {
    if (!measuring) return;
    const used = openShell(ctx);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, looking.signal]) : looking.signal;
    const stopped = () => signal.aborted || shell !== used; // The run was stopped, or ended first.
    try {
      const { output, exitCode, timedOut } = await used.run(stateCommand, { timeoutMs, signal });
      if (stopped()) return;
      if (exitCode === 0 && !timedOut) return output;
      stopMeasuring(ctx, timedOut ? "it takes too long" : output.split("\n")[0]);
    } catch (error) {
      if (!stopped()) stopMeasuring(ctx, error instanceof Error ? error.message : `${error}`);
    }
  }

  function stopMeasuring(ctx: ExtensionContext, why: string) {
    if (!measuring) return;
    measuring = false;
    looking.abort();
    const text = `Cannot tell whether files changed: ${shorten(why, 100)}. For the rest of this session, the checks run whenever the agent used a tool that can change files.`;
    tell(ctx, text, "warning");
  }

  async function runChecks(ctx: ExtensionContext): Promise<Failure[]> {
    const found: Failure[] = [];
    for (const { name, command, timeoutMinutes } of checks) {
      ctx.ui.setStatus("check-gate", `Checking: ${name}`);
      const result = await openShell(ctx).run(command, { timeoutMs: timeoutMinutes * 60_000, signal: ctx.signal });
      if (result.exitCode === 0 && !result.timedOut) continue;
      const reason = result.timedOut ? `stopped after ${timeoutMinutes} minutes` : `exit code ${result.exitCode}`;
      found.push({ name, command, reason, output: result.output });
    }
    return found;
  }

  // The changes so far have been dealt with.
  function finish() {
    before = undefined;
    leftOver = false;
    acted = false;
    rounds = 0;
  }

  pi.on("session_start", (_event, ctx) => {
    // Subagents never trust the project, so this also keeps the gate out of them.
    if (!ctx.isProjectTrusted()) return;
    // Pi also trusts a folder for one session, or without asking when it holds nothing that Pi itself
    // loads. Neither is enough to run its commands. The file is not opened before this.
    trusted = new ProjectTrustStore(getAgentDir()).get(ctx.cwd) === true;
    if (!trusted) {
      if (checksFileExists(ctx.cwd)) {
        tell(ctx, `Checks are off: no saved trust for this project. To run the commands in ${checksFile}, use /trust, then /reload.`, "warning");
      }
      return;
    }
    const file = readChecksFile(ctx.cwd);
    startFile = reportedFile = asText(file);
    if (!file) return;
    try {
      if ("problem" in file) throw new Error(file.problem);
      checks = parseChecks(file.text);
    } catch (error) {
      tell(ctx, `Checks are off. Correct ${checksFile}: ${(error as Error).message}.`, "error");
    }
  });

  // Look at the files while the model is still thinking.
  pi.on("agent_start", (_event, ctx) => {
    if (checks.length > 0 && !planning(ctx)) before ??= projectState(ctx, firstLookMs);
  });

  pi.on("tool_call", async (event, ctx) => {
    if (checks.length === 0 || readTools.includes(event.toolName)) return;
    usedTool = true;
    if (planning(ctx)) return;
    before ??= projectState(ctx, firstLookMs);
    // Not `before` alone: under load, the start of the shell can take longer than the look itself. It ends after startMs.
    const looked = before;
    await finishes(Promise.race([looked, shell?.ready.catch(() => looked)]), startMs + 1_000, ctx.signal);
    const inTime = await finishes(looked, firstWaitMs, ctx.signal);
    if (ctx.signal?.aborted) return;
    if (!inTime) {
      stopMeasuring(ctx, "it takes too long");
      before = Promise.resolve(undefined);
    }
    acted = true;
  });
  // The owner's own commands can fix something, too.
  pi.on("user_bash", () => void (usedTool = true));

  pi.on("ui_prompt_start", () => void questions++);
  pi.on("ui_prompt_end", () => void questions--);

  // Not agent_before_settle: only here does Escape reach ctx.signal.
  pi.on("turn_end", async (event, ctx) => {
    const finished = event.outcome === "completed" && event.toolResults.length === 0 && !ctx.hasPendingMessages();
    if (!acted || !finished || questions > 0 || planning(ctx)) return;
    const started = Date.now();
    try {
      ctx.ui.setStatus("check-gate", "Checking");
      const repeat = rounds > 0 && !usedTool; // The checks would find the same.
      if (rounds === 0) {
        const first = await before;
        const unchanged = first !== undefined && first === (await projectState(ctx, secondLookMs));
        ctx.signal?.throwIfAborted();
        if (unchanged) return finish();
      }
      if (!repeat) {
        usedTool = false;
        failures = await runChecks(ctx);
      }
      if (failures.length > 0 && planning(ctx)) {
        // Plan mode came on meanwhile. Nothing may be fixed now, and a check that writes could not work.
        tell(ctx, `Checks failed: ${failures.map(({ name }) => name).join(", ")}. Plan mode is on, so they run again after the next change.`, "warning");
        leftOver = true;
        acted = false;
        return;
      }
      if (failures.length === 0) {
        const names = checks.map(({ name }) => name).join(", ");
        const seconds = Math.round((Date.now() - started) / 1000);
        tell(ctx, `Checks passed: ${shorten(names, 200)} (${seconds} s)`, "info");
        return finish();
      }

      const again = !repeat && rounds < maxRounds;
      let intro: string;
      if (again) {
        rounds++;
        intro =
          `The project's checks failed (round ${rounds} of ${maxRounds}). Fix the cause, without weakening a test or a check. ` +
          "If you cannot, or it failed before your change, say so.";
      } else {
        const why = repeat ? "and the agent has changed nothing since the last time" : `after ${maxRounds} rounds of fixes`;
        intro = `The checks still fail, ${why}. The owner decides what happens next.`;
      }
      const content = failureMessage(intro, failures);
      if (!again) {
        const names = failures.map(({ name, reason }) => `${name}: ${reason}`).join("; ");
        tell(ctx, ctx.hasUI ? `Checks still fail: ${names}` : content, "error");
        finish();
      }
      const message = { type: "custom_message" as const, customType: "check-gate", content, display: true };
      return { entries: [...event.entries, message], ...(again ? { continue: true } : {}) };
    } catch (error) {
      // After an abort, the next run checks these changes too.
      if (ctx.signal?.aborted) return;
      const why = error instanceof Error ? error.message : error;
      tell(ctx, `Checks could not run. Any changes are checked together with the next ones. The reason: ${why}`, "error");
      leftOver = true;
      acted = false;
    } finally {
      ctx.ui.setStatus("check-gate", undefined);
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    if (acted) {
      leftOver = true;
      const why = event.aborted ? "you stopped the run" : questions > 0 ? "a question is open" : "the run did not finish normally";
      tell(ctx, `Checks did not finish, because ${why}. Any changes are checked together with the next ones.`, "warning");
    } else if (!leftOver) {
      before = undefined;
    }
    acted = false;
    rounds = 0;
    // A new one next time, so that it has the permissions saved for this project until then. Those for a session only are not passed on.
    void closeShell();

    if (!trusted) return;
    const file = asText(readChecksFile(ctx.cwd));
    if (file === reportedFile) return;
    reportedFile = file;
    if (file !== startFile) {
      tell(ctx, `${checksFile} changed during this session. The checks from the session start stay in use. If the change is yours, use /reload.`, "warning");
    }
  });

  async function closeShell() {
    const open = shell;
    shell = undefined;
    await open?.close();
  }
  pi.on("session_shutdown", closeShell);
}

// Whether the work finishes in time, and before an abort.
async function finishes(work: Promise<unknown>, timeoutMs: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false;
  let stop = () => {};
  const stopped = new Promise<boolean>((resolve) => (stop = () => resolve(false)));
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work.then(() => true), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
