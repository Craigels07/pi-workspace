// Records in the session which models may have made changes, as "model-edit" entries. In JSON and
// RPC mode the entries are also sent as events, so a parent process sees a subagent's.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { family } from "./roles.ts";

export type Edit = { model: string; family: string; tool: string; path?: string };

const entryType = "model-edit";
// Any other tool may change files. That can name too many authors, but never too few.
const readOnly = ["read", "grep", "find", "ls", "web_search", "web_read"];

// The families that may have made changes in this session, for reviewModelFor. All branches count,
// because /tree does not take changes back. A fork lacks what came after it, so it adds "", which
// stands for an unknown author. Changes from before the session are not in here: subagents/authors.ts adds
// "" for those, and saves what subagents did with recordSubagentEdits, so that it outlives a reload.
export function editFamilies(session: Pick<ExtensionContext["sessionManager"], "getEntries" | "getHeader">): string[] {
  const found = families(session.getEntries());
  return session.getHeader()?.parentSession ? [...new Set([...found, ""])] : found;
}

// The same from all events that a subagent sent in JSON or RPC mode. Add them to the families of the
// session that started it.
export function subagentEditFamilies(events: Array<{ type: string; entry?: unknown }>): string[] {
  return families(events.flatMap((event) => (event.type === "entry_appended" ? [event.entry] : [])));
}

// `lost` means that an event did not arrive, so an author may be missing.
export function recordSubagentEdits(pi: ExtensionAPI, events: Parameters<typeof subagentEditFamilies>[0], lost: boolean): void {
  for (const family of [...subagentEditFamilies(events), ...(lost ? [""] : [])]) {
    pi.appendEntry<Edit>(entryType, { model: "", family, tool: "subagent" });
  }
}

function families(entries: unknown[]): string[] {
  const edits = (entries as Array<{ type?: string; customType?: string; data?: Edit }>).filter((entry) => entry?.type === "custom" && entry.customType === entryType);
  return [...new Set(edits.map((edit) => edit.data?.family ?? ""))];
}

export function recordEdits(pi: ExtensionAPI): void {
  let author = { model: "", family: "" };

  // Without a session file, the header does not tell that this is a fork.
  pi.on("session_start", ({ reason }, ctx) => {
    if (reason === "fork" && !ctx.sessionManager.getHeader()?.parentSession) pi.appendEntry<Edit>(entryType, { ...author, tool: "fork" });
  });

  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    // A proxy may have passed the request to another model. If so, it is named in the answer.
    author = { model: `${message.provider}/${message.model}`, family: family(`${message.provider}/${message.responseModel ?? message.model}`) };
  });

  // Before the tool runs, so that a command that is stopped halfway counts too.
  pi.on("tool_call", ({ toolName, input }) => {
    if (readOnly.includes(toolName) && isOurs(toolName)) return;
    const path = toolName === "write" || toolName === "edit" ? { path: String(input.path) } : {};
    pi.appendEntry<Edit>(entryType, { ...author, tool: toolName, ...path });
  });

  // Pi's own tool, the safety extension's version of it, or a tool of our web extension. Another extension can use the same name.
  function isOurs(tool: string): boolean {
    const from = pi.getAllTools().find(({ name }) => name === tool)?.sourceInfo.path;
    if (from === undefined) return false;
    if (from === `builtin:${tool}`) return true;
    try {
      return realpathSync(from) === realpathSync(join(getAgentDir(), "extensions", tool.startsWith("web_") ? "web" : "safety", "index.ts"));
    } catch {
      return false; // Not a file.
    }
  }
}
