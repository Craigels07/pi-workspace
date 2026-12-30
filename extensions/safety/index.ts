// Makes the sandbox mandatory: without a working one, tools are refused instead of running free.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  getPackageDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { askOwner, forgetQuestions } from "../questions/ask.ts";
import {
  checkFile,
  checkFolder,
  fileToOpen,
  makeOwnOutput,
  outputs,
  ownOutput,
  readableForPi,
  savedPermissionsFlag,
  savedRules,
  slowToHide,
  startOf,
  withoutHidden,
  writableFolders,
  type Limits,
} from "./file-policy.ts";
import { registerFileTools } from "./file-tools.ts";
import { inspectGit, show } from "./git-risks.ts";
import { innerRepositories } from "./inner-repositories.ts";
import { toolProblem } from "./known-tools.ts";
import { sharedTemp } from "./own-temp.ts";
import { samePlaces, type Moved } from "./places.ts";
import {
  contains,
  patchedFilesIntact,
  programProblem,
  readCheck,
  runWithoutKeys,
  shellPrefix,
  wrapCommand,
} from "./shell-check.ts";
import { secretsIn } from "./secrets.ts";
import { accept, inDetail, report, suspicious, type Found } from "./shell-guard.ts";
import { trustNeedsAnAnswer } from "./trust.ts";

const shellTools = ["bash", "powershell"];
const writeTools = ["write", "edit"];
const searchTools = ["grep", "find", "ls"];
const readTools = ["read", ...searchTools];

// Every path in a tool's input, whoever made the tool: what is under a name such as "path" or "files".
function pathsIn(input: unknown, name = ""): string[] {
  if (Array.isArray(input)) return input.flatMap((item) => pathsIn(item, name));
  if (typeof input === "object" && input !== null) return Object.entries(input).flatMap(([key, value]) => pathsIn(value, key));
  if (typeof input !== "string") return [];
  // Of a pattern, the folder it starts in.
  if (/glob/i.test(name)) return [input.replace(/[^/]*([*?[{].*)?$/s, "")].filter(Boolean);
  return /path|file|dir|folder|cwd/i.test(name) ? [input] : [];
}

export default function (pi: ExtensionAPI) {
  trustNeedsAnAnswer(pi);
  pi.registerFlag(savedPermissionsFlag, { type: "boolean", description: "Use the permissions saved for this project without trusting it. For the check gate" });
  const workspace = getAgentDir();
  // Set by `bin/pi-next --unsafe` and cleared by every other start.
  const unsafe = process.env.PI_WORKSPACE_UNSAFE === "1";
  // Pi keeps the settings it started with for "!" commands, so a problem then lasts all session.
  let startProblem: string | undefined;
  // What the owner allowed with "for this session". The patched pi-sandbox shares its own, live lists.
  let session: { readPaths: string[]; writePaths: string[] } = { readPaths: [], writePaths: [] };
  pi.events.on("pi-sandbox:allowances", (allowances) => (session = allowances as typeof session));
  // Hidden files to leave out of the results of running grep, find and ls calls.
  const searches = new Map<string, { folder: string; hidden: string[] }>();

  let outputProblem: string | undefined;

  // Each returns why tools must be refused, if they must.
  const patchProblem = () =>
    patchedFilesIntact(workspace)
      ? outputProblem
      : `pi-sandbox, or a package it uses, is not the version this workspace needs. Run bin/setup in ${workspace}, then restart Pi.`;

  const writeProblem = (ctx: ExtensionContext) => patchProblem() ?? programProblem(workspace, ctx.cwd);

  function settingsProblem(ctx: ExtensionContext): string | undefined {
    const settings = SettingsManager.create(ctx.cwd, workspace, { projectTrusted: ctx.isProjectTrusted() });
    // Pi starts this program outside the sandbox.
    if (settings.getShellPath()) return "Remove shellPath from the settings: it would run outside the sandbox.";
    if (settings.getShellCommandPrefix() !== shellPrefix) {
      return "shellCommandPrefix must be the one in this workspace's settings.json: it holds the sandbox check. Remove any other.";
    }
  }

  function shellProblem(ctx: ExtensionContext): string | undefined {
    const problem = writeProblem(ctx) ?? startProblem ?? settingsProblem(ctx);
    if (problem) return problem;
    if (contains(ctx.cwd, workspace) && !contains(workspace, ctx.cwd)) {
      return `This folder contains this workspace (${workspace}), so commands could change their own limits. Start Pi in a project folder.`;
    }
  }

  // What shell-guard.ts found after an earlier command.
  async function suspicion(ctx: ExtensionContext, command?: string, running = false): Promise<string | undefined> {
    try {
      const found = await suspicious(ctx.cwd, workspace, running);
      // The way out of a rebase that stopped. Only these exact words, so nothing else runs with it.
      if (command === "git rebase --abort" && found.every(({ waitingRebase }) => waitingRebase)) return;
      return found.length > 0 ? report(found) : undefined;
    } catch (error) {
      return `What earlier commands left behind cannot be checked: ${error instanceof Error ? error.message : error}`;
    }
  }

  const toldAbout = new Set<string>();
  function tellAboutMoved(ctx: ExtensionContext, moved: Moved[], action: "read" | "write", allowed: string[]) {
    for (const { path, was, now } of moved) {
      const key = `${action} ${path} ${now}`;
      // Not if the owner allowed the new place already.
      if (toldAbout.has(key) || allowed.some((rule) => startOf(rule, ctx.cwd) === now)) continue;
      toldAbout.add(key);
      const text = `${show(path)} is no longer allowed for ${action === "read" ? "reading" : "writing"}: it now leads to ${show(now ?? "a place that cannot be checked")}${was ? `, and when it was allowed it was ${show(was)}` : ""}. If you made this change, allow it again with /sandbox-allow ${action} ${show(path)}`;
      if (ctx.hasUI) ctx.ui.notify(text, "warning");
      else console.error(`safety: ${text}`);
    }
  }

  function tellAboutRepositories(ctx: ExtensionContext) {
    let names: string[] = [];
    try {
      names = innerRepositories(ctx.cwd).map(show);
    } catch {
      // Only a notice: the checks after it must run.
    }
    if (names.length === 0) return;
    const list = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
    ctx.ui.notify(`This folder holds other Git repositories (${list}). Their Git settings are not watched here. It is better to start Pi inside the repository you work on.`, "info");
  }

  function tellAboutSlow(ctx: ExtensionContext) {
    for (const path of slowToHide(limits(ctx)).filter((path) => !toldAbout.has(path))) {
      toldAbout.add(path);
      const text = `Shell commands are slow here because of ${path}: it is hidden, and on a Windows drive its name can be written in hundreds of ways that must all be covered. Commands are faster if it is kept outside the project.`;
      if (ctx.hasUI) ctx.ui.notify(text, "warning");
      else console.error(`safety: ${text}`);
    }
  }

  // Must run before each command: it also prepares the check that `shellPrefix` runs.
  async function shellRefusal(ctx: ExtensionContext, command?: string): Promise<string | undefined> {
    const run = runWithoutKeys(process.env);
    if (unsafe) {
      process.env.PI_SAFETY_CHECK = run;
      return;
    }
    const problem = shellProblem(ctx) ?? (await suspicion(ctx, command));
    if (problem) return problem;
    tellAboutSlow(ctx);
    try {
      process.env.PI_SAFETY_CHECK = wrapCommand(run, readCheck(workspace));
    } catch (error) {
      return `The sandbox check cannot run: ${error instanceof Error ? error.message : error}`;
    }
  }

  // pi-subagents starts some commands itself, on the host, so settings.json loads nothing from it.
  // If it is loaded another way, its tools are refused. Pi says where a tool comes from, whatever its name.
  function subagentProblem(tool: string): string | undefined {
    const from = pi.getAllTools().find(({ name }) => name === tool)?.sourceInfo;
    if (from && /\bpi-subagents\b/.test(`${from.source} ${from.path}`)) {
      return `${tool} is refused: it comes from pi-subagents, which can run commands outside the sandbox. Do this work without subagents.`;
    }
  }

  // The same rules as for commands: sandbox.json, and what the owner allowed for this project or session.
  function limits(ctx: ExtensionContext): Limits {
    const saved = savedRules(ctx.cwd, workspace, ctx.isProjectTrusted());
    const files = [join(workspace, "sandbox.json"), ...(saved && existsSync(saved) ? [saved] : [])];
    const rules = files.map((file) => {
      try {
        return JSON.parse(readFileSync(file, "utf8")).filesystem ?? {};
      } catch {
        throw new Error(`access denied: ${file} cannot be read. Repair it.`);
      }
    });
    const all = (name: string): string[] => rules.flatMap((rule) => rule[name] ?? []);
    const read = samePlaces(workspace, [...all("allowRead"), ...session.readPaths, ...readableForPi(workspace, getPackageDir())], ctx.cwd);
    const write = samePlaces(workspace, [...all("allowWrite"), ...session.writePaths], ctx.cwd);
    tellAboutMoved(ctx, read.moved, "read", read.rules);
    tellAboutMoved(ctx, write.moved, "write", write.rules);
    return {
      cwd: ctx.cwd,
      workspace,
      allowRead: read.rules,
      allowWrite: write.rules,
      // Not what a subagent's commands see under this name.
      denyRead: [...all("denyRead"), outputs, ...(process.env.PI_SUBAGENT_RUN ? [sharedTemp] : [])],
    };
  }

  async function fileProblem(tool: string, call: string, input: Record<string, unknown>, ctx: ExtensionContext): Promise<string | undefined> {
    const rules = { ...limits(ctx), secrets: await secretsIn(ctx.cwd) };
    const search = searchTools.includes(tool);
    const builtIn = pi.getAllTools().find(({ name }) => name === tool)?.sourceInfo.source === "builtin";
    const paths = pathsIn(input);
    const hidden: string[] = [];
    if (search && !input.path) paths.push(".");
    for (const path of paths) {
      const check = search
        ? checkFolder(path, rules, tool === "ls")
        : checkFile(writeTools.includes(tool) ? "write" : "read", path, rules);
      if (!check.allowed) return check.reason;
      hidden.push(...(check.hidden ?? []));
    }
    if (writeTools.includes(tool) && paths.length > 0) {
      const { isScript } = inspectGit(writableFolders(rules));
      const script = paths.find((path) => isScript(fileToOpen(path, ctx.cwd, tool === "write")));
      if (script) return `write access denied: ${script}: it holds a hook or settings that Git obeys outside the sandbox, and Git does not track it as code of the project. Ask the owner to change it.`;
    }
    // Only Pi's own results have a form that is known.
    if (!builtIn && hidden.some((path) => existsSync(path))) return `read access denied: ${hidden[0]} is hidden, and ${tool} is not Pi's own.`;
    // The real path, which file-tools.ts then opens without following links.
    if (typeof input.path === "string") input.path = fileToOpen(input.path, ctx.cwd, tool === "write");
    if (hidden.length > 0) searches.set(call, { folder: fileToOpen(String(input.path ?? "."), ctx.cwd, false), hidden });
  }

  async function refusal(tool: string, call: string, input: Record<string, unknown>, ctx: ExtensionContext): Promise<string | undefined> {
    const unknown = unsafe ? undefined : subagentProblem(tool) ?? toolProblem(pi, workspace, tool);
    if (unknown) return unknown;
    if (shellTools.includes(tool)) {
      const reason = await shellRefusal(ctx, tool === "bash" ? String(input.command).trim() : undefined);
      if (!reason && !unsafe && tool === "powershell") return "powershell is refused: it does not run in the sandbox.";
      return reason;
    }
    if (unsafe) return;
    if (writeTools.includes(tool)) return writeProblem(ctx) ?? await fileProblem(tool, call, input, ctx);
    if (readTools.includes(tool)) return patchProblem() ?? await fileProblem(tool, call, input, ctx);
  }

  pi.on("session_shutdown", ({ reason }) => {
    forgetQuestions();
    if (reason === "quit") for (const folder of ownOutput()) rmSync(folder, { recursive: true, force: true });
  });
  pi.on("session_start", async (event, ctx) => {
    if (unsafe) {
      ctx.ui.setStatus("safety", ctx.ui.theme.fg("error", "UNSAFE: sandbox checks are off"));
      return;
    }
    registerFileTools(pi);
    // Not earlier: extensions load faster with the cache in the usual temporary folder.
    try {
      makeOwnOutput();
    } catch (error) {
      outputProblem = `The output of commands cannot be kept private: ${error instanceof Error ? error.message : error}`;
    }
    if (event.reason !== "reload" && ctx.hasUI && !process.env.PI_SUBAGENT_RUN) tellAboutRepositories(ctx);
    void secretsIn(ctx.cwd).catch(() => {}); // slow on a Windows drive, so not only at the first command
    startProblem = settingsProblem(ctx);
    const problem = await shellRefusal(ctx);
    if (!problem) return;
    if (ctx.hasUI) ctx.ui.notify(problem, "error");
    else console.error(`safety: ${problem}`);
  });

  // Only typed text runs a command, never a model's, and the owner must also confirm it.
  pi.registerCommand("safety-accept", {
    description: "Allow shell commands again, after you have looked at what was reported",
    handler: async (_args, ctx) => {
      let found: Found[];
      try {
        found = await suspicious(ctx.cwd, workspace);
      } catch (error) {
        return ctx.ui.notify(`This cannot be checked, so it cannot be accepted: ${error instanceof Error ? error.message : error}`, "error");
      }
      if (found.length === 0) return ctx.ui.notify("Nothing is reported for this project.", "info");
      if (!ctx.hasUI) return console.error("safety: /safety-accept needs a session where you can answer a question.");
      const text = `${inDetail(found)}\n\nThese can start programs outside the sandbox, for example at your next git status.`;
      const yes = "Keep these changes and allow shell commands again";
      const question = `What should happen with these changes?\n${text}`;
      if ((await askOwner(ctx, question, ["Go on refusing shell commands", yes])) === yes) await accept(ctx.cwd, workspace, found);
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const reason = await refusal(event.toolName, event.toolCallId, event.input as Record<string, unknown>, ctx);
    if (reason) return { block: true, reason };
  });

  // For extensions/outside: why no command may start now.
  pi.events.on("safety:ask", (question) => {
    const { ctx, reply } = question as { ctx: ExtensionContext; reply(answer: Promise<string | undefined>): void };
    // In this order, so that a command which ends in between is seen by the second.
    reply(suspicion(ctx, undefined, true).then((problem) => problem ?? shellRefusal(ctx)));
  });

  pi.on("tool_result", async (event, ctx) => {
    if (shellTools.includes(event.toolName) && !unsafe && ctx.hasUI) {
      const problem = await suspicion(ctx);
      if (problem) ctx.ui.notify(problem, "error");
    }
    const search = searches.get(event.toolCallId);
    if (!search) return;
    searches.delete(event.toolCallId);
    // Pi's `details` can hold the same text once more.
    const content = event.content.map((part) =>
      part.type === "text" ? { ...part, text: withoutHidden(event.toolName, part.text, search.folder, search.hidden) } : part,
    );
    return { content, details: {} };
  });

  // For "!" commands. Pi loads this folder before its packages, so this runs before pi-sandbox's handler.
  pi.on("user_bash", async (event, ctx) => {
    const reason = await shellRefusal(ctx, event.command.trim());
    if (reason) return { result: { output: reason, exitCode: 97, cancelled: false, truncated: false } };
  });
}
