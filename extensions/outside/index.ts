// run_outside: one command outside the sandbox, after the owner said yes to exactly this one. Every call asks.
import { stripVTControlCharacters } from "node:util";
import { createBashToolDefinition, type AgentToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkCommand } from "../../npm/node_modules/cc-safety-net/dist/api.js";
import { european } from "../model-roles/roles.ts";
import { planning } from "../plan-mode/state.ts";
import { askOwner } from "../questions/ask.ts";
import { show } from "../safety/git-risks.ts";
import { exec } from "./run.ts";

const limitMinutes = 10;
const [no, yes] = ["No, do not run it", "Yes, run it once"];

// Printable ASCII and the letters of western European languages. Any other character can be invisible, change the
// direction of the text, be wider than it looks to us, or look like one of these.
const plain = /^[ -~À-ÖØ-öø-ÿ]+$/;
const other = /[^ -~À-ÖØ-öø-ÿ]/gu;

// Output for the terminal and the model, without characters that a terminal obeys or that hide or turn text.
const clean = (text: string) =>
  stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]|[\u2028\u2029]/gu, "");

// Around the question: its frame, choices and help, and Pi's footer of up to three lines and one spare.
const linesAround = 13;
const hintLines = 1; // added by askOwner

// The bars show where a line of the command ends, so that no space is lost and no line break is taken for a space.
function framed(command: string, width: number): string[] {
  const lines = [];
  for (let i = 0; i < command.length; i += width) lines.push(`│ ${command.slice(i, i + width).padEnd(width)} │`);
  return lines;
}

// Undefined if it does not fit on the owner's screen, of which at most 80x24 count.
function question(command: string, reason: string, cwd: string): string | undefined {
  const width = Math.min(80, process.stdout.columns || 80) - 2;
  const rows = Math.min(24, process.stdout.rows || 24);
  // On the row that says whose words they are. On a row of their own they could pass for ours.
  const label = "Pi's reason, in its own words: ";
  const room = Math.max(0, width - label.length - 2);
  const words = reason.replaceAll('"', "'").replace(/\s+/g, " ").replace(other, "?").trim();
  const text = [
    "Run this command once, outside the sandbox?",
    ...framed(command, Math.max(1, width - 4)),
    `Folder: ${show(cwd)}`,
    `${label}"${words.length > room ? `${words.slice(0, Math.max(0, room - 3))}...` : words}"`,
    "It has your full access, your logins and Pi's model keys. So has project code that it starts (npm, scripts, Git hooks, Docker). Pi may have written it.",
  ].join("\n");
  return wrapTextWithAnsi(text, width).length + hintLines + linesAround <= rows ? text : undefined;
}

// Why nobody can be asked here.
function refusedHere(ctx: ExtensionContext): string | undefined {
  if (process.env.PI_SUBAGENT_RUN) return "a subagent never runs commands outside the sandbox. Name the command in your report";
  if (european()) return "European mode runs nothing outside the sandbox. Give the owner the command for their own terminal";
  if (planning()) return "plan mode is on. Put the command into the plan";
  if (ctx.mode !== "tui") return "nobody can answer at a terminal here. Give the owner the command for their own terminal";
}

function refusedCommand(command: string, cwd: string): string | undefined {
  if (/[\r\n]/.test(command)) return "the command must be one line. Join steps with &&, ask for each one by itself, or put long text into a file and name that file";
  const char = command.match(other)?.[0];
  if (char) return `the command holds ${show(char)} (U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}), and the owner may not see such a character as it is. Leave it out, or put the text into a file and name that file`;
  if (!plain.test(command) || command.trim() === "") return "the command is empty";
  const verdict = checkCommand({ command, cwd });
  if (verdict.kind !== "allow") return verdict.reason;
}

export default function (pi: ExtensionAPI) {
  // Whether extensions/safety refuses commands now. Without its answer, nothing runs.
  async function unsafeNow(ctx: ExtensionContext): Promise<string | undefined> {
    const answers: Array<Promise<string | undefined>> = [];
    pi.events.emit("safety:ask", { ctx, reply: (answer: Promise<string | undefined>) => answers.push(answer) });
    if (answers.length === 0) return "the safety extension does not answer";
    return (await Promise.all(answers)).find((problem) => problem !== undefined);
  }

  const bash = createBashToolDefinition(process.cwd(), { operations: { exec } });
  const failed = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
  const refused = (why: string) => failed(`Not run: ${why}`);
  // The file with the full output keeps every character.
  const cleaned = <T extends AgentToolResult<any>>(result: T): T => ({
    ...result,
    content: result.content.map((part) => (part.type === "text" ? { ...part, text: clean(part.text) } : part)),
  });

  pi.registerTool({
    name: "run_outside",
    label: "Outside the sandbox",
    description:
      "Run one command outside the sandbox, after the owner agrees. Only for what cannot work in the sandbox: git push, fetching from a private repository, gh, docker. " +
      `One line, no input, at most ${limitMinutes} minutes. What it leaves in the background ends with it, but containers and programs with a session of their own go on: ` +
      "start services with docker compose up -d, and tell the owner what you left running.",
    parameters: Type.Object({
      command: Type.String({ description: "One line for Bash, short enough to read at a glance" }),
      reason: Type.String({ description: "Why, for the owner, in one short line" }),
    }),
    exposure: "model-only", // no script may call it
    executionMode: "sequential", // one question after the other
    renderCall: (args, theme, context) =>
      bash.renderCall!({ command: typeof args?.command === "string" ? `${show(args.command)}  (outside the sandbox)` : "" }, theme, context as any),
    renderResult: bash.renderResult as any,
    async execute(id, { command, reason }, signal, onUpdate, ctx) {
      const { cwd } = ctx;
      const problem = refusedHere(ctx) ?? refusedCommand(command, cwd) ?? (await unsafeNow(ctx));
      if (problem) return refused(problem);
      const text = question(command, reason, cwd);
      if (!text) return refused("the command is too long to be seen whole on the owner's screen, of which at most 80x24 count. Make it shorter, ask for each step by itself, or put long text into a file and name that file");
      if ((await askOwner(ctx, text, [no, yes], { signal })) !== yes) {
        return failed("The owner said no, so it was not run. Do not try it again or in another way. Say what is left undone.");
      }
      // The project, a script that the command names and the mode can have changed while the question was open.
      const changed = (await unsafeNow(ctx)) ?? refusedCommand(command, cwd) ?? refusedHere(ctx);
      if (changed) return refused(changed);
      try {
        const result = await bash.execute(id, { command, timeout: limitMinutes * 60 }, signal, onUpdate && ((update) => onUpdate(cleaned(update))), ctx);
        const { content, details, isError } = cleaned(result);
        return { content: isError ? [...content, { type: "text" as const, text: noInput }] : content, details, isError };
      } catch (error) {
        // Stopped by the owner or by the time limit.
        return cleaned(failed(`${error instanceof Error ? error.message : error}\n${noInput}`));
      }
    },
  });
}

const noInput = "The command had no terminal and no input. If it needs a password or an answer, give the owner the exact command for their own terminal.";
