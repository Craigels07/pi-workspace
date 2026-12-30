// roles.json, model families, and the choice of a reviewer. Other extensions may import this file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resting } from "./state.ts";

export const roleNames = ["main", "build", "review", "explore", "strong", "open", "eu"] as const;
export type Role = (typeof roleNames)[number];

export const stateFile = () => join(getAgentDir(), "resting-models.jsonl");

// Set by `bin/pi-next --eu`, and inherited by every Pi that this one starts through the launcher.
export const european = () => Boolean(process.env.PI_WORKSPACE_EU);

// Always the workspace's own file, never one in a project. In European mode, every role is "eu".
export function readRoles(): Record<Role, string[]> {
  const file = join(getAgentDir(), "roles.json");
  const roles = JSON.parse(readFileSync(file, "utf8"));
  for (const name of roleNames) {
    const list = roles?.[name];
    if (!Array.isArray(list) || !list.every((model) => typeof model === "string" && /^[^/]+\/./.test(model))) {
      throw new Error(`"${name}" in ${file} must be a list of models such as "provider/model"`);
    }
  }
  return european() ? Object.fromEntries(roleNames.map((name) => [name, roles.eu])) : roles;
}

const families: Array<[RegExp, string]> = [
  [/claude/, "anthropic"],
  [/gpt|codex/, "openai"],
  [/gemini|gemma/, "google"],
  [/glm/, "glm"],
  [/qwen/, "qwen"],
  [/deepseek/, "deepseek"],
  [/mistral|devstral|magistral/, "mistral"],
  [/grok/, "xai"],
];

// By the model's own name, because one provider can offer several families. A model with an
// unknown name counts as a family named after its provider.
export function family(model: string): string {
  const slash = model.indexOf("/");
  const name = model.slice(slash + 1).toLowerCase();
  return families.find(([pattern]) => pattern.test(name))?.[1] ?? (slash < 0 ? model : model.slice(0, slash));
}

// Pi loads each extension with its own copy of this file, so the running one shares this check here.
const loginCheck = Symbol.for("pi-workspace.has-login");
type Shared = { [loginCheck]?: (model: string) => boolean };
export const shareLoginCheck = (check: (model: string) => boolean) => void ((globalThis as Shared)[loginCheck] = check);

// The model to review a change made by these families: another family if one is available. A model
// that is resting or has no login is not. `family` says how the reviewer relates to the authors, for
// the report. It is "unknown" if not every author is known.
export function reviewModelFor(families: string[], role: "review" | "strong" = "review"): { model: string; family: "different" | "same" | "unknown" } {
  const list = readRoles()[role];
  if (list.length === 0) throw new Error(`The ${role} role has no models in roles.json`);
  const hasLogin = (globalThis as Shared)[loginCheck] ?? (() => true);
  const rested = resting(stateFile());
  const available = list.filter((model) => !rested.has(model) && hasLogin(model));
  const model = available.find((model) => !families.includes(family(model))) ?? available[0] ?? list[0];
  return { model, family: compareFamily(model, families) };
}

// Also for a model that took over from the chosen one.
export function compareFamily(model: string, families: string[]): "different" | "same" | "unknown" {
  if (families.includes(family(model))) return "same";
  return families.length > 0 && families.every(Boolean) ? "different" : "unknown";
}
