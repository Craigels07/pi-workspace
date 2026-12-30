// Copies of this repository to start Pi in. They have no sign-in (auth.json) and no
// models.json, so a test cannot reach a real provider, whatever model it ends up asking for.
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");
const parts = ["AGENTS.md", "agents", "skills", "prompts", "bin", "extensions", "voice", "patches", "roles.json", "keybindings.json", "settings.json", "sandbox.json", "package.json", "npm/package.json"];

export function copyWorkspace(copy: string): string {
  for (const path of parts) cpSync(join(root, path), join(copy, path), { recursive: true });
  // Tools that tests invent. Without this file, which this repository never has, they are refused.
  writeFileSync(join(copy, "extensions", "safety", "test-tools.json"), JSON.stringify([
    ...["bash", "edit", "extra", "find", "grep", "ls", "other", "read", "write", "something_new", "subagent", "subagent_steer"],
    ...["mcp__x__list_issues", "mcp__x__save_issue", "mcp__x__get_wrong", "mcp__x__delete_it"],
  ]));
  // Real folders, as after bin/setup, that hold links. The package that tests change is copied.
  for (const folder of ["node_modules", "npm/node_modules"]) {
    mkdirSync(join(copy, folder));
    for (const name of readdirSync(join(root, folder)).filter((name) => name !== "pi-sandbox")) {
      symlinkSync(join(root, folder, name), join(copy, folder, name));
    }
  }
  const packages = join(root, "npm", "node_modules");
  cpSync(join(packages, "pi-sandbox"), join(copy, "npm", "node_modules", "pi-sandbox"), { recursive: true });
  return copy;
}

// One copy per test file. In this repository, which Git ignores and the sandbox policy hides.
let shared: string | undefined;
export function sharedWorkspace(): string {
  if (!shared) {
    mkdirSync(join(root, ".test-workspaces"), { recursive: true });
    const copy = mkdtempSync(join(root, ".test-workspaces", "copy-"));
    process.on("exit", () => rmSync(copy, { recursive: true, force: true }));
    shared = copyWorkspace(copy);
  }
  return shared;
}

// Pi itself creates an auth.json holding "{}". Judged by size and kind, never by reading it.
export function refuseSignIn(workspace: string): void {
  const stat = (file: string) => lstatSync(join(workspace, file), { throwIfNoEntry: false });
  const auth = stat("auth.json");
  if ((auth && (!auth.isFile() || auth.size > 2)) || stat("models.json")) {
    throw new Error(`Refusing to test in ${workspace}: with its auth.json or models.json, Pi could reach a real provider`);
  }
}
