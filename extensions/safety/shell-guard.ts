// Keeps shell commands from changing what later runs outside the sandbox: Git's hooks and settings, .pi
// folders and this workspace. The patched pi-sandbox calls this around every command.
// What exists is made read-only. What can only be seen afterwards is reported, and index.ts then refuses
// further commands. Of repositories inside the project, only those in Git's index count. Nothing in a project
// is ever changed, except for empty .pi folders made here.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hiddenBelow, holdsPrograms, inside, isHidden, isProtected, likelyNames, otherNames, realPath, secretsBelow, workspaceFiles, workspaceFolders, type Secrets } from "./file-policy.ts";
import { samePlaces } from "./places.ts";
import { commandEnded, lookSeconds, secretsIn } from "./secrets.ts";
import { planning } from "../plan-mode/state.ts";
import { inspectGit, look, show, type Finding } from "./git-risks.ts";
import { quote } from "./shell-check.ts";

type Rules = { allowRead?: string[]; allowWrite: string[]; denyRead: string[]; denyWrite: string[] };
type Output = { onData: (data: Buffer) => void; command?: string };

// The .pi folder of a root. If there was none, an empty one was `made` in its place, so that a mount can cover it.
type PiFolder = { path: string; id: string; made: boolean };
// Kept in the workspace while a command runs, and after it if something is wrong. So a finding outlives a
// full disk or a Pi that was stopped, and other sessions see it.
type CommandRecord = {
  pid: number;
  started: string; // tells this process from a later one with the same number
  roots: string[];
  before: string[]; // the risks there were, as hashes
  tips?: Record<string, string[]>; // the commits that branches, tags and stashes led to
  folders: PiFolder[];
};

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function identity(path: string): string | undefined {
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return found && `${found.ino} ${found.birthtimeNs}`;
}

function startOf(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19];
  } catch {
    return undefined;
  }
}

const recordFolder = (workspace: string) => join(realPath(workspace), "sandbox-projects", "commands");
const ended = ".ended.json";

const isRecord = (value: any): value is CommandRecord =>
  typeof value?.pid === "number" && [value.roots, value.before, value.folders].every(Array.isArray);

// `unreadable` holds a finding if the note cannot be used. Then nobody knows which project it was about.
type Note = CommandRecord & { file: string; running: boolean; unreadable?: Finding };

function records(workspace: string): Note[] {
  const folder = recordFolder(workspace);
  if (!entry(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap((name): Note[] => {
    const file = join(folder, name);
    try {
      const record = JSON.parse(readFileSync(file, "utf8"));
      if (isRecord(record)) return [{ ...record, file, running: !name.endsWith(ended) && startOf(record.pid) === record.started }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // its command just ended
    }
    const text = `${show(file)} is a note about an earlier command that cannot be read, so what that command changed is not known`;
    return [{ pid: 0, started: "", roots: [], before: [], folders: [], file, running: false, unreadable: { text, detail: look(file).detail } }];
  });
}

// One at a time, over all Pi sessions of this workspace. The lock is the name of a socket, which only one process
// can hold, and which the kernel frees when that process ends. Commands cannot reach it from their own network.
async function locked<T>(workspace: string, use: () => T): Promise<T> {
  const name = `\0pi-safety-${hash(realPath(workspace))}`;
  for (const end = Date.now() + 10_000; ; await sleep(5)) {
    const server = createServer();
    const error = await new Promise<Error | undefined>((done) => server.once("error", done).listen(name, () => done(undefined)));
    if (!error) {
      try {
        return use();
      } finally {
        server.close();
      }
    }
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    if (Date.now() > end) throw new Error("another Pi session has kept the safety checks waiting for 10 s");
  }
}

// Make missing .pi folders. One that another command made is also this one's: the last to end removes it.
function piFolders(roots: string[], workspace: string): PiFolder[] {
  const others = records(workspace).flatMap(({ folders }) => folders);
  return roots.map((root) => {
    const path = join(root, ".pi");
    const isNew = !entry(path);
    if (isNew) mkdirSync(path);
    const id = identity(path)!;
    return { path, id, made: isNew || others.some((other) => other.made && other.path === path && other.id === id) };
  });
}

// Take the folders made here away again, unless another command uses them or somebody filled them. `own` is the file
// of this record.
function removeMade(record: CommandRecord, workspace: string, own: string) {
  const used = records(workspace).filter(({ file, running }) => running && file !== own).flatMap(({ folders }) => folders);
  for (const { path, id, made } of record.folders) {
    if (!made || identity(path) !== id || used.some((other) => other.path === path && other.id === id)) continue;
    try {
      rmdirSync(path);
    } catch {
      // Not empty: the owner's now.
    }
  }
}

// Files and folders that no command may create, and that hold more than Git's settings.
function otherRisks(roots: string[], workspace: string): Map<string, Finding> {
  const risks = new Map<string, Finding>();
  const add = (key: string, path: string, text: string) => risks.set(key, { text: `${show(path)} ${text}`, detail: look(path).detail });
  for (const root of roots) {
    const pi = join(root, ".pi");
    if (entry(pi)) add(`${pi}\0${identity(pi)}`, pi, "was made or replaced, and can hold programs that Pi starts");
    if (root !== workspace) continue;
    for (const path of [...workspaceFolders, ...workspaceFiles].map((name) => join(root, name))) {
      if (entry(path)) add(path, path, "appeared, and can change what Pi starts or allows");
    }
  }
  return risks;
}

// What a finding is about, with all it depends on: two that read the same can differ in `id`.
export type Found = Finding & { id: string };

function newRisks({ roots, before, tips }: CommandRecord, workspace: string): Found[] {
  const wasThere = (key: string) => before.includes(hash(key));
  return [...inspectGit(roots, tips ?? {}).risks, ...otherRisks(roots, realPath(workspace))]
    .filter(([key, { after }]) => !wasThere(key) && (!after || wasThere(after)))
    .map(([key, finding]) => ({ ...finding, id: hash(JSON.stringify([key, finding])) }));
}

const overlap = (a: string, b: string) => inside(a, b) || inside(b, a);

// What earlier commands left behind in this project, by the record that shows it. With `running`, also what those did
// that still run.
async function open(cwd: string, workspace: string, running = false): Promise<Array<{ file: string; found: Found[] }>> {
  const left = [];
  for (const record of records(workspace)) {
    if (record.unreadable) {
      left.push({ file: record.file, found: [{ ...record.unreadable, id: look(record.file).id }] });
      continue;
    }
    if ((record.running && !running) || !record.roots.some((root) => overlap(root, realPath(cwd)))) continue;
    if (!record.running) await locked(workspace, () => removeMade(record, workspace, record.file));
    const found = newRisks(record, workspace);
    if (found.length > 0) left.push({ file: record.file, found });
    else if (!record.running) rmSync(record.file, { force: true });
  }
  return left;
}

export async function suspicious(cwd: string, workspace: string, running = false): Promise<Found[]> {
  const found = (await open(cwd, workspace, running)).flatMap(({ found }) => found);
  return [...new Map(found.map((one) => [one.id, one])).values()];
}

// Only for the owner's command: forget what was shown to the owner, and nothing else.
export async function accept(cwd: string, workspace: string, shown: Found[]) {
  for (const { file, found } of await open(cwd, workspace)) {
    if (found.every(({ id }) => shown.some((one) => one.id === id))) rmSync(file, { force: true });
  }
}

export const report = (found: Finding[]) =>
  [
    "safety: while a command ran, something changed here that can start programs outside the sandbox:",
    ...new Set(found.map(({ text }) => `- ${text}`)),
    "Do not run Git or start Pi here, or open this folder in an editor that runs Git, before you have looked at it.",
    "Shell commands are refused until it is gone. If you, the owner, made this change or find it harmless, type /safety-accept.",
  ].join("\n");

// The same for the owner's decision, with what the files hold.
export const inDetail = (found: Finding[]) =>
  found.map(({ text, detail }) => [`- ${text}`, ...(detail ? detail.split("\n") : [])].join("\n    ")).join("\n");

// The folders a command can write to. Throws if the sandbox cannot protect one.
function writableRoots(cwd: string, rules: Rules, workspace: string): string[] {
  const places = [cwd, ...rules.allowWrite].map(realPath);
  for (const root of places) {
    const example = entry(root)?.isDirectory() ? join(root, "file") : root;
    if ((root !== workspace && inside(root, workspace)) || isProtected(example, { cwd: places[0], workspace })) {
      throw new Error(`Commands are refused: writing in ${root} is allowed, but it is protected or holds this workspace. Remove it from sandbox.json or sandbox-projects/ in ${workspace}, or start in another folder.`);
    }
    if (holdsPrograms(root, workspace)) {
      throw new Error(`Commands are refused: writing in ${root} is allowed, but it is on Pi's PATH or holds a program that Pi starts, so a command could replace what runs outside the sandbox. Restart Pi, which takes it off its PATH.`);
    }
  }
  const roots = [...new Set(places)].filter((path) => entry(path)?.isDirectory());
  for (const root of roots) {
    const names = [".pi", ".git", ...(root === workspace ? [...workspaceFolders, ...workspaceFiles] : [])];
    const link = names.map((name) => join(root, name)).find((path) => entry(path)?.isSymbolicLink());
    if (link) throw new Error(`Commands are refused: ${link} is a link, which the sandbox cannot protect. Replace it with what it points to.`);
  }
  return roots;
}

export async function guardCommand<T extends Output, R extends { exitCode: number | null }>(
  cwd: string,
  rules: Rules,
  workspace: string,
  options: T,
  run: (rules: Rules, options: T, finish: (wrapped: string) => string) => Promise<R>,
): Promise<R | { exitCode: number | null }> {
  workspace = realPath(workspace);
  const still = (paths: string[]) => samePlaces(workspace, paths, cwd).rules;
  rules = { ...rules, allowRead: still(rules.allowRead ?? []), allowWrite: still(rules.allowWrite) };
  const roots = writableRoots(cwd, rules, workspace);
  const secrets = await secretsIn(cwd);
  mkdirSync(recordFolder(workspace), { recursive: true });
  const git = inspectGit(roots);

  const record: CommandRecord = { pid: process.pid, started: startOf(process.pid)!, roots, before: [], tips: git.tips, folders: [] };
  const file = join(recordFolder(workspace), randomUUID());
  const refused = settingsRefused();
  const seen = secretsNamed(realPath(cwd));
  let covered: string[] = [];
  let found: Found[] = [];
  let result: R;
  try {
    await locked(workspace, () => {
      record.folders = piFolders(roots, workspace);
      record.before = [...git.risks.keys(), ...otherRisks(roots, workspace).keys()].map(hash);
      writeFileSync(`${file}.new`, JSON.stringify(record), { mode: 0o600 });
      renameSync(`${file}.new`, `${file}.json`);
    });
    const limited = protect(cwd, roots, rules, workspace, git.keep, secrets);
    covered = limited.covered;
    if (planning()) limited.rules.allowWrite = [];
    const onData = (data: Buffer) => {
      refused.read(data);
      seen.read(data);
      options.onData(data);
    };
    result = await run(limited.rules, { ...options, onData }, (wrapped) => addMounts(wrapped, limited.mounts));
  } finally {
    commandEnded(cwd);
    rmSync(`${file}.new`, { force: true });
    const own = `${file}.json`;
    const keep = () => entry(own) && renameSync(own, `${file}${ended}`);
    let clean = false;
    // First, so that a lock that another session holds cannot delay a finding.
    try {
      if (entry(own)) {
        found = newRisks(record, workspace);
        clean = found.length === 0;
        if (!clean) options.onData(Buffer.from(`\n${report(found)}\n`));
      }
    } finally {
      if (!clean) keep();
      // Together: a command that starts between the two would find the folder, but nothing that says it was made here,
      // and would leave it.
      try {
        await locked(workspace, () => {
          removeMade(record, workspace, own);
          if (clean) rmSync(own, { force: true });
        });
      } finally {
        keep();
      }
    }
  }
  const advice = refused.advice(result.exitCode);
  const about = seen.advice(covered, secrets.complete, options.command, result.exitCode);
  if (about) options.onData(Buffer.from(`\nsafety: ${about}\n`));
  if (advice) options.onData(Buffer.from(`\nsafety: ${advice}\n`));
  return found.length > 0 ? { exitCode: 1 } : result;
}

// Says which hidden files a command may have missed: when it names one, or once in a session when a command fails.
const told = { files: false, stopped: false };
function secretsNamed(cwd: string) {
  let output = "";
  return {
    read: (data: Buffer) => void (output = (output + data.toString()).slice(-20_000)),
    advice(covered: string[], complete: boolean, command = "", exitCode: number | null): string | undefined {
      const lines: string[] = [];
      const failed = exitCode !== 0;
      // In a pipe such as "npm test | tail", only the output shows that a program could not read a file.
      const text = `${command}\n${failed || /EACCES|permission denied/i.test(output) ? output : ""}`;
      const isNamed = (path: string) => {
        const name = basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(^|[^\\w.-])${name}(?![\\w.-])`, "i").test(text);
      };
      const named = covered.filter(isNamed);
      const files = (named.length > 0 ? named : failed && !told.files ? covered : []).map((path) => show(relative(cwd, path)));
      if (files.length > 0) {
        told.files = true;
        const more = files.length > 3 ? ` and ${files.length - 3} more` : "";
        lines.push(`these secret files are hidden, so commands can neither read nor change them: ${files.slice(0, 3).join(", ")}${more}. If one is needed, ask the owner to open it with /sandbox-allow read ${files[0]}`);
      }
      if (!complete && !told.stopped) {
        told.stopped = true;
        lines.push(`the search for secret files in this project was stopped after ${lookSeconds} seconds. Those it did not reach are not hidden. Start Pi in a smaller folder to have all hidden`);
      }
      return lines.join("\nsafety: ") || undefined;
    },
  };
}

// Sees in the output whether Git could not change settings or hooks, and says what that means.
function settingsRefused() {
  let rest = "";
  let [settings, other, tracking, worktrees] = [0, 0, 0, 0];
  const count = (line: string) => {
    if (/could not write config file/i.test(line)) settings++;
    else if (/failed to delete '.*\/worktrees\/[^/]*': (Device or resource busy|Read-only file system)/i.test(line)) worktrees++;
    else if (/could not lock config file|\.git\/.*(Device or resource busy|Read-only file system)/i.test(line)) other++;
    else if (/^branch '.*' set up to track |unable to write upstream branch configuration/i.test(line)) tracking++;
  };
  return {
    read(data: Buffer) {
      const lines = (rest + data.toString()).split(/[\r\n]/);
      rest = lines.pop()!.slice(-2000);
      lines.forEach(count);
    },
    advice(exitCode: number | null): string | undefined {
      count(rest);
      if (settings + other === 0) {
        return worktrees ? "the folder of the worktree is gone. Only Git's record of it is left, which is read-only for commands. Do not repeat the command. The owner can run git worktree prune." : undefined;
      }
      const readOnly = "the settings of a repository are read-only for commands.";
      // Git tries to write two settings for each branch, and goes on without them.
      if (other === 0 && settings <= 2 * tracking) {
        return readOnly + " The Git command worked, but one thing was not saved: a setting, such as which remote branch the new branch tracks. Do not repeat the command. If the setting is needed, the owner can save it, for example with git branch --set-upstream-to.";
      }
      // The exit code can be that of another command on the same line.
      if (other === 0 && exitCode === 0) {
        return readOnly + " A setting was not saved, and the rest of the Git command may not have worked either. Look before you go on, and ask the owner to run the Git command if it is needed.";
      }
      return "the settings and hooks of a repository are read-only for commands. Ask the owner to run this one.";
    },
  };
}

const mostOtherNames = 24; // on a Windows drive, where each one costs about 3 ms
const mountsLength = 80_000; // Linux takes at most 128 KB for the whole command

// The sandbox's rules, and what is mounted on top so that no command can change or read it. The runtime could do
// that too, but looks up each path many times, about 8 ms for each on a Windows drive.
function protect(cwd: string, roots: string[], rules: Rules, workspace: string, keep: string[], secrets: Secrets): { rules: Rules; mounts: string[][]; covered: string[] } {
  const allowWrite = [...rules.allowWrite];
  const denyRead = [...rules.denyRead];
  const denyWrite = [...rules.denyWrite];
  const mounts: string[][] = [];
  const canary = join(workspace, "extensions", "safety", "canary"); // not a secret
  const limits = { cwd: realPath(cwd), workspace, allowRead: rules.allowRead ?? [], allowWrite: rules.allowWrite, denyRead: rules.denyRead, secrets, parsed: new Map() };
  const readOnly = keep.map((path) => [path]); // each with its other names
  for (const root of roots) {
    const git = join(root, ".git");
    const protectedPaths = [join(root, ".pi"), ...(root === workspace ? [...workspaceFolders, ...workspaceFiles].map((name) => join(root, name)) : [])];
    readOnly.push(...protectedPaths.filter(entry).map((path) => [path, ...otherNames(path, root)]));
    if (entry(git)?.isDirectory()) allowWrite.push(git); // a mount of its own, so it cannot be moved away
  }
  for (const names of readOnly) {
    const kind = entry(names[0])!;
    // A mount would show again what is hidden there. The runtime knows how to keep it covered.
    const hidden = rules.denyRead.some((rule) => rule.includes("*")) || isHidden(names[0], limits) || hiddenBelow(names[0], limits).length > 0;
    if (hidden || !(kind.isFile() || kind.isDirectory())) denyWrite.push(...names);
    else mounts.push(...names.map((name) => ["--ro-bind", name, name]));
  }
  // Not the other names of .git: what is written there is found after the command.
  for (const root of roots) {
    for (const path of hiddenBelow(root, limits).filter((path) => path !== canary)) {
      const names = otherNames(path, root);
      if (entry(path)?.isFile()) mounts.push(...names.map((name) => ["--ro-bind", "/dev/null", name]));
      else denyRead.push(...names);
    }
  }
  const project = realPath(cwd);
  const byRule = hiddenBelow(project, limits);
  // Not in a folder that is hidden as a whole: a mount there would show its name again.
  const byName = secretsBelow(project, limits).filter((path) => !isHidden(path, { ...limits, onlyRules: true }));
  const covered = [...byRule, ...byName].filter((path) => entry(path)?.isFile() && path !== canary);
  const found = covered.filter((path) => !byRule.includes(path));
  let length = 0;
  const cover = (name: string) => {
    length += name.length + 30;
    if (length < mountsLength) mounts.push(["--ro-bind", "/dev/null", name]);
    return length < mountsLength;
  };
  if (!found.every(cover)) {
    throw new Error(`Commands are refused: this project holds too many secret files to hide them all (${covered.length}). Start Pi in a smaller folder, or allow a folder of test files with /sandbox-allow read <folder>.`);
  }
  // The files at the top first.
  found.flatMap((path) => likelyNames(path, project)).slice(0, mostOtherNames).every(cover);
  return { rules: { ...rules, allowWrite, denyRead, denyWrite }, mounts, covered };
}

// Put mounts after all others in the runtime's `bwrap` command, which come before `--dev /dev`. Goes from word to
// word, because a path in quotes could hold the same text.
export function addMounts(wrapped: string, mounts: string[][]): string {
  const word = /(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])+\s*/gsy;
  for (let start = 0; ; start = word.lastIndex) {
    const next = word.exec(wrapped)?.[0].trimEnd();
    if (!next || next === "--") throw new Error("the sandbox command has a form that is not known");
    if (next === "--dev") return `${wrapped.slice(0, start)}${mounts.flat().map(quote).join(" ")} ${wrapped.slice(start)}`;
  }
}
