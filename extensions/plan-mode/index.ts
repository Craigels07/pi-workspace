// Plan mode: Pi looks around and plans, and changes nothing until the owner has approved the plan.
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isMcp, onlyReads } from "../mcp-guard/reading.ts";
import { askOwner, inTurn } from "../questions/ask.ts";
import { planning, setPlanning } from "./state.ts";

// Anything else is refused, also tools that are added later. bash is here because the sandbox makes the
// project read-only for it.
// subagent_steer is missing, because it could give work to a build subagent. Tools that a script or a
// search leads to are checked one by one.
const allowed = ["read", "grep", "find", "ls", "bash", "web_search", "web_read", "codemode", "tool_search", "plan_ready", "subagent_status", "subagent_stop"];
const allowedAgents = ["explore", "review"]; // review works in a copy that is thrown away
const stateType = "plan-mode-state"; // check-gate reads it
const messageType = "plan-mode";

const onMessage =
  "Plan mode is on. Change nothing: no edits, no commits, nothing sent to outside services. Commands see the project read-only. " +
  "Look around, and ask the owner what you cannot find out. Then show the finished plan with `plan_ready`: what changes in which files, in which order, and how it will be checked. " +
  "Start only after the owner has approved it.";
const offMessage = "Plan mode is off. You may make changes again.";

export default function (pi: ExtensionAPI) {
  // The owner plans with the main session. Its explore and review subagents cannot change the project.
  if (process.env.PI_SUBAGENT_RUN) return;

  function refusal(tool: string, input: Record<string, unknown>): string | undefined {
    if (tool === "bash" && process.env.PI_WORKSPACE_UNSAFE === "1") return "commands could change the project, because --unsafe turned the sandbox off";
    if (allowed.includes(tool)) return;
    if (isMcp(tool)) return onlyReads(tool, pi.getAllTools()) ? undefined : "this may write to an outside service";
    if (tool === "subagent") {
      const jobs = Array.isArray(input.jobs) ? input.jobs : [];
      const fine = jobs.length > 0 && jobs.every((job) => allowedAgents.includes(job?.agent));
      return fine ? undefined : `only these subagents can start: ${allowedAgents.join(" and ")}`;
    }
    return "this tool can change things";
  }

  // While the model writes, no command or check runs, and what it asks for next is refused.
  let writing = false;
  // What was started before the mode came on, and is not over.
  let stillRuns = false;

  function show(ctx: ExtensionContext) {
    const { theme } = ctx.ui;
    const leave = theme.fg("dim", " (shift+tab to leave)");
    const line = stillRuns
      ? theme.fg("warning", "plan mode: A command is still running and can still change files. Esc stops it.")
      : theme.fg("warning", "plan mode: nothing gets changed") + leave;
    ctx.ui.setWidget("plan-mode", planning() ? [line] : undefined, { placement: "belowEditor" });
  }

  function turn(on: boolean, ctx: ExtensionContext) {
    if (on !== planning()) {
      pi.appendEntry(stateType, { enabled: on });
      stillRuns = on && !ctx.isIdle() && !writing;
      if (on) tellBuilds(ctx);
    }
    setPlanning(on);
    show(ctx);
  }

  // The subagent extension answers with the number of builds that run or wait.
  function tellBuilds(ctx: ExtensionContext) {
    let builds = 0;
    pi.events.emit("plan-mode:builds", (count: number) => (builds += count));
    if (builds > 0) ctx.ui.notify(builds === 1 ? "1 build is still running; its changes wait until you approve." : `${builds} builds are still running; their changes wait until you approve.`, "info");
  }

  pi.on("turn_start", (_event, ctx) => {
    writing = true;
    over(ctx);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") writing = false;
  });
  pi.on("agent_settled", (_event, ctx) => over(ctx));
  function over(ctx: ExtensionContext) {
    if (!stillRuns) return;
    stillRuns = false;
    show(ctx);
  }

  const saved = (ctx: ExtensionContext): boolean | undefined => {
    const entry = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === stateType);
    return entry?.type === "custom" ? (entry.data as { enabled?: boolean }).enabled === true : undefined;
  };

  pi.registerFlag("plan", { description: "Start in plan mode", type: "boolean", default: false });
  pi.registerShortcut("shift+tab", { description: "Turn plan mode on or off", handler: (ctx) => turn(!planning(), ctx) });
  pi.registerCommand("plan", {
    description: "Turn plan mode on or off. Nothing gets changed while it is on",
    async handler(args, ctx) {
      turn(args.trim() ? true : !planning(), ctx);
      if (args.trim()) ctx.ui.setEditorText(args.trim()); // so that a request typed here is not lost
      if (ctx.mode === "print" || ctx.mode === "json") console.error("plan: use --plan to start in plan mode here.");
    },
  });

  pi.on("session_start", ({ reason }, ctx) => {
    const before = saved(ctx);
    // --plan wins at the start. A session that is opened later has its own mode, and a new one keeps the current mode.
    const on = reason === "startup" ? pi.getFlag("plan") === true || before === true : reason === "resume" ? before ?? planning() : planning();
    if (reason !== "startup" && planning() && !on) ctx.ui.notify("Plan mode is off in this session.", "info");
    if ((before ?? false) !== on) pi.appendEntry(stateType, { enabled: on });
    setPlanning(on);
    show(ctx);
  });

  // Going back in the conversation does not change the mode.
  pi.on("session_tree", (_event, ctx) => {
    if ((saved(ctx) ?? false) !== planning()) pi.appendEntry(stateType, { enabled: planning() });
  });

  // Tell the model with each message while the mode is on, so that a summary cannot lose it, and once when it ends.
  pi.on("before_agent_start", ({ messageType: kind }, ctx) => {
    if (kind !== "user") return;
    const last = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom_message" && entry.customType === messageType);
    const told = last?.type === "custom_message" && (last.details as { on?: boolean } | undefined)?.on === true;
    if (!planning() && !told) return;
    return { message: { customType: messageType, content: planning() ? onMessage : offMessage, display: false, details: { on: planning() } } };
  });

  pi.on("tool_call", ({ toolName, input }) => {
    if (!planning()) return;
    const why = refusal(toolName, input as Record<string, unknown>);
    if (why) return { block: true, reason: `Plan mode is on, so ${toolName} is refused: ${why}. Put the step into the plan instead.` };
  });

  pi.registerTool({
    name: "plan_ready",
    label: "Plan",
    exposure: "model-only", // no script may ask for the owner's approval
    executionMode: "sequential", // so that nothing beside it starts work
    description: "Only in plan mode: show the owner the finished plan and ask whether to start.",
    parameters: Type.Object({ plan: Type.String({ description: "The whole plan, in Markdown" }) }),
    renderCall: ({ plan }) => new Markdown(plan ?? "", 0, 0, getMarkdownTheme()),
    async execute(_id, _input, signal, _onUpdate, ctx) {
      const answer = (text: string, terminate = false) => ({ content: [{ type: "text" as const, text }], details: undefined, terminate });
      if (!planning()) return answer("Plan mode is off, so this needs no approval.");
      if (!ctx.hasUI) return answer("Nobody can approve a plan here. Give the plan as your answer and stop.");
      const start = "Start work";
      const choice = await askOwner(ctx, "Start work on this plan?", ["Keep planning", start], { signal });
      if (signal?.aborted || choice === undefined) return answer("Not approved. Wait for the owner.", true);
      if (choice === start) {
        turn(false, ctx);
        return answer("The owner approved the plan. Plan mode is off. Start now.");
      }
      const wish = (await inTurn(() => ctx.ui.input("What should change?", undefined, { signal }), signal))?.trim();
      return wish ? answer(`Not approved yet. The owner says: ${wish}`) : answer("Not approved. Wait for the owner.", true);
    },
  });
}
