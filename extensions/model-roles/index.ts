// Each role in roles.json is a model of its own, role/<name>. It uses the first model on its list,
// and goes on with the next when one is used up or keeps failing.
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clampThinkingLevel, type Api, type Model } from "@earendil-works/pi-ai";
import { compact, SettingsManager, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordEdits } from "./edits.ts";
import { failureKind, type FailureKind } from "./errors.ts";
import { onlyEuropean } from "./europe.ts";
import { european, readRoles, roleNames, shareLoginCheck, stateFile, type Role } from "./roles.ts";
import { rest, resting } from "./state.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
// Between two successful answers. No role needs more.
const maxSwitches = 5;

export default function (pi: ExtensionAPI) {
  const roles = readRoles();
  if (european()) onlyEuropean(pi, roles.eu);
  recordEdits(pi);

  // One turn stays on one model unless that fails. `failed` holds what the current request has
  // tried, and `faults` how often its model has failed.
  type Turn = { role?: Role; model?: string; failed: Set<string>; faults: number };
  const newTurn = (role?: Role): Turn => ({ role, failed: new Set(), faults: 0 });
  let turn = newTurn();
  // Counted apart from the turn, so that nothing can make Pi switch for ever.
  let switches = 0;
  // The status of the last response, if it was an error.
  let httpStatus: number | undefined;
  // The model last shown to the user, by role.
  const shown = new Map<Role, string>();

  function find(name: string, ctx: ExtensionContext): Model<Api> | undefined {
    const slash = name.indexOf("/");
    return ctx.modelRegistry.find(name.slice(0, slash), name.slice(slash + 1));
  }

  function problem(name: string, ctx: ExtensionContext): string | undefined {
    const model = find(name, ctx);
    if (!model) return `Pi does not know ${name}`;
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) return `no login for ${model.provider}, needed for ${name}`;
  }

  function show(role: Role, model: string, reason: string, ctx: ExtensionContext) {
    shown.set(role, model);
    say(`role/${role}: ${reason}${model}`, ctx);
  }

  function say(line: string, ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.notify(line, "warning");
    else console.error(line);
  }

  // The model for a new turn.
  function choose(role: Role, ctx: ExtensionContext): string {
    const list = roles[role];
    if (list.length === 0) throw new Error(`role/${role} has no models yet. Add them to roles.json.`);
    const first = list[0];
    // A missing login is for the owner to fix, not a reason to use something else.
    const missing = problem(first, ctx);
    const file = join(getAgentDir(), "roles.json").replace(homedir(), "~"); // short: reports of subagents cut long errors
    if (missing) throw new Error(`role/${role}: ${missing}. Sign in with /login, or put a model you have first in "${european() ? "eu" : role}" in ${file}, then /reload.`);
    const rested = resting(stateFile());
    const model = list.find((name) => !rested.has(name) && !problem(name, ctx)) ?? first;
    if (model !== (shown.get(role) ?? first)) {
      show(role, model, model === first ? (rested.has(first) ? "all models are resting, trying " : "back to ") : `${first} is resting after a failure, now `, ctx);
    }
    return model;
  }

  const untried = (role: Role, ctx: ExtensionContext) => roles[role].filter((name) => !turn.failed.has(name) && !problem(name, ctx));

  // Go to the next model if this error is a reason to. False: stay. `last` means that Pi will not
  // try the same model again itself.
  function moveOn(role: Role, model: string, kind: FailureKind, last: boolean, ctx: ExtensionContext): boolean {
    if (kind !== "limit" && kind !== "busy") return false;
    if (kind === "busy" && ++turn.faults < 2 && !last) return false;
    rest(stateFile(), model);
    turn.failed.add(model);
    const rested = resting(stateFile());
    const left = untried(role, ctx);
    // A resting model is still better than giving up.
    const next = left.find((name) => !rested.has(name)) ?? left[0];
    if (!next || switches >= maxSwitches) return false;
    switches++;
    turn.model = next;
    turn.faults = 0;
    show(role, next, `${model} ${kind === "limit" ? "has reached its limit" : "is not answering"}, now `, ctx);
    return true;
  }

  // Why Pi stops here, if its own error message may not make that clear.
  function explain(role: Role, model: string, kind: FailureKind, ctx: ExtensionContext) {
    if (kind === "missing") say(`role/${role}: ${model} does not exist or was retired. Change it in roles.json`, ctx);
    if (kind !== "limit" && kind !== "busy") return;
    if (untried(role, ctx).length > 0) {
      return say(`role/${role}: stopped after ${switches} switches without an answer, a new message tries again`, ctx);
    }
    const first = roles[role][0];
    const until = resting(stateFile()).get(first);
    const time = until && new Date(until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    say(`role/${role}: no model left.${time ? ` ${first} rests until ${time}, a new message tries again now` : ""}`, ctx);
  }

  for (const role of roleNames) {
    pi.registerVirtualModel({
      provider: "role",
      id: role,
      name: `Role: ${role}`,
      thinkingLevels: [...levels],
      route({ reason, failed, thinkingLevel }, ctx) {
        // A call from outside the conversation, such as an extension's, has no part in the turn.
        if (reason === "direct") return { model: find(choose(role, ctx), ctx)!, thinkingLevel };
        // The user can pick another role while a turn runs.
        if (turn.role !== role) turn = newTurn(role);
        // Pi has dropped the failed answer from the conversation, and never ran its tool calls.
        if (failed) moveOn(role, nameOf(failed.model), failureKind(failed.message.errorMessage, httpStatus), false, ctx);
        httpStatus = undefined; // A request can fail before it is sent.
        turn.model ??= choose(role, ctx);
        return { model: find(turn.model, ctx)!, thinkingLevel };
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    shareLoginCheck((name) => !problem(name, ctx));
  });

  pi.on("before_provider_request", () => void (httpStatus = undefined));
  pi.on("after_provider_response", ({ status }) => void (httpStatus = status >= 400 ? status : undefined));

  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
    turn.failed.clear();
    turn.faults = 0;
    switches = 0;
  });

  // Pi has given up on the request: it never retries a used-up plan. Drop the failed answer, as
  // Pi's own retry does, and let Pi go on from the last message or tool result.
  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome !== "error") return;
    const branch = ctx.sessionManager.getBranch();
    const entry = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
    if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "error") return;
    // Pi drops a failed answer before it waits to retry. If the answer is gone but no other
    // followed, the user stopped the wait. Extensions are not told in another way.
    if (branch.some((edit) => edit.type === "context_edit" && edit.targetId === entry.id)) return;
    const { provider, model, errorMessage } = entry.message;
    const name = `${provider}/${model}`;
    const kind = failureKind(errorMessage, httpStatus);
    const role = roleOf(ctx.model);
    if (!role) {
      // Chosen by hand: never rerouted, but others should know.
      if (kind === "limit" || kind === "busy") rest(stateFile(), name);
      return;
    }
    // Choosing a model failed, so no model did.
    if (provider === "role") return;
    if (!moveOn(role, name, kind, true, ctx)) return explain(role, name, kind, ctx);
    return { entries: [...event.entries, { type: "context_edit", targetId: entry.id, replacement: null }], continue: true };
  });

  pi.on("agent_settled", () => {
    turn = newTurn();
    switches = 0;
  });

  // Pi asks for one model per summary and gives up if it fails. Make the same summary here, so that
  // the next model can take over. If none can, Pi tries once more itself and shows the error.
  pi.on("session_before_compact", async (event, ctx) => {
    const role = roleOf(ctx.model);
    if (!role) return;
    const { preparation, customInstructions, signal } = event;
    // Pi leaves out the file lists of summaries made by extensions, so add them again.
    const previous = event.branchEntries.findLast((entry) => entry.type === "compaction");
    const files = previous?.type === "compaction" && previous.fromHook ? (previous.details as { readFiles?: string[]; modifiedFiles?: string[] }) : undefined;
    files?.readFiles?.forEach((file) => preparation.fileOps.read.add(file));
    files?.modifiedFiles?.forEach((file) => preparation.fileOps.edited.add(file));

    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false });
    const inTurn = turn.model !== undefined;
    if (turn.role !== role) turn = newTurn(role);
    try {
      turn.model ??= choose(role, ctx);
      for (;;) {
        const name: string = turn.model!;
        const model = find(name, ctx)!;
        try {
          const level = clampThinkingLevel(model, pi.getThinkingLevel());
          const stream = (...request: Parameters<typeof ctx.modelRegistry.streamSimple>) => ctx.modelRegistry.streamSimple(...request);
          return { compaction: await compact(preparation, model, undefined, undefined, customInstructions, signal, level, stream) };
        } catch (error) {
          const kind = failureKind(error instanceof Error ? error.message : undefined);
          if (signal.aborted) return;
          if (moveOn(role, name, kind, false, ctx)) continue;
          if (kind !== "busy" || turn.faults !== 1) return explain(role, name, kind, ctx);
          await sleep(settings.getRetrySettings().baseDelayMs, undefined, { signal });
        }
      }
    } catch {
      return; // Stopped by the user, or no model could be chosen, which Pi shows.
    } finally {
      if (!inTurn) {
        turn = newTurn();
        switches = 0;
      }
    }
  });
}

const nameOf = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

const roleOf = (model?: { provider: string; id: string }) => (model?.provider === "role" ? (model.id as Role) : undefined);
