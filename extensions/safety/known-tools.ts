// The tools that may be called, by the folder of this workspace they come from. Any other is refused, because nothing
// here knows what it does. Pi's own tools have no file, and MCP tools count only with the extension that guards them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionRunner, type ExtensionAPI, type SourceInfo } from "@earendil-works/pi-coding-agent";
import { inside, realPath } from "./file-policy.ts";

const known: Record<string, string[]> = {
  "npm/node_modules/pi-sandbox": ["bash", "sandbox_status", "sandbox_request_access"],
  "extensions/safety": ["read", "write", "edit"],
  "extensions/subagents": ["subagent", "subagent_status", "subagent_steer", "subagent_stop"],
  "extensions/plan-mode": ["plan_ready"],
  "extensions/outside": ["run_outside"],
  "extensions/web": ["web_search", "web_read"],
};

// Pi shows an extension only the tool that it calls: the first registration of a name, in the order in which it loaded
// the extensions. So this changes a method of Pi 1.12.0, which sees all of them and runs after each registration.
type Registered = { extensions: Array<{ tools: Map<string, { sourceInfo: SourceInfo }> }> };
let runner: Registered | undefined;
const { getAllRegisteredTools } = ExtensionRunner.prototype;
if (typeof getAllRegisteredTools !== "function") throw new Error("this Pi has no ExtensionRunner.getAllRegisteredTools, which the check of tools needs. Install Pi 1.12.0 again with bin/setup, or adapt extensions/safety/known-tools.ts.");
ExtensionRunner.prototype.getAllRegisteredTools = function () {
  runner = this as unknown as Registered;
  return getAllRegisteredTools.call(this);
};

export function toolProblem(pi: ExtensionAPI, workspace: string, tool: string): string | undefined {
  const called = pi.getAllTools().find(({ name }) => name === tool)?.sourceInfo;
  if (!called) return; // Pi itself says that there is no such tool.
  if (!runner) return `${tool} is refused: nobody can tell where it comes from.`;
  const all = runner.extensions.flatMap(({ tools }) => tools.get(tool)?.sourceInfo ?? []);
  for (const from of [called, ...all]) {
    const problem = sourceProblem(pi, workspace, tool, from);
    if (problem) return problem;
  }
}

function sourceProblem(pi: ExtensionAPI, workspace: string, tool: string, from: SourceInfo): string | undefined {
  if (from.path === "builtin:mcp") {
    let guarded = false;
    pi.events.emit("mcp-guard:ask", () => (guarded = true));
    return guarded ? undefined : `${tool} is refused: MCP tools need extensions/mcp-guard, which is not loaded.`;
  }
  // A project can have a package with the name "builtin", but its path is that of a file.
  if (from.source === "builtin" && from.path.startsWith("builtin:")) return;
  const path = realPath(from.path);
  if (Object.entries(known).some(([folder, tools]) => tools.includes(tool) && inside(realPath(join(workspace, folder)), path))) return;
  // Only the copies made by tests/support/workspace.ts have this file.
  const invented = join(workspace, "extensions", "safety", "test-tools.json");
  if (existsSync(invented) && JSON.parse(readFileSync(invented, "utf8")).includes(tool)) return;
  return `${tool} is refused: it comes from ${from.path}, and nobody has checked what it does. The owner can allow it by adding it to extensions/safety/known-tools.ts in a clone of this workspace.`;
}
