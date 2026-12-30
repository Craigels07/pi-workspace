// MCP tools: reading is free, and anything else asks the owner first, with everything it would send. This also
// holds for scripts and for tools that a server adds later. Subagents and European mode have no MCP.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { askOwner } from "../questions/ask.ts";
import { planning } from "../plan-mode/state.ts";
import { isMcp, nameOf, onlyReads } from "./reading.ts";

const yes = "Yes, send it";

// Control characters could change what the terminal shows, and invisible ones could hide something.
// Further lines are indented, so that a value cannot look like another one.
function shown(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.replace(/(?!\n)[\p{C}\p{DI}]/gu, "").replaceAll("\n", "\n    ");
}

// As much as leaves room for the answers below it, because the question does not scroll.
function fitting(lines: string[]): string[] {
  const { columns = 80, rows = 24 } = process.stdout;
  const wrapped = wrapTextWithAnsi(lines.join("\n"), columns - 2);
  const room = Math.max(4, rows - 15);
  return wrapped.length <= room ? lines : [...wrapped.slice(0, room - 1), `  ... and ${wrapped.length - room + 1} more lines. All of it is above.`];
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async ({ toolName, input }, ctx) => {
    if (!isMcp(toolName)) return;
    const refuse = (reason: string) => ({ block: true, reason });
    if (process.env.PI_WORKSPACE_EU) return refuse("MCP is off in European mode.");
    if (process.env.PI_SUBAGENT_RUN) return refuse("Subagents have no MCP. Say in your report what you need from it.");
    if (onlyReads(toolName, pi.getAllTools())) return;
    if (planning()) return refuse(`Plan mode is on, so ${toolName} is refused: it may write to an outside service. Put the step into the plan instead.`);
    if (!ctx.hasUI) return refuse(`${toolName} may write to an outside service, and nobody can be asked here. Say in your answer what you wanted to send.`);
    // Short values first, so that a long text does not push them out.
    const lines = Object.entries(input as Record<string, unknown>).map(([name, value]) => `  ${shown(name)}: ${shown(value)}`);
    lines.sort((a, b) => a.length - b.length);
    const [first = "", ...rest] = shown(toolName.split("__")[1]);
    const title = `Send this to ${first.toUpperCase()}${rest.join("")}? (${shown(nameOf(toolName))})`;
    const short = fitting(lines);
    if (short !== lines) ctx.ui.notify([title, ...lines].join("\n"), "info");
    if ((await askOwner(ctx, [title, ...short].join("\n"), ["No", yes], { signal: ctx.signal })) !== yes) return refuse("The owner said no, so nothing was sent. Do not try it in another way.");
  });

  // For extensions/safety, which refuses MCP tools without this answer. Last, so that it means the guard above works.
  pi.events.on("mcp-guard:ask", (yes) => (yes as () => void)());
}
