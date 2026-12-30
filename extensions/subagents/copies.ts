// Private project copies for subagents, and the patches that come back.
//
// This runs on the host, outside the sandbox, on files that may be hostile. So:
// - Git never opens the project's own repository, nor the one in the copy. It works from Git folders
//   made here, which subagents cannot write, and never reads the project's settings for programs.
// - Git only lists names. Contents are read here, byte for byte, without following links, and go
//   to `git fast-import`. No filter, line-ending or encoding rule can apply.
// - The copy has a single commit and no history, so it cannot reveal a file that was left out.
//
// Layout of a run folder:
//   changes.patch           what collect() found; remove() keeps it
//   copy/id                 tells this copy from a later one in the same place
//   copy/control            our Git folder: the snapshot, and an index that lists it
//   copy/tree[/sub/folder]  the subagent's copy, the only place it may write
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { constants } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import {
  byPath,
  bytes,
  emptyGitFolder,
  gitSettings,
  isInside,
  isWellFormed,
  leftover,
  pathIn,
  plan,
  protectedFolders,
  shown,
  windowsDrive,
} from "./apply.mjs";
import { isSecret, secretFolder } from "../safety/secret-names.ts";

export type LeftOut = { path: string; reason: string };

export type Copy = {
  path: string;
  base: string;
  leftOut: LeftOut[];
  // Call it once the subagent has ended. `leftOut` lists changes that are not in the patch.
  collect(options?: { signal?: AbortSignal }): Promise<{ patchFile: string; files: string[]; leftOut: LeftOut[] }>;
  remove(): Promise<void>;
};

const megabyte = 1024 * 1024;
const largestFile = 100 * megabyte;
const largestTotal = 2048 * megabyte;
const largestAhead = 64 * megabyte;

// For one Git command. There is no limit on the whole: projects on a Windows drive are slow. An
// object, so that tests can shorten them.
export const limits = {
  silentMs: 60_000, // without a sign of life
  listingMs: 2 * 60_000, // processor time for listing files and reading settings
  writingMs: 30 * 60_000, // processor time for the rest, which handles contents
};

const reasons = {
  secret: "the name of a secret file",
  link: "a link that leads outside the project, or into .git or .pi",
  nested: "a repository of its own",
  submodule: "a submodule",
  protected: "inside .git or .pi",
  ignored: "ignored by the project",
  special: "not a regular file",
  odd: "a pipe, a socket or an empty folder",
  toLeftOut: "a link to something that was left out",
};

// --- Which paths are allowed ---

// True if following the link cannot leave the project. ".." is only accepted at the start: after a
// name it could climb out of wherever that name leads, if that is a link itself.
function staysInside(path: string, target: string, forbidden: string[]): boolean {
  const at = path.split("/").slice(0, -1);
  let down = false;
  if (target.startsWith("/")) return false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") {
      down = true;
      at.push(part);
    } else if (down || at.pop() === undefined) return false;
  }
  return !isInside(at.join("/"), forbidden);
}

// --- Reading files ---

type Found =
  | { kind: "file"; mode: "100644" | "100755" | "120000"; data: Buffer }
  | { kind: "gone" } // or a folder now
  | { kind: "unusable"; reason: string };

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = constants;
const O_PATH = 0o10000000; // Linux; Node does not name it
const gone = ["ENOENT", "ENOTDIR", "ELOOP"];

// The same calls in two forms, both used with `await`. On a Linux disk, waiting for a thread costs
// ten times more than the call itself. On a Windows drive each call is slow, and several at once help.
type Calls = {
  open(path: fs.PathLike, flags: number): number | Promise<number>;
  fstat(fd: number): fs.Stats | Promise<fs.Stats>;
  read(fd: number, data: Buffer, at: number, length: number, position: null): number | Promise<number>;
  readlink(path: fs.PathLike, options: { encoding: "buffer" }): Buffer | Promise<Buffer>;
  close(fd: number): void | Promise<void>;
};
const direct: Calls = {
  open: fs.openSync,
  fstat: fs.fstatSync,
  read: fs.readSync,
  readlink: fs.readlinkSync,
  close: fs.closeSync,
};
const threaded: Calls = {
  open: promisify(fs.open) as Calls["open"],
  fstat: promisify(fs.fstat),
  read: async (...args) => (await promisify(fs.read)(...args)).bytesRead,
  readlink: promisify(fs.readlink) as Calls["readlink"],
  close: promisify(fs.close),
};

// Waits until there is memory for this many bytes.
type Room = (size: number) => Promise<void>;

type Folder = { fd: Promise<number>; users: number };

// Opens each folder on the way from its parent's handle, so that no part of a path can be a link,
// not even one swapped in while we read.
export class Reader {
  #folders = new Map<string, Folder>(); // open ones, by path; "" is the top
  #calls: Calls;

  constructor(top: string) {
    this.#calls = fs.statfsSync(top).type === windowsDrive ? threaded : direct;
    this.#folders.set("", { fd: this.#open(Buffer.from(top), O_PATH | O_DIRECTORY), users: 1 });
  }

  async close() {
    const folders = [...this.#folders.values()];
    this.#folders.clear();
    await Promise.allSettled(folders.map(async ({ fd }) => this.#calls.close(await fd)));
  }

  async #open(path: Buffer, flags: number) {
    return this.#calls.open(path, flags);
  }

  // Calls `use` with a path for `name` that starts at its parent's handle.
  async #from<T>(path: string, use: (at: Buffer) => Promise<T>): Promise<T> {
    const slash = path.lastIndexOf("/");
    const parent = path.slice(0, Math.max(slash, 0));
    let folder = this.#folders.get(parent);
    if (!folder) {
      const fd = this.#from(parent, (at) => this.#open(at, O_PATH | O_DIRECTORY | O_NOFOLLOW));
      folder = { fd, users: 0 };
      this.#folders.set(parent, folder);
    }
    folder.users++;
    try {
      return await use(pathIn(`/proc/self/fd/${await folder.fd}`, path.slice(slash + 1)));
    } finally {
      folder.users--;
      if (this.#folders.size > 64) await this.#closeSome();
    }
  }

  async #closeSome() {
    for (const [path, { fd, users }] of this.#folders) {
      if (this.#folders.size <= 64) return;
      if (users > 0) continue;
      this.#folders.delete(path);
      await fd.then((opened) => this.#calls.close(opened), () => {});
    }
  }

  async read(path: string, room?: Room): Promise<Found> {
    try {
      return await this.#from(path, async (at) => {
        let fd: number;
        try {
          fd = await this.#open(at, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        } catch (error) {
          if (codeOf(error) !== "ELOOP") throw error;
          return { kind: "file", mode: "120000", data: await this.#calls.readlink(at, { encoding: "buffer" }) };
        }
        return readOpened(fd, this.#calls, room);
      });
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENXIO") return { kind: "unusable", reason: reasons.special }; // a socket
      return gone.includes(code) ? { kind: "gone" } : { kind: "unusable", reason: `cannot be read (${code})` };
    }
  }

  // In the given order, but reading some ahead: at most 64 MB, plus the file whose turn it is.
  // Lets Pi's screen and other work have a turn.
  async *readAll(paths: string[]): AsyncGenerator<[string, Found]> {
    const ahead: Promise<Found>[] = [];
    const sizes = new Map<number, number>();
    let held = 0;
    let current = 0;
    let next = 0;
    let ended = false;
    let wake = Promise.withResolvers<void>();
    const roomFor = (index: number) => async (size: number) => {
      while (!ended && index !== current && held + size > largestAhead) await wake.promise;
      if (ended) throw new Error("no longer needed");
      sizes.set(index, size);
      held += size;
    };
    const wakeAll = () => {
      wake.resolve();
      wake = Promise.withResolvers();
    };
    let turn = performance.now();
    try {
      for (; current < paths.length; wakeAll()) {
        if (performance.now() - turn > 15) {
          await nextTurn();
          turn = performance.now();
        }
        for (; next < paths.length && ahead.length < 8; next++) ahead.push(this.read(paths[next], roomFor(next)));
        yield [paths[current], await ahead.shift()!];
        held -= sizes.get(current) ?? 0;
        sizes.delete(current++);
      }
    } finally {
      ended = true;
      wakeAll();
      await Promise.all(ahead); // so that close() does not pull a folder from under them
    }
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

async function readOpened(fd: number, calls: Calls = direct, room?: Room): Promise<Found> {
  try {
    const stat = await calls.fstat(fd);
    if (stat.isDirectory()) return { kind: "gone" };
    if (!stat.isFile()) return { kind: "unusable", reason: reasons.special };
    if (stat.size > largestFile) return { kind: "unusable", reason: `larger than ${largestFile / megabyte} MB` };
    await room?.(stat.size);
    const data = Buffer.allocUnsafe(stat.size);
    let length = 0;
    while (length < data.length) {
      const bytesRead = await calls.read(fd, data, length, data.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { kind: "file", mode: stat.mode & 0o100 ? "100755" : "100644", data: data.subarray(0, length) };
  } finally {
    await calls.close(fd);
  }
}

// One of Git's own small files, or undefined if there is none.
async function readSmall(path: string): Promise<Buffer | undefined> {
  let fd: number;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (gone.includes(codeOf(error))) return;
    throw error;
  }
  const found = await readOpened(fd);
  if (found.kind === "file") return found.data;
  throw new Error(`Cannot copy this project: ${path} is ${found.kind === "unusable" ? found.reason : "missing"}.`);
}

// --- Running Git ---

type Git = ReturnType<typeof gitFor>;

// `project` is only used to keep programs in it from being taken for Git.
// The signal ends whatever Git is doing at that moment.
function gitFor(project: string, signal?: AbortSignal) {
  const env = {
    PATH: (process.env.PATH ?? "")
      .split(delimiter)
      .filter((dir) => isAbsolute(dir) && !isWithin(project, resolve(dir)))
      .join(delimiter),
    HOME: "/nonexistent",
    ...gitSettings,
  };
  const settings = [
    ...["core.hooksPath=/dev/null", "core.attributesFile=/dev/null", "core.excludesFile=/dev/null"],
    ...["core.fsmonitor=false", "core.untrackedCache=false", "core.bare=false", "core.compression=1"],
  ].flatMap((setting) => ["-c", setting]);

  function start(cwd: string, args: string[], stdio: StdioOptions, extra: NodeJS.ProcessEnv = {}) {
    signal?.throwIfAborted();
    const child = spawn("git", [...settings, ...args], { cwd, stdio, env: { ...env, ...extra } });
    const watch = watchOver(child, args, signal);
    return { child, watch, ended: ending(child, args, watch) };
  }

  // For the functions shared with apply.mjs.
  const plain = (args: string[], cwd: string) => start(cwd, args, ["ignore", "pipe", "pipe"]).ended;

  async function run(cwd: string, args: string[], extra?: NodeJS.ProcessEnv) {
    const { code, output, errors } = await start(cwd, args, ["ignore", "pipe", "pipe"], extra).ended;
    if (code !== 0) throw gitError(args, errors);
    return { output, errors };
  }
  return { start, run, plain, signal };
}

const gitError = (args: string[], errors: string) =>
  new Error(`Git failed (${args.find((arg) => !/^-|=/.test(arg))}): ${errors.trim().slice(0, 2000) || "no message"}`);

type Watch = {
  paused: boolean; // while Git waits for us
  stopped?: unknown; // why Git was stopped
};

// Stops Git when it hangs, such as on a pipe in place of .gitignore, or computes without end.
// A process that is only slow either computes, or waits for a disk: Linux counts a voluntary switch
// for each wait that ends.
function watchOver(child: ChildProcess, args: string[], signal?: AbortSignal): Watch {
  const watch: Watch = { paused: false };
  const stop = (reason: unknown) => {
    watch.stopped ??= reason;
    child.kill("SIGKILL");
  };
  const isListing = args.some((arg) => ["ls-files", "check-ignore", "config"].includes(arg));
  const mostMs = isListing ? limits.listingMs : limits.writingMs;
  const tick = Math.min(limits.silentMs, limits.listingMs) / 10;
  let silent = 0;
  let last = "";
  const timer = setInterval(() => {
    const { switches, processorMs } = signsOfLife(child.pid);
    const now = `${switches} ${processorMs}`;
    silent = watch.paused || now !== last ? 0 : silent + 1;
    last = now;
    if (processorMs > mostMs) {
      const cause = isListing ? ". An ignore rule in the project may be the cause, such as one with many **" : "";
      stop(gitError(args, `stopped after ${mostMs / 1000} seconds of computing${cause}`));
    }
    // Counted in checks, not by the clock, which runs on while the computer sleeps.
    if (silent * tick >= limits.silentMs) stop(gitError(args, `stopped, because it did nothing for ${limits.silentMs / 1000} seconds`));
  }, tick);
  const onAbort = () => stop(signal!.reason);
  signal?.addEventListener("abort", onAbort);
  const done = () => {
    clearInterval(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  child.on("close", done);
  child.on("error", done);
  return watch;
}

function signsOfLife(pid: number | undefined) {
  try {
    const switches = /^voluntary_ctxt_switches:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
    // After the name in brackets: the 12th to 15th field are processor time, its own and its
    // children's, in hundredths of a second.
    const fields = fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
    return { switches, processorMs: 10 * fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0) };
  } catch {
    return { switches: undefined, processorMs: 0 }; // it has just ended
  }
}

function ending(child: ChildProcess, args: string[], watch?: Watch) {
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout?.on("data", (chunk) => output.push(chunk));
  child.stderr?.on("data", (chunk) => errors.push(chunk));
  const ended = new Promise<{ code: number; output: string; errors: string }>((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => {
      if (code === null) return fail(watch?.stopped ?? gitError(args, "stopped"));
      done({ code, output: Buffer.concat(output).toString("latin1"), errors: Buffer.concat(errors).toString("utf8") });
    });
  });
  ended.catch(() => {}); // Reported to whoever waits for it.
  return ended;
}

const zeroSeparated = (output: string) => output.split("\0").slice(0, -1);

// --- Listing a project's files ---

type Listing = {
  tracked: { mode: string; hash: string; path: string }[];
  others: string[]; // new and not ignored; a repository of its own ends in "/"
  unreadable: LeftOut[];
};

type Place = { gitDir: string; top: string; folder: string; excludesFile: string };

const listCommand = ({ gitDir, top, excludesFile }: Place) => [
  ...[`--git-dir=${gitDir}`, `--work-tree=${top}`, "-c", `core.excludesFile=${excludesFile}`, "ls-files", "-z"],
];

async function list(git: Git, place: Place, extra?: NodeJS.ProcessEnv): Promise<Listing> {
  const { top, folder } = place;
  const command = listCommand(place);
  const staged = await git.run(folder, [...command, "--stage"], extra);
  const others = await git.run(folder, [...command, "--others", "--exclude-standard"], extra);
  const tracked = zeroSeparated(staged.output).map((line) => {
    const [, mode, hash, path] = /^(\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line)!;
    return { mode, hash, path };
  });
  const unreadable = [...others.errors.matchAll(/^warning: could not open directory '(.*)': /gm)];
  return {
    tracked,
    others: zeroSeparated(others.output),
    unreadable: unreadable.map(([, path]) => ({
      path: relative(folder, join(top, path)) + sep,
      reason: "cannot be read",
    })),
  };
}

// New files that an ignore rule hides, with a folder that is ignored as a whole as one line.
async function listIgnored(git: Git, place: Place): Promise<string[]> {
  const args = ["--others", "--ignored", "--exclude-standard", "--directory"];
  const found = zeroSeparated((await git.run(place.folder, [...listCommand(place), ...args])).output);
  const folders = new Set(found.filter((path) => path.endsWith("/")));
  return found.filter((path) => !foldersAbove(path).some((folder) => folders.has(folder)));
}

// "a/b/c" and "a/b/" both give "a/", and the first "a/b/" too.
const foldersAbove = (path: string) =>
  [...path.matchAll(/\/(?!$)/g)].map(({ index }) => path.slice(0, index + 1));

// Pipes, sockets and empty folders, which Git does not mention. `find` follows no links.
async function listOdd(folder: string, signal?: AbortSignal): Promise<string[]> {
  const test = ["(", "-type", "p", "-o", "-type", "s", "-o", "-type", "d", "-empty", ")"];
  signal?.throwIfAborted();
  const child = spawn("/usr/bin/find", [folder, "-mindepth", "1", "-name", ".git", "-prune", "-o", ...test, "-printf", "%P\\0"], {
    stdio: ["ignore", "pipe", "ignore"],
    signal,
    killSignal: "SIGKILL",
  });
  return zeroSeparated((await ending(child, ["find"])).output);
}

type Repository = { top: string; gitDir: string; commonDir: string };

// The repository a folder belongs to, found the way Git does.
async function findRepository(folder: string): Promise<Repository | undefined> {
  for (let top = folder; ; top = dirname(top)) {
    const dotGit = join(top, ".git");
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory() && fs.existsSync(join(dotGit, "HEAD"))) return { top, gitDir: dotGit, commonDir: dotGit };
    if (stat?.isFile()) {
      const target = /^gitdir: (.+?)\s*$/.exec((await readSmall(dotGit))?.toString("utf8") ?? "")?.[1];
      const gitDir = target && resolve(top, target);
      if (!gitDir || !fs.existsSync(join(gitDir, "HEAD"))) {
        throw new Error(`Cannot copy this project: ${dotGit} points to a missing Git folder.`);
      }
      const common = (await readSmall(join(gitDir, "commondir")))?.toString("utf8").trim();
      return { top, gitDir, commonDir: common ? resolve(gitDir, common) : gitDir };
    }
    if (top === dirname(top)) return;
  }
}

// The ignore file named in the project's or the owner's Git settings. Reading them runs nothing.
async function findExcludesFile(git: Git, repository: Repository | undefined): Promise<string> {
  const home = homedir();
  const configHome = process.env.XDG_CONFIG_HOME || join(home, ".config");
  const setting = async (from: string[]) => {
    const { ended } = git.start("/", ["config", ...from, "--path", "--get", "core.excludesFile"], ["ignore", "pipe", "pipe"], {
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      GIT_CONFIG_GLOBAL: undefined,
      GIT_DIR: "/nonexistent",
    });
    const { code, output } = await ended;
    return code === 0 ? Buffer.from(output, "latin1").toString("utf8").replace(/\n$/, "") : undefined;
  };
  const path =
    (repository && (await setting(["--file", join(repository.commonDir, "config")]))) ??
    (await setting(["--global", "--includes"])) ??
    join(configHome, "git/ignore");
  const full = resolve(repository?.top ?? "/", path || "/dev/null");
  return fs.statSync(full, { throwIfNoEntry: false })?.isFile() ? full : "/dev/null";
}

// The rules in info/exclude end up in the copy, where the subagent can read them. So a link or a
// .git file must not make us take another file for them. A worktree or submodule is fine if its
// Git folder names this project in turn.
async function ownsExclude(git: Git, { top, gitDir, commonDir }: Repository): Promise<boolean> {
  const real = fs.realpathSync(commonDir);
  if (!isWithin(real, fs.realpathSync(join(commonDir, "info/exclude")))) return false;
  if (isWithin(top, real)) return true;
  const back = (await readSmall(join(gitDir, "gitdir")))?.toString("utf8").trim();
  if (back) return realPathOf(resolve(gitDir, back)) === join(top, ".git");
  const args = ["config", "--file", join(gitDir, "config"), "--get", "core.worktree"];
  const { code, output } = await git.plain(args, "/");
  const worktree = Buffer.from(output, "latin1").toString("utf8").replace(/\n$/, "");
  return code === 0 && realPathOf(resolve(gitDir, worktree)) === top;
}

// Lists a project through a throwaway Git folder that holds only a copy of the project's index.
async function listProject(git: Git, project: string, scratch: string) {
  let repository = await findRepository(project);
  let warning: LeftOut | undefined;
  const excludesFile = await findExcludesFile(git, repository);
  const listFrom = async (source: Repository | undefined) => {
    const top = source?.top ?? project;
    const place = { gitDir: scratch, top, folder: project, excludesFile };
    fs.rmSync(scratch, { recursive: true, force: true });
    if (!source) {
      await emptyGitFolder(git.plain, scratch);
      return { place, listing: await list(git, place) };
    }
    const { gitDir, commonDir } = source;
    const format = await git
      .run("/", ["config", "--file", join(commonDir, "config"), "--get", "extensions.objectFormat"])
      .catch(() => undefined);
    await emptyGitFolder(git.plain, scratch, `--object-format=${format?.output.trim() === "sha256" ? "sha256" : "sha1"}`);
    const shared = fs.readdirSync(gitDir).filter((name) => /^sharedindex\.[0-9a-f]+$/.test(name));
    for (const name of ["index", ...shared]) {
      const data = await readSmall(join(gitDir, name));
      if (data) fs.writeFileSync(join(scratch, name), data);
    }
    const exclude = await readSmall(join(commonDir, "info/exclude"));
    if (exclude && (await ownsExclude(git, source))) fs.writeFileSync(join(scratch, "info/exclude"), exclude);
    else if (exclude) warning = { path: ".git/info/exclude", reason: "rules not used: outside the project's own Git folder" };
    // Only a sparse index needs the project's objects, to name the files in folders it left out.
    const objects = JSON.stringify(join(commonDir, "objects"));
    const listing = await list(git, place, { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects });
    return { place, listing };
  };

  let result = await listFrom(repository);
  if (repository && repository.top !== project && result.listing.tracked.length === 0) {
    // The repository around it, such as one for the home folder, may ignore this whole folder.
    const { place } = result;
    const args = [`--git-dir=${scratch}`, `--work-tree=${place.top}`, "-c", `core.excludesFile=${excludesFile}`];
    const path = relative(place.top, project) + sep;
    const { code } = await git.start(place.top, [...args, "check-ignore", "-q", "--", path], ["ignore", "ignore", "pipe"]).ended;
    if (code === 0) {
      repository = undefined;
      result = await listFrom(undefined);
    }
  }
  if (warning) result.listing.unreadable.push(warning);
  return { listing: result.listing, excludesFile, top: repository?.top ?? project };
}

// --- Writing commits ---

const quoted = (path: string) =>
  `"${path.replace(/[^ !#-[\]-~]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;

// Commits exactly the given files, on top of `parent` if there is one.
async function startCommit(git: Git, gitDir: string, branch: string, parent?: string) {
  // Left behind if an earlier one was stopped at the wrong moment.
  fs.rmSync(join(gitDir, `refs/heads/${branch}.lock`), { force: true });
  const { child, watch, ended } = git.start("/", [`--git-dir=${gitDir}`, "fast-import", "--quiet", "--force", "--done"], ["pipe", "ignore", "pipe"]);
  const input = child.stdin!;
  input.on("error", () => {}); // `ended` says why.
  watch.paused = true; // except while we wait for it
  let total = 0;
  const send = async (data: string | Buffer) => {
    if (input.write(data as string, "latin1")) return;
    watch.paused = false;
    await Promise.race([new Promise((ready) => input.once("drain", ready)), ended]);
    watch.paused = true;
  };
  const message = "Snapshot";
  await send(`commit refs/heads/${branch}\ncommitter Pi <> ${Math.floor(Date.now() / 1000)} +0000\n`);
  await send(`data ${message.length}\n${message}\n${parent ? `from ${parent}\n` : ""}`);
  return {
    remove: (path: string) => send(`D ${quoted(path)}\n`),
    async add(path: string, mode: string, data: Buffer) {
      total += data.length;
      if (total > largestTotal) {
        throw new Error(`More than ${largestTotal / megabyte} MB of files. Ignore what is not needed, such as build output, in .gitignore.`);
      }
      await send(`M ${mode} inline ${quoted(path)}\ndata ${data.length}\n`);
      await send(data);
      await send("\n");
    },
    async finish(): Promise<string> {
      input.end("done\n");
      watch.paused = false;
      const { code, errors } = await ended;
      if (code !== 0) throw gitError(["fast-import"], errors);
      return (await git.run("/", [`--git-dir=${gitDir}`, "rev-parse", "--verify", `refs/heads/${branch}`])).output.trim();
    },
    cancel: () => child.kill("SIGKILL"),
  };
}

// --- The copy ---

export async function createCopy(options: { project: string; runFolder: string; signal?: AbortSignal }): Promise<Copy> {
  options.signal?.throwIfAborted();
  if (!fs.statSync(options.project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Cannot copy ${options.project}: it is not a folder.`);
  }
  const project = fs.realpathSync(options.project);
  if (isInside(project, [".git"])) throw new Error(`Cannot copy ${project}: it is inside a Git folder.`);
  if (isWithin(project, realPathOf(resolve(options.runFolder)))) {
    throw new Error(`The run folder ${options.runFolder} is inside the project. Choose one outside it.`);
  }
  fs.mkdirSync(options.runFolder, { recursive: true, mode: 0o700 });
  const runFolder = fs.realpathSync(options.runFolder);
  const own = join(runFolder, "copy");
  try {
    fs.mkdirSync(own, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`${runFolder} already holds a copy.`);
  }
  // Linux gives the number of a deleted folder to the next one, so that alone is no proof.
  const id = randomUUID();
  fs.writeFileSync(join(own, "id"), id);
  const { dev, ino } = fs.lstatSync(own);
  const remove = () => removeFolder(own, { dev, ino, id });
  let filled: Awaited<ReturnType<typeof fill>>;
  try {
    filled = await fill(gitFor(project, options.signal), project, own, join(runFolder, "changes.patch"));
  } catch (error) {
    await remove();
    options.signal?.throwIfAborted(); // the signal's own reason, whatever it interrupted
    throw error;
  }

  // One at a time: they work on the same files.
  let last: Promise<unknown> = Promise.resolve();
  let removed = false;
  const inTurn = <T>(action: () => Promise<T>): Promise<T> => {
    const next = last.then(action);
    last = next.catch(() => {});
    return next;
  };
  return {
    ...filled,
    collect: ({ signal } = {}) =>
      inTurn(async () => {
        if (removed) throw new Error("This copy has been removed.");
        try {
          return await filled.collect({ signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
      }),
    remove: () =>
      inTurn(async () => {
        if (removed) return;
        await remove();
        removed = true;
      }),
  };
}

async function fill(git: Git, project: string, own: string, patchFile: string): Promise<Omit<Copy, "remove">> {
  const control = join(own, "control");
  const tree = join(own, "tree");
  const { listing, top, excludesFile } = await listProject(git, project, join(own, "listing"));
  const below = relative(top, project);
  const path = join(tree, below);
  fs.mkdirSync(path, { recursive: true });
  await emptyGitFolder(git.plain, control);
  const exclude = await readSmall(join(own, "listing/info/exclude"));
  if (exclude) fs.writeFileSync(join(control, "info/exclude"), exclude);

  // The subagent works in a subfolder too, below the ignore rules of the folders above it.
  for (let folder = below; folder !== ""; ) {
    folder = dirname(folder) === "." ? "" : dirname(folder);
    const rules = await readSmall(join(top, folder, ".gitignore"));
    if (rules) fs.writeFileSync(join(tree, folder, ".gitignore"), rules);
  }

  const leftOut = [...listing.unreadable];
  const absent = new Set<string>(); // the paths in leftOut
  const links: Links = new Map();
  const candidates = new Map(listing.others.map((name) => [name, ""]));
  for (const { path: name, mode } of listing.tracked) candidates.set(name, mode);
  const commit = await startCommit(git, control, "main");
  const reader = new Reader(project);
  const leave = (name: string, reason: string) => {
    const { path, reason: why } = asLeftOut(name, reason);
    if (!absent.has(path)) leftOut.push({ path: shown(path), reason: why });
    absent.add(path);
  };
  try {
    const readable: string[] = [];
    for (const name of [...candidates.keys()].sort(byPath)) {
      if (name.endsWith("/")) leave(name, reasons.nested);
      else if (candidates.get(name) === "160000") leave(name, reasons.submodule);
      else if (whyNever(name) === reasons.protected) leave(name, reasons.protected);
      else readable.push(name);
    }
    for await (const [name, found] of reader.readAll(readable)) {
      git.signal?.throwIfAborted();
      if (found.kind === "gone") continue;
      const why = whyNever(name);
      if (why) leave(name, why);
      else if (found.kind === "unusable") leave(name, found.reason);
      else if (found.mode === "120000" && !staysInside(name, found.data.toString("latin1"), [".git"])) leave(name, reasons.link);
      else {
        if (found.mode === "120000") links.set(name, found.data.toString("latin1"));
        writeNew(path, name, found.mode, found.data);
        await commit.add(name, found.mode, found.data);
      }
    }
  } catch (error) {
    commit.cancel();
    throw error;
  } finally {
    await reader.close();
  }
  const base = await commit.finish();
  fs.rmSync(join(own, "listing"), { recursive: true });

  // The control index lists the snapshot, so that ignored files in it still count as tracked.
  const inControl = [`--git-dir=${control}`, `--work-tree=${tree}`];
  await git.run(tree, [...inControl, "read-tree", ...(below ? [`--prefix=${below}/`] : []), base]);
  if (below) {
    // Git would take the subagent's folder for a separate repository if we tracked nothing in it.
    const entry = `100644,${hashOf(Buffer.alloc(0))},${below}/.pi-copy-placeholder`;
    await git.run(tree, [...inControl, "update-index", "--add", "--cacheinfo", entry]);
  }

  // The subagent's own repository. Nothing here reads it again.
  const inner = join(path, ".git");
  await emptyGitFolder(git.plain, inner);
  await cp(join(control, "objects"), join(inner, "objects"), { recursive: true });
  if (exclude) fs.writeFileSync(join(inner, "info/exclude"), exclude);
  await git.run("/", ["config", "--file", join(inner, "config"), "core.bare", "false"]);
  const inCopy = [`--git-dir=${inner}`, `--work-tree=${path}`];
  await git.run("/", [...inCopy, "update-ref", "refs/heads/main", base]);
  await git.run(path, [...inCopy, "read-tree", base]);
  await git.run(path, [...inCopy, "update-index", "-q", "--refresh"]);

  const place = { gitDir: control, top: tree, folder: path, excludesFile };
  const known = { base, links, absent };
  return { path, base, leftOut: sorted(leftOut), collect: ({ signal } = {}) => collect(gitFor(project, signal), place, known, patchFile) };
}

// The name Git gives to these contents.
const hashOf = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// Why no subagent gets a file with this name: not in its copy, and not in the diff for a review (git.ts).
export function whyNever(path: string): string | undefined {
  if (!isWellFormed(path) || isInside(path, [".git"])) return reasons.protected;
  if (isSecret(path)) return reasons.secret;
}

// A folder of secrets is one line.
function asLeftOut(path: string, reason: string): LeftOut {
  const folder = reason === reasons.secret ? secretFolder.exec(path)?.[0] : undefined;
  return { path: folder ?? path, reason };
}

type Links = Map<string, string>;

// Where a link ends up, through other links. Undefined if it goes round in circles, or through
// something that was left out: in the project, that may lead anywhere.
function follow(path: string, links: Links, absent: Set<string>): string | undefined {
  let at = path.split("/").slice(0, -1);
  let rest = links.get(path)!.split("/");
  for (let steps = 0; rest.length > 0; ) {
    const part = rest.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at.pop();
      continue;
    }
    at.push(part);
    const here = at.join("/");
    if (absent.has(here) || absent.has(`${here}/`)) return;
    const target = links.get(here);
    if (target === undefined) continue;
    if (++steps > 40) return;
    at.pop();
    rest = [...target.split("/"), ...rest];
  }
  return at.join("/");
}

const sorted = (items: LeftOut[]) => items.sort((a, b) => byPath(a.path, b.path));

function writeNew(folder: string, name: string, mode: string, data: Buffer) {
  const at = pathIn(folder, name);
  fs.mkdirSync(pathIn(folder, name.slice(0, name.lastIndexOf("/") + 1)), { recursive: true });
  if (mode === "120000") fs.symlinkSync(data, at);
  else fs.writeFileSync(at, data, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
}

type Known = { base: string; links: Links; absent: Set<string> };

// Compares the copy with the snapshot and writes the difference as a patch.
async function collect(git: Git, place: Place, { base, links: linksBefore, absent: absentBefore }: Known, patchFile: string) {
  const inControl = `--git-dir=${place.gitDir}`;
  const snapshot = await git.run("/", [inControl, "ls-tree", "-r", "-z", base]);
  const before = new Map(
    zeroSeparated(snapshot.output).map((line) => {
      const [, mode, hash, name] = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(line)!;
      return [name, `${mode} ${hash}`];
    }),
  );
  const { others, unreadable } = await list(git, place);
  const leftOut = [...unreadable];
  const absent = new Set(absentBefore);
  const links = new Map(linksBefore);
  const newLinks: string[] = [];
  const files: string[] = [];
  const leave = (name: string, reason: string) => {
    leftOut.push({ path: shown(name), reason });
    absent.add(name);
  };
  for (const name of await listIgnored(git, place)) leave(name, reasons.ignored);
  for (const name of others) if (name.endsWith("/")) leave(name, reasons.nested);
  // Not those in a folder that is listed already, nor a folder that a deleted file left behind.
  const foldersBefore = new Set([...before.keys()].flatMap(foldersAbove));
  for (const name of await listOdd(place.folder, git.signal)) {
    const isListed = [`${name}/`, name, ...foldersAbove(name)].some((path) => absent.has(path));
    if (!isListed && !before.has(name) && !foldersBefore.has(`${name}/`)) leave(name, reasons.odd);
  }

  const reader = new Reader(place.folder);
  const commit = await startCommit(git, place.gitDir, "collected", base);
  const add = async (name: string, mode: string, data: Buffer) => {
    files.push(name);
    await commit.add(name, mode, data);
  };
  try {
    // The snapshot's files come first: a new file may need the place of a deleted one.
    const readable = others.sort(byPath).filter((name) => !name.endsWith("/"));
    for await (const [name, found] of reader.readAll([...[...before.keys()].sort(byPath), ...readable])) {
      git.signal?.throwIfAborted();
      const known = before.get(name);
      if (found.kind === "file" && known === `${found.mode} ${hashOf(found.data)}`) continue;
      if (found.kind === "gone" && !known) continue;
      links.delete(name);
      if (found.kind === "unusable") leave(name, found.reason);
      else if (!isWellFormed(name) || isInside(name, protectedFolders)) leave(name, reasons.protected);
      else if (isSecret(name)) leave(name, reasons.secret);
      else if (found.kind === "gone") {
        files.push(name);
        await commit.remove(name);
      } else if (found.mode !== "120000") await add(name, found.mode, found.data);
      else if (!staysInside(name, found.data.toString("latin1"), protectedFolders)) leave(name, reasons.link);
      else {
        links.set(name, found.data.toString("latin1"));
        newLinks.push(name);
      }
    }

    // Links wait until everything that is left out is known, other links included.
    const isFine = (name: string) => {
      const end = follow(name, links, absent);
      return end !== undefined && !isSecret(end) && !isSecret(`${end}/`);
    };
    let waiting = newLinks;
    for (let count = -1; count !== waiting.length; ) {
      count = waiting.length;
      waiting = waiting.filter((name) => {
        if (isFine(name)) return true;
        leave(name, reasons.toLeftOut);
        return false;
      });
    }
    for (const name of waiting) await add(name, "120000", bytes(links.get(name)!));
  } catch (error) {
    commit.cancel();
    throw error;
  } finally {
    await reader.close();
  }
  const result = await commit.finish();

  // Under another name first, so that a failure leaves the previous patch whole.
  const unfinished = `${patchFile}.new`;
  const output = fs.openSync(unfinished, "w", 0o600);
  try {
    const args = [inControl, "diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, result];
    const { code, errors } = await git.start("/", args, ["ignore", output, "pipe"]).ended;
    if (code !== 0) throw gitError(["diff-tree"], errors);
  } finally {
    fs.closeSync(output);
  }
  fs.renameSync(unfinished, patchFile);
  return { patchFile, files: files.sort(byPath).map(shown), leftOut: sorted(leftOut) };
}

// --- Using a patch ---

const applyProgram = join(import.meta.dirname, "apply.mjs");

// The shell command the main session runs in the project folder, inside its sandbox. That sandbox
// must be able to read apply.mjs here, the patch, and the Node that runs Pi. The program is not put
// next to the patch, because a subagent might be able to write there.
export function applyCommand(patchFile: string): string {
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  return [process.execPath, applyProgram, patchFile].map(quote).join(" ");
}

// Goes through the same steps as applyCommand, up to the point where the project would change.
export async function applyCheck(project: string, patchFile: string): Promise<{ ok: boolean; conflicts: string[] }> {
  const patch = fs.realpathSync(patchFile);
  if (fs.statSync(patch).size === 0) return { ok: true, conflicts: [] };
  const folder = fs.realpathSync(project);
  const inTheWay = leftover(folder);
  if (inTheWay) return { ok: false, conflicts: [inTheWay] };
  // Next to the patch, where no subagent can write.
  const work = await mkdtemp(join(dirname(patch), "check-"));
  try {
    const { conflicts } = await plan({ project: folder, patch, work, git: gitFor(folder).plain });
    return { ok: conflicts.length === 0, conflicts };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// --- Folders ---

function isWithin(parent: string, path: string): boolean {
  return `${path}/`.startsWith(parent === "/" ? "/" : `${parent}/`);
}

// Like realpath, for a path whose last parts may not exist yet.
function realPathOf(path: string): string {
  if (fs.existsSync(path)) return fs.realpathSync(path);
  return join(realPathOf(dirname(path)), basename(path));
}

// `rm` opens each folder from its parent and never follows a link, even one swapped in meanwhile.
async function removeFolder(folder: string, own: { dev: number; ino: number; id: string }) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return;
  const isOwn = stat.isDirectory() && stat.dev === own.dev && stat.ino === own.ino;
  if (!isOwn || (await readSmall(join(folder, "id")))?.toString() !== own.id) {
    throw new Error(`${folder} is not the folder that was created for this copy. Nothing was removed.`);
  }
  const run = (program: string, ...args: string[]) =>
    new Promise<string>((done, fail) => {
      const child = spawn(program, args, { cwd: "/", stdio: ["ignore", "ignore", "pipe"] });
      let errors = "";
      child.stderr.on("data", (chunk) => (errors = `${errors}${chunk}`.slice(0, 2000)));
      child.on("error", fail);
      child.on("close", () => done(errors));
    });
  await run("/bin/rm", "-rf", "--", folder);
  if (!fs.existsSync(folder)) return;
  // Folders without write permission, such as Go's module cache. Files are left as they are: one
  // could be a hard link to a file elsewhere.
  await run("/usr/bin/find", folder, "-type", "d", "!", "-perm", "-700", "-exec", "/bin/chmod", "u+rwx", "{}", ";");
  const errors = await run("/bin/rm", "-rf", "--", folder);
  if (fs.existsSync(folder)) throw new Error(`Could not remove ${folder}: ${errors}`);
}
