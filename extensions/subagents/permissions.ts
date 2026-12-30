// What the owner allowed the main session to read, and which websites, for a subagent that starts now. Never
// writing, and nothing that would show it a protected file, another run, or the original of its private copy.
// What the project's settings refuse goes with it. It goes through a file in the run folder, which no command can reach, with its hash in the environment.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { european } from "../model-roles/roles.ts";
import { checkFile, expandHome, inside, realPath, savedRules } from "../safety/file-policy.ts";
import { isSecret } from "../safety/secret-names.ts";
import { samePlaces } from "../safety/places.ts";
import { runsFolder } from "./folders.ts";

// `filesystem` and `network` have the form of sandbox.json, because pi-sandbox and extensions/safety read this file
// in the place of the project's saved settings (savedRules in file-policy.ts).
export type Allowed = { readPaths: string[]; domains: string[] };
export type Permissions = Allowed & { filesystem: { denyRead: string[] }; network: { deniedDomains: string[] } };

// Names on a Windows drive ignore case.
const within = (parent: string, path: string) => inside(parent.toLowerCase(), path.toLowerCase());

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
const readRules = (file?: string) => (file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const unique = (items: string[]) => [...new Set(items)];

// A refusal as a full path, and for a place in the project also as seen from the project, for a private copy.
function refusal(rule: string, cwd: string): string[] {
  const star = rule.indexOf("*");
  const path = resolve(cwd, expandHome(star >= 0 && !rule.includes("/") ? `**/${rule}` : rule));
  const split = star < 0 ? path.length : path.lastIndexOf("/", path.indexOf("*"));
  const full = realPath(path.slice(0, split) || "/").replace(/\/$/, "") + path.slice(split);
  return within(cwd, full) ? [full, `.${full.slice(cwd.length)}`] : [full];
}

// `session` is what the owner allowed for this session, and `copy` the subagent's private copy, if it has one.
export function permissionsFor(options: { cwd: string; trusted: boolean; session: Allowed; copy?: string }): Permissions & { left: string[] } {
  const { trusted, session, copy } = options;
  const cwd = realpathSync(options.cwd);
  const workspace = realpathSync(getAgentDir());
  const saved = readRules(savedRules(cwd, workspace, trusted));
  const general = strings(readRules(join(workspace, "sandbox.json")).filesystem?.denyRead);
  const place = (rule: string) => realPath(resolve(cwd, expandHome(rule)));
  // Folders with keys and other settings. /home and the like are only hidden because most of them is private.
  const keys = general.filter((rule) => !rule.includes("*")).map(place).filter((path) => path !== homedir() && within(homedir(), path));
  const denyRead = unique([...general, ...strings(saved.filesystem?.denyRead)].flatMap((rule) => refusal(rule, cwd)));
  const left: string[] = [];

  function problem(rule: string, path: string): string | undefined {
    if (rule.includes("*")) return "it is a pattern";
    if (isSecret(path) || /(^|\/)\.(pi|git|env)(\/|$)/i.test(path) || keys.some((key) => within(key, path))) return "it is protected";
    if (within(cwd, path)) {
      const seen = join(copy ?? cwd, path.slice(cwd.length));
      if (existsSync(path) && !existsSync(seen)) return "it is not in its copy of the project";
      return hides(copy ?? cwd, denyRead)(path.slice(cwd.length + 1)) ? "settings refuse it" : undefined;
    }
    if (copy && within(path, cwd)) return "it holds this project, and the subagent works in a copy";
    if ([workspace, runsFolder()].some((own) => within(own, path) || within(path, own))) return "it holds files of this workspace";
  }

  // Before links are followed: an allowed path that was replaced by a link since is no longer allowed.
  const allowed = samePlaces(workspace, [...strings(saved.filesystem?.allowRead), ...session.readPaths], options.cwd);
  left.push(...allowed.moved.map(({ path }) => `reading ${path}, because it leads somewhere else now`));
  const readPaths = allowed.rules.flatMap((rule) => {
    const path = place(rule);
    const why = problem(rule, path);
    if (why) left.push(`reading ${rule}, because ${why}`);
    // It reads the project anyway, or its copy.
    return why || within(cwd, path) ? [] : [path];
  });
  // In European mode, only what was allowed in this session counts.
  const domains = [...(european() ? [] : strings(saved.network?.allowedDomains)), ...session.domains];
  const lower = (names: string[]) => unique(names.map((name) => name.toLowerCase()));
  return {
    ...{ readPaths: unique(readPaths), domains: lower(domains), left: unique(left) },
    ...{ filesystem: { denyRead }, network: { deniedDomains: lower(strings(saved.network?.deniedDomains)) } },
  };
}

// Whether these refusals hide a file from a subagent that works in `folder`. Secret names are for whyNever in copies.ts.
export function hides(folder: string, denyRead: string[]): (path: string) => boolean {
  const limits = { cwd: folder, workspace: getAgentDir(), allowRead: ["."], allowWrite: [], denyRead, onlyRules: true };
  return (path) => !checkFile("read", join(folder, path), limits).allowed;
}

export const permissionsFile = (folder: string) => join(folder, "permissions.json");
export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

// In the subagent: adds them to what pi-sandbox allows in its session. Ends the process if they are not as sent.
export function usePermissions(pi: ExtensionAPI): void {
  let sent: Permissions;
  try {
    const text = readFileSync(permissionsFile(process.env.PI_SUBAGENT_FOLDER ?? ""), "utf8");
    if (hashOf(text) !== process.env.PI_SUBAGENT_PERMISSIONS) throw new Error("they were changed");
    sent = JSON.parse(text);
    const { readPaths, domains, filesystem: { denyRead, ...moreFiles }, network: { deniedDomains, ...moreNetwork }, ...more } = sent;
    if (![readPaths, domains, denyRead, deniedDomains].every((list) => Array.isArray(list) && list.every((item) => typeof item === "string"))) throw new Error("they are damaged");
    if (Object.keys({ ...more, ...moreFiles, ...moreNetwork }).length > 0) throw new Error("they hold more than reading and websites");
    const moved = readPaths.find((path) => !isAbsolute(path) || realPath(path) !== path);
    if (moved !== undefined) throw new Error(`${moved} now leads somewhere else`);
  } catch (error) {
    console.error(`This subagent does not start, because its permissions cannot be used: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  let allowances: Allowed | undefined;
  pi.events.on("pi-sandbox:allowances", (live) => (allowances = live as Allowed));
  // Extensions of this workspace start before pi-sandbox, which then builds its rules from these.
  pi.on("session_start", () => {
    allowances?.readPaths.push(...sent.readPaths);
    allowances?.domains.push(...sent.domains);
  });
}
