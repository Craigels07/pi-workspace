// Which files Pi's own file tools may read and write. They run inside Pi, where no sandbox limits them.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSecretInProject } from "./secret-names.ts";

// What secrets.ts found: `files` with secret names, and those whose content anyone can read `inGit`.
export type Secrets = { files: string[]; inGit: string[]; complete: boolean };
export type Limits = {
  cwd: string;
  workspace: string;
  allowRead: string[];
  allowWrite: string[];
  denyRead: string[];
  secrets?: Secrets;
  onlyRules?: boolean; // whoever asks looks at secret names itself
  parsed?: Map<string, Rule>; // for one decision, so that each rule is looked up once
};
type Rule = { base: string; pattern?: string };
type Verdict = { allowed: true; hidden?: string[] } | { allowed: false; reason: string };

// What the running Pi loads or trusts from this workspace. Some can hold commands, trust a project, or instruct the model.
// bin/setup and Git's hooks run some of the rest. At a start, Pi moves tools/ to bin/ and commands/ to prompts/.
export const workspaceFolders = [
  ...["sandbox-projects", "extensions", "voice", "patches", "npm", "node_modules", "bin", "agents", "skills", "prompts", "themes"],
  ...["tools", "commands", ".githooks", "tests"],
  "dictation", // its model runs in a program that opens the microphone
];
export const workspaceFiles = [
  ...["sandbox.json", "settings.json", "models.json", "models-store.json", "mcp.json", "trust.json", "keybindings.json", "roles.json"],
  ...["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "SYSTEM.md", "APPEND_SYSTEM.md"],
  ...["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc", ".gitignore"], // the last keeps logins out of commits
];

// Outside the project, but Pi's instructions send the model there.
export const readableForPi = (workspace: string, piPackage: string) => [piPackage, join(workspace, "skills"), "~/.agents/skills", ...ownOutput()];

// Pi writes the full output of long commands to its temporary folder. Each Pi gets one in this folder, which is
// hidden. So no session or subagent reads what another one's commands gave.
export const outputs = `/tmp/pi-output-${process.getuid!()}`;
export const ownOutput = () => (dirname(tmpdir()) === outputs ? [tmpdir()] : []);
export function makeOwnOutput() {
  if (ownOutput().some(exists)) return; // after /reload
  mkdirSync(outputs, { recursive: true, mode: 0o700 });
  const found = lstatSync(outputs);
  if (!found.isDirectory() || found.uid !== process.getuid!()) throw new Error(`${outputs} is not a folder of your own. Remove it.`);
  removeOldOutputs(outputs);
  process.env.TMPDIR = mkdtempSync(`${outputs}/${process.pid}-`);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// What a Pi that was killed left behind. A folder's name begins with the number of its process.
export function removeOldOutputs(folder: string) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const pid = /^(\d+)-\w{6}$/.exec(name)?.[1];
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (!pid || !found?.isDirectory() || Date.now() - found.mtimeMs < 3 * 24 * 60 * 60_000 || isRunning(Number(pid))) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // The next Pi tries again.
    }
  }
}

// The file with what the owner saved for a project, if it counts. A subagent only has its own list, from the main
// session. The check gate starts its own Pi with this flag: it runs only in a trusted project, but its Pi does not
// trust it, so that it loads none of the project's code.
export const savedPermissionsFlag = "saved-permissions";
export function savedRules(cwd: string, workspace: string, trusted: boolean): string | undefined {
  if (process.env.PI_SUBAGENT_RUN) return join(process.env.PI_SUBAGENT_FOLDER!, "permissions.json");
  if (!trusted && !process.argv.includes(`--${savedPermissionsFlag}`)) return undefined;
  return join(workspace, "sandbox-projects", `${createHash("sha256").update(realpathSync(cwd)).digest("hex")}.json`);
}

export function inside(parent: string, path: string): boolean {
  return `${path}/`.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

// The same, but for refusals: names on a Windows drive ignore case.
const insideAnyCase = (parent: string, path: string) => inside(parent.toLowerCase(), path.toLowerCase());

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const sameFile = (a: string, b: string) => {
  const [one, two] = [a, b].map((path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }));
  return one !== undefined && one.ino === two?.ino && one.dev === two.dev;
};

// Windows gives a file a short name too: GIT~1 is .git.
function longName(folder: string, name: string): string {
  if (!/~\d/.test(name) || !exists(join(folder, name))) return name;
  const names = readdirSync(folder);
  return names.includes(name) ? name : names.find((other) => sameFile(join(folder, name), join(folder, other))) ?? name;
}

const windowsDrive = 0x01021997; // the kind of file system that WSL uses for them
const letters = (name: string) => [...name].filter((char) => char.toLowerCase() !== char.toUpperCase()).length;
const casings = (name: string) =>
  [...name].reduce((made, char) => [...new Set([char.toLowerCase(), char.toUpperCase()])].flatMap((c) => made.map((start) => start + c)), [""]);

// The names Windows may choose from: AUTH~1.JSO, or with a checksum when it is short or taken, PIC454~1 for .pi.
// The formula is not documented, but only names that lead to the same file are used.
function shortNames(name: string): string[] {
  let sum = 0;
  for (const char of name) sum = (sum * 37 + char.charCodeAt(0)) & 0xffff;
  const mixed = Math.abs(Math.imul(sum, 314159269));
  const checked = (mixed - Number((BigInt(mixed) * 1152921497n) >> 60n) * 1000000007) & 0xffff;
  const digits = [...checked.toString(16).padStart(4, "0")].reverse().join("");
  const start = basename(name, extname(name)).replace(/[. ]/g, "");
  return [start.slice(0, 6), start.slice(0, 2) + digits].flatMap((begin) =>
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${begin}~${n}${extname(name).slice(0, 4)}`),
  );
}

const onWindowsDrive = (root: string) => statfsSync(root).type === windowsDrive;
const fileId = (path: string, times = false) => {
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return found && [found.ino, ...(times ? [found.ctimeNs] : [])].join(" ");
};

// Every other name for something in `root` on a Windows drive, such as .GIT and GIT~1 for .git. The sandbox
// protects one name only. Elsewhere there are none. Kept for the session, because each lookup takes about
// 0.3 ms there, and found again when the file or a folder on the way is another one or was changed.
const knownNames = new Map<string, { ids: string; names: string[] }>();
export function otherNames(path: string, root: string): string[] {
  if (!exists(path) || !onWindowsDrive(root)) return [];
  const same = (one: string, id?: string) => id !== undefined && fileId(one) === id; // it can vanish meanwhile
  const parts = relative(root, path).split("/");
  // Not the time of a folder: it changes with every new file in it, which gives no other file a new name.
  const ids = [fileId(path, true), ...parts.map((_, i) => fileId(join(root, ...parts.slice(0, i))))].join("\0");
  const known = knownNames.get(path);
  // Windows can make a folder care about upper and lower case, so also try the last name.
  if (known?.ids === ids && known.names.slice(-1).every((name) => sameFile(path, name))) return known.names;
  let folder = root;
  let all = [root];
  for (const name of parts) {
    const place = join(folder, name);
    const id = fileId(place);
    const names = [name, ...shortNames(name).filter((other) => same(join(folder, other), id))];
    if (names.reduce((sum, one) => sum + 2 ** letters(one), 0) * all.length > 1024) {
      throw new Error(`${path} has too many names on a Windows drive to protect them all`);
    }
    all = all.flatMap((parent) => names.flatMap(casings).map((one) => join(parent, one)));
    folder = place;
  }
  const id = fileId(path);
  const names = all.filter((other) => other !== path && same(other, id));
  knownNames.set(path, { ids, names });
  return names;
}

// Follow links one name at a time, as the kernel does, also when the last names do not exist yet.
// Returns every place on the way; the last one is the real path.
function follow(path: string): string[] {
  const names = path.split("/");
  const places = ["/"];
  for (let links = 0; names.length > 0; ) {
    const here = places.at(-1)!;
    const name = longName(here, names.shift()!);
    if (name === "" || name === ".") continue;
    const next = name === ".." ? dirname(here) : join(here, name);
    places.push(next);
    let target: string;
    try {
      target = readlinkSync(next);
    } catch (error) {
      if (["EINVAL", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code!)) continue; // not a link
      throw error;
    }
    if (++links > 40) throw new Error("too many links");
    places.push(target.startsWith("/") ? "/" : here);
    names.unshift(...target.split("/"));
  }
  return places;
}

export const realPath = (path: string) => follow(path).at(-1)!;

export const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path);

// The places a path can mean: as Pi reads it, with plain spaces or without a leading @, as pi-sandbox and
// other tools read it, and the spellings from macOS that Pi also tries, if they exist.
function spellings(path: string, cwd: string): string[] {
  const given = path.startsWith("file://") ? fileURLToPath(path) : path;
  const plain = given.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  const place = (text: string) => resolve(cwd, expandHome(text));
  const always = [given, plain, given.replace(/^@/, ""), plain.replace(/^@/, "")];
  const variants = always.flatMap((text) =>
    [text, text.replace(/ (AM|PM)\./gi, "\u202F$1."), text.normalize("NFD")].flatMap((form) => [form, form.replaceAll("'", "\u2019")]),
  );
  return [...new Set([...always.map(place), ...variants.map(place).filter(exists)])];
}

// The real path a tool should open: the first spelling that exists. A new file gets the name as given.
export function fileToOpen(path: string, cwd: string, isNew: boolean): string {
  const places = spellings(path, cwd);
  return realPath(isNew ? places[0] : places.find(exists) ?? places[0]);
}

// A rule from sandbox.json as a real folder or file, and the pattern below it if it holds a *.
function parseRule(rule: string, { cwd, parsed }: Pick<Limits, "cwd" | "parsed">): Rule {
  const known = parsed?.get(rule) ?? readRule(rule, cwd);
  parsed?.set(rule, known);
  return known;
}

const fullRule = (rule: string, cwd: string) => resolve(cwd, expandHome(rule.includes("*") && !rule.includes("/") ? `**/${rule}` : rule));

// The path that a rule names, or for a pattern the folder it starts in. Links are not followed.
export function startOf(rule: string, cwd: string): string {
  const path = fullRule(rule, cwd);
  return rule.includes("*") ? path.slice(0, path.lastIndexOf("/", path.indexOf("*"))) || "/" : path;
}

function readRule(rule: string, cwd: string): Rule {
  const path = fullRule(rule, cwd);
  const base = realPath(startOf(rule, cwd));
  if (!rule.includes("*")) return { base };
  const start = path.lastIndexOf("/", path.indexOf("*"));
  const pattern = path
    .slice(start + 1)
    .replace(/[.^$+?{}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*/g, (stars) => ({ "**/": "(.*/)?", "**": ".*", "*": "[^/]*" })[stars]!);
  return { base, pattern };
}

// How closely the best of these rules fits, or -1. The closest rule wins, as in the sandbox.
function closeness(rules: string[], path: string, limits: Limits, anyCase = false): number {
  return Math.max(-1, ...fits(rules, path, limits, anyCase));
}

function fits(rules: string[], path: string, limits: Limits, anyCase = false): number[] {
  return rules.map((rule) => {
    const { base, pattern } = parseRule(rule, limits);
    if (!(anyCase ? insideAnyCase : inside)(base, path)) return -1;
    const depth = 2 * base.split("/").filter(Boolean).length;
    if (pattern === undefined) return depth;
    const below = path.slice(base === "/" ? 1 : base.length + 1);
    return new RegExp(`^${pattern}(/|$)`, anyCase ? "i" : "").test(below) ? depth + 1 : -1;
  });
}

export function isHidden(path: string, limits: Limits): boolean {
  const { allowRead, allowWrite, denyRead } = limits;
  if (closeness(denyRead, path, limits, true) > closeness([...allowRead, ...allowWrite], path, limits)) return true;
  return isSecretFile(path, limits);
}

// A file with a secret name in the project, unless the owner allowed it, or a folder or pattern that holds it. That the
// whole project is allowed does not count.
function isSecretFile(path: string, limits: Limits): boolean {
  const { cwd, secrets, onlyRules } = limits;
  if (onlyRules || path === cwd || !insideAnyCase(cwd, path) || secrets?.inGit.includes(path)) return false;
  if (!isSecretInProject(path.slice(cwd.length + 1)) && !secrets?.files.includes(path)) return false;
  const narrow = [...limits.allowRead, ...limits.allowWrite].filter((rule) => {
    const { base, pattern } = parseRule(rule, limits);
    return pattern !== undefined || (base !== cwd && inside(cwd, base));
  });
  return closeness(narrow, path, limits) < 0;
}

// The secret files in a folder that exist and are hidden.
export const secretsBelow = (folder: string, limits: Limits): string[] =>
  (limits.secrets?.files ?? []).filter((path) => inside(folder, path) && isSecretFile(path, limits));

// The places below a folder that a rule without a * hides, whether they exist or not.
export function hiddenBelow(folder: string, limits: Limits): string[] {
  const places = limits.denyRead.filter((rule) => !rule.includes("*")).map((rule) => parseRule(rule, limits).base);
  return [...new Set(places)].filter((place) => place !== folder && insideAnyCase(folder, place) && isHidden(place, limits));
}

// The same for a secret file in any folder. Every spelling of a long path would be millions of names, and each one
// costs a command about 3 ms. So only the likely ones: the name in lower or upper case, with one capital, and short, and
// the whole path in lower or upper case.
export function likelyNames(path: string, root: string): string[] {
  if (!onWindowsDrive(root)) return [];
  const ids = fileId(path, true);
  if (!ids) return [];
  const key = `likely\0${path}`;
  const known = knownNames.get(key);
  if (known?.ids === ids) return known.names;
  const id = fileId(path);
  const [folder, name] = [dirname(path), basename(path)];
  const short = shortNames(name).find((one) => fileId(join(folder, one)) === id);
  const forms = [name.toLowerCase(), name.toUpperCase(), name.toLowerCase().replace(/\p{L}/u, (first) => first.toUpperCase())];
  const files = [...forms, ...(short ? [short.toUpperCase(), short.toLowerCase()] : [])].map((one) => join(folder, one));
  const place = relative(root, path);
  const all = [...files, join(root, place.toLowerCase()), join(root, place.toUpperCase())];
  const names = [...new Set(all)].filter((one) => one !== path && fileId(one) === id);
  knownNames.set(key, { ids, names });
  return names;
}

// Hidden files with so many names on a Windows drive that covering them makes each command slow.
export function slowToHide(limits: Limits): string[] {
  const { cwd, ...rest } = withRealFolders(limits);
  const count = (path: string) => relative(cwd, path).split("/").reduce((all, name) => all * 2 ** letters(name), 1);
  if (!onWindowsDrive(cwd)) return [];
  return hiddenBelow(cwd, { cwd, ...rest }).filter((path) => count(path) >= 64 && exists(path));
}

// Pi's own environment, with its keys, is in /proc. Commands get a /proc of their own.
const inProc = (places: string[]) => places.some((place) => inside("/proc", place));

export function isProtected(place: string, { cwd, workspace }: Pick<Limits, "cwd" | "workspace">): boolean {
  if (inside(place, cwd)) return false; // on the way to the project
  const names = (inside(cwd, place) ? place.slice(cwd.length) : place).toLowerCase().split("/");
  if (names.includes(".pi") || names.includes(".git")) return true;
  // With a HEAD file, Git can take a folder for a repository and obey a config file next to it.
  if (/^((mcp-)?auth\.json|head)$|\.(pem|key)$/.test(names.at(-1)!)) return true;
  if (!insideAnyCase(workspace, place)) return false;
  if (!inside(workspace, cwd)) return true;
  const [name] = place.slice(workspace.length + 1).toLowerCase().split("/");
  return [...workspaceFolders, ...workspaceFiles].some((item) => item.toLowerCase() === name);
}

// Programs there run by name, outside the sandbox.
function onPath(path: string, cwd: string): boolean {
  if (inside(cwd, path)) return false;
  const folders = [process.env.PATH, process.env.PI_WORKSPACE_PATH].flatMap((list) => list?.split(delimiter) ?? []);
  return folders.some((folder) => insideAnyCase(realPath(resolve(cwd, folder)), path));
}

// What Pi starts by name, outside the sandbox, and what these start.
const programs = ["bwrap", "socat", "which", "node", "bash", "git"];

// Whether writing in `root` could replace a program that this Pi starts. bin/pi-next takes such folders off the PATH,
// but only when Pi starts.
export function holdsPrograms(root: string, workspace: string): boolean {
  const folders = [join(workspace, "bin"), ...(process.env.PATH ?? "").split(delimiter).filter((folder) => folder.startsWith("/"))];
  if (folders.slice(1).some((folder) => insideAnyCase(root, folder) || insideAnyCase(folder, root))) return true;
  return programs.some((name) => {
    const path = folders.map((folder) => join(folder, name)).find(exists);
    return path !== undefined && follow(path).some((place) => insideAnyCase(root, place) && place !== "/");
  });
}

function problem(action: "read" | "write", path: string, limits: Limits): string | undefined {
  const { cwd, allowWrite } = limits;
  for (const spelling of spellings(path, cwd)) {
    const places = follow(spelling);
    const real = places.at(-1)!;
    if (inProc(places)) return "it is hidden from commands and file tools";
    // Also a link with a secret name.
    const hidden = [real, ...places.filter((place) => isSecretFile(place, limits))].find((place) => isHidden(place, limits));
    if (hidden) {
      const way = inside(cwd, real) && real !== cwd ? `. The owner can open it with /sandbox-allow read ${relative(cwd, real)}` : "";
      return `it is hidden from commands and file tools${way}`;
    }
    if (action === "read") continue;
    if (places.some((place) => isProtected(place, limits))) {
      return "it can hold keys, or change what runs outside the sandbox. Ask the owner to change it";
    }
    if (closeness(allowWrite, real, limits) < 0) {
      return "it is outside the project. The owner can allow its folder with /sandbox-allow write <folder>, for this project";
    }
    if (onPath(real, cwd)) return "its folder is on the PATH, so programs there run outside the sandbox";
  }
}

const withRealFolders = (limits: Limits): Limits => ({
  ...limits,
  cwd: realPath(limits.cwd),
  workspace: realPath(limits.workspace),
  parsed: new Map(),
});

function verdict(action: string, path: string, find: () => string | undefined): Verdict {
  let reason: string | undefined;
  try {
    reason = find();
  } catch {
    reason = "where it leads cannot be checked";
  }
  return reason ? { allowed: false, reason: `${action} access denied: ${path}: ${reason}.` } : { allowed: true };
}

// The real folders that tools can write to.
export const writableFolders = (limits: Limits): string[] =>
  [...new Set([realPath(limits.cwd), ...limits.allowWrite.map((rule) => parseRule(rule, limits).base)])].filter(
    (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory(),
  );

export function checkFile(action: "read" | "write", path: string, context: Limits): Verdict {
  return verdict(action, path, () => problem(action, path, withRealFolders(context)));
}

// For grep, find and ls. Hidden files in the folder come back in `hidden`, to be left out of the result.
// A hidden folder in it means refusal: not every line can be traced to it. `ls` looks one level down.
export function checkFolder(path: string, context: Limits, oneLevel: boolean): Verdict {
  const hidden: string[] = [];
  const result = verdict("read", path, () => {
    const limits = withRealFolders(context);
    const found = problem("read", path, limits);
    if (found) return found;
    const folders = [...new Set(spellings(path, limits.cwd).map(realPath))];
    const reached = (folder: string, place: string) => !oneLevel || dirname(place) === folder;
    // What a pattern matches is not known without looking, so its whole folder counts.
    const pattern = limits.denyRead.some((rule) => {
      const { base, pattern } = parseRule(rule, limits);
      return pattern !== undefined && folders.some((folder) => inside(folder, base) || inside(base, folder));
    });
    for (const folder of folders) hidden.push(...[...hiddenBelow(folder, limits), ...secretsBelow(folder, limits)].filter((place) => reached(folder, place)));
    const holdsFolder = [...hidden, ...folders.filter((folder) => folder === "/").map(() => "/proc")].some(
      (place) => lstatSync(place, { throwIfNoEntry: false })?.isDirectory(),
    );
    if (pattern || holdsFolder) {
      return "it holds a hidden folder. Use a subfolder, or grep, find or ls in the shell, which leave hidden files out";
    }
  });
  return result.allowed ? { ...result, hidden } : result;
}

const nothing: Record<string, string> = { grep: "No matches found", find: "No files found matching pattern", ls: "(empty directory)" };

// The text that Pi's grep, find or ls returned for `folder`, without the lines about hidden files.
export function withoutHidden(tool: string, text: string, folder: string, hidden: string[]): string {
  const names = hidden.map((place) => relative(folder, place).toLowerCase());
  const about = (line: string) =>
    names.some((name) => {
      const rest = line.toLowerCase().startsWith(name) ? line.slice(name.length) : undefined;
      return rest !== undefined && (tool === "grep" ? /^(:\d+:|-\d+-) /.test(rest) : /^\/?$/.test(rest));
    });
  const lines = text.split("\n");
  const kept = lines.filter((line) => !about(line));
  return kept.length === lines.length ? text : kept.join("\n").trim() || nothing[tool];
}
