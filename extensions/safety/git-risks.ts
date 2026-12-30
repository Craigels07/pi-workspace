// Finds what makes the owner's Git start a program: settings, hooks, and the repositories that Git enters by
// itself, which are those with an entry in its index, or in a commit that a command brought under a branch, tag
// or stash. Other repositories in the project are not looked at. Only reads. What cannot be opened or understood
// is a risk too, and each risk comes with an id that changes with everything that decides what would run.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { inside, realPath } from "./file-policy.ts";

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
// Each path is looked at once per inspection.
const looked = new Map<string, ReturnType<typeof lstatSync>>();
function entry(path: string) {
  if (!looked.has(path)) looked.set(path, lstatSync(path, { throwIfNoEntry: false }));
  return looked.get(path);
}
function hash(...data: Array<string | Buffer>) {
  const all = createHash("sha256");
  for (const one of data) all.update(one).update(`\0${one.length}\0`);
  return all.digest("hex");
}

// `text` says what is wrong, and `detail` shows what the owner should look at. With `after`, it only counts if
// the risk with that key was there before.
export type Finding = { text: string; detail: string; after?: string; waitingRebase?: boolean };

const escapes: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const code = (char: string) => {
  const number = char.codePointAt(0)!.toString(16);
  return escapes[char] ?? (number.length < 3 ? `\\x${number.padStart(2, "0")}` : `\\u${number.padStart(4, "0")}`);
};
// Characters that a terminal obeys or hides become visible.
export const show = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, code);

const cut = (text: string, limit: number) => (text.length > limit ? ` [cut: ${limit} of ${text.length} characters]` : "");

function firstLines(data: string | Buffer): string {
  const text = data.toString();
  const start = text.split("\n").slice(0, 10).join("\n").slice(0, 800);
  const end = cut(text.trimEnd(), start.length);
  return start.split("\n").map(show).join("\n") + (end && `\n${end.trim()}`);
}

// Open a real path and use it, or return undefined if it is missing. Throws if a link is on the way.
function open<T>(path: string, flags: number, use: (fd: number) => T): T | undefined {
  const found = entry(path);
  if (!found) return undefined;
  if (found.isSymbolicLink()) throw new Error("it is a link");
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | flags);
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) !== path) throw new Error("it is behind a link");
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

const listed = (path: string) => open(path, O_DIRECTORY, (fd) => readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true })) ?? [];
const list = (path: string) => listed(path).map(({ name }) => name);

// A file is read again only if its inode, size or times changed: on a Windows drive each read takes
// milliseconds. No command can set the time of the last change. One that was changed just now is not kept,
// because the next change could bear the same time.
const files = new Map<string, { id: string; data: Buffer }>();
function read(path: string, limit = 2 ** 20): Buffer | undefined {
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!found) return undefined;
  const id = [found.ino, found.size, found.mtimeNs, found.ctimeNs].join(" ");
  const had = files.get(path);
  if (had?.id === id && had.data.length <= limit) return had.data;
  const data = open(path, 0, (fd) => {
    const now = fstatSync(fd);
    if (!now.isFile() || now.size > limit) throw new Error("it is not a normal file, or very large");
    return readFileSync(fd);
  })!;
  if (files.size > 1000) files.clear();
  if (Date.now() - Number(found.ctimeNs / 1_000_000n) > 2000 && data.length <= 2 ** 22) files.set(path, { id, data });
  return data;
}

// What a path leads to: an id that changes with it, and its first lines. Of a folder, also what is in it.
export function look(path: string, files = true): { id: string; detail: string } {
  let real = path;
  try {
    real = realPath(path);
    const found = lstatSync(real, { bigint: true, throwIfNoEntry: false });
    if (!found) return { id: `${real} is missing`, detail: "" };
    try {
      if (found.isFile()) {
        const data = read(real)!;
        return { id: `${real} ${hash(data)}`, detail: firstLines(data) };
      }
      if (found.isDirectory() && files) {
        const parts = list(real).sort().map((name) => ({ name, ...look(join(real, name), false) }));
        return {
          id: `${real} ${hash(JSON.stringify(parts))}`,
          detail: firstLines(parts.map(({ name, detail }) => `${show(name)}: ${detail}`).join("\n")),
        };
      }
    } catch {
      // Not readable: its times show whether it was changed.
    }
    return { id: [real, found.ino, found.mode, found.uid, found.size, found.mtimeNs, found.ctimeNs].join(" "), detail: "" };
  } catch (error) {
    return { id: `${real} ${(error as NodeJS.ErrnoException).code}`, detail: "" };
  }
}

// A path from one of Git's files.
function pathIn(path: string, base: string): string {
  if (path.includes("\ufffd")) throw new Error("it holds a path that is not valid text");
  return resolve(base, path);
}
const withoutLineEnd = (text: string) => text.replace(/[\r\n]+$/, "");

// Settings that cannot start a program. All others count as a risk, so a new one in Git does too.
const harmless = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|precomposeunicode|autocrlf|eol|safecrlf)$/,
  /^core\.(longpaths|abbrev|compression|quotepath|whitespace|preloadindex|untrackedcache|splitindex|sharedrepository|commentchar)$/,
  /^core\.(commitgraph|multipackindex|sparsecheckout|sparsecheckoutcone|protecthfs|protectntfs|hidedotfiles|fscache)$/,
  /^(user|author|committer|extensions|advice|color|column|status)\./,
  /^remote\..+\.(url|pushurl|fetch|push|tagopt|prune|prunetags|mirror|promisor|partialclonefilter|skipdefaultupdate|skipfetchall|followremotehead|gh-resolved)$/s,
  /^branch\.(?!.*\.mergeoptions$)/s,
  /^submodule\.(.+\.(url|active|branch|ignore|update|fetchrecursesubmodules)|active|recurse|fetchjobs|propagatebranches)$/s,
  /^(init\.defaultbranch|remote\.pushdefault|pull\.(rebase|ff)|push\.(default|autosetupremote|followtags|gpgsign))$/,
  /^fetch\.(prune|prunetags|parallel|writecommitgraph|recursesubmodules)$/,
  /^(rebase\.(autosquash|autostash|updaterefs)|rerere\.(enabled|autoupdate)|merge\.(ff|conflictstyle|renames|log|stat|autostash))$/,
  /^diff\.(algorithm|renames|renamelimit|colormoved|mnemonicprefix|noprefix|context|submodule|ignoresubmodules)$/,
  /^(commit\.(gpgsign|status|verbose|cleanup)|tag\.(gpgsign|sort)|log\.(date|decorate|follow|abbrevcommit))$/,
  /^(gc\.(auto|autodetach|pruneexpire|reflogexpire|reflogexpireunreachable)|maintenance\.(auto|strategy)|index\.(version|threads|sparse))$/,
  /^(http\.(postbuffer|version)|lfs\.(repositoryformatversion|(.+\.)?(access|locksverify)))$/s,
];

type Setting = { file: string; git: string; key: string; value: string | undefined };

function isHarmless({ git, key, value }: Setting, roots: string[]): boolean {
  if (key === "core.fsmonitor") return /^(true|false|yes|no|on|off|0|1)$/i.test(value ?? "true");
  // Submodules have this one. Outside the project it would lead Git to other files.
  if (key === "core.worktree") return roots.some((root) => inside(root, realPath(resolve(git, value ?? ""))));
  if (!harmless.some((form) => form.test(key))) return false;
  // Addresses such as ext::command, and names that Git would hand to a program as an option.
  if (/^(remote|branch|submodule)\..*(url|remote)$/s.test(key)) return !/^(-|[^/]*::)/.test(value ?? "");
  return !/^submodule\..*\.update$/s.test(key) || /^(checkout|rebase|merge|none)$/.test(value ?? "");
}

// Let Git read its own formats, in `dir` if given. It starts no program and reaches no network: these commands
// run no hooks and no filters, the file monitor is off, no transport is allowed (a partial clone would fetch what
// is missing), and objects are read as they are, not as a replace ref says. Only the repository's own settings
// count, which no command can change. Nothing is written.
export function gitCall(args: string[], dir?: string) {
  const options = {
    cwd: "/",
    env: {
      PATH: process.env.PATH,
      HOME: homedir(), // for a path with ~ in the repository's settings. The user's settings stay out, see below
      ...(dir ? { GIT_DIR: dir, GIT_WORK_TREE: "/" } : {}),
      ...{ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" },
      ...{ GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" },
    },
    maxBuffer: 2 ** 28,
    timeout: 10_000, // a pipe in place of a file would keep Git waiting
  };
  return [["-c", "core.fsmonitor=", ...args], options] as const;
}

function runGit(args: string[], input: string | Buffer, dir?: string): Buffer | undefined {
  const [all, options] = gitCall(args, dir);
  const { status, stdout } = spawnSync("git", all, { ...options, input });
  return status === 0 ? stdout : undefined;
}

// The answer for each input is kept, because most commands change none of it. Not a failure: what Git could
// not read may be completed later.
function kept<T>(known: Map<string, T>, key: string, make: () => T | undefined): T | undefined {
  const found = known.get(key) ?? make();
  if (known.size > 200) known.clear();
  if (found !== undefined) known.set(key, found);
  return found;
}

// This follows no include.
const knownSettings = new Map<string, Array<[string, string | undefined]>>();
function settings(config: Buffer): Array<[string, string | undefined]> | undefined {
  return kept(knownSettings, hash(config), () => {
    const lines = runGit(["config", "--file", "-", "--list", "-z", "--no-includes"], config)?.toString();
    return lines?.split("\0").slice(0, -1).map((line) => {
      const end = line.indexOf("\n");
      return end < 0 ? [line, undefined] : [line.slice(0, end), line.slice(end + 1)];
    });
  });
}

// The entries of an index, as Git itself reads every form of it. `latin1` keeps names that are not valid text.
type IndexEntry = { path: string; mode: number; blob: string };
const isRepositoryEntry = ({ mode }: IndexEntry) => (mode & 0o170000) === 0o160000;
const knownIndexes = new Map<string, IndexEntry[]>();
function entries(git: string, key: string): IndexEntry[] {
  const found = kept(knownIndexes, key, () =>
    runGit(["ls-files", "-s", "-z"], "", git)?.toString("latin1").split("\0").slice(0, -1).map((line) => {
      const [mode, blob] = line.split(" ", 2);
      return { path: line.slice(line.indexOf("\t") + 1), mode: parseInt(mode, 8), blob };
    }),
  );
  if (!found) throw new Error("Git cannot read it");
  return found;
}

// The commits that the branches, tags, stashes and other names of a repository lead to, read as Git reads
// them. The one of HEAD is first.
function tipsOf(git: string): string[] {
  const refs = new Map<string, string>();
  const text = (path: string) => read(path, 2 ** 28)?.toString("latin1") ?? "";
  // Not by name only: if one is there twice, Git can take either line.
  text(join(git, "packed-refs")).split("\n").filter((line) => line && !line.startsWith("#")).forEach((line, i) => {
    const [id, name = ""] = line.split(" ");
    refs.set(refs.has(name) || !name ? `${name}\0${i}` : name, id.replace("^", ""));
  });
  const loose = (folder: string, name: string) => {
    for (const one of listed(folder)) {
      if (one.isDirectory()) loose(join(folder, one.name), `${name}/${one.name}`);
      else refs.set(`${name}/${one.name}`, text(join(folder, one.name)));
    }
  };
  const folders = [git, ...list(join(git, "worktrees")).map((name) => join(git, "worktrees", name))];
  folders.forEach((folder) => loose(join(folder, "refs"), folder === git ? "refs" : folder));
  // A name can lead to another name, also to one outside of refs.
  const follow = (value: string, steps = 0): string => {
    const name = /^ref:\s*(.*)/.exec(value.trimEnd())?.[1];
    const id = /^[0-9a-f]{40,64}(?=\s|$)/i.exec(value)?.[0].toLowerCase();
    // Git may still read an id from what is not understood here.
    if (name === undefined && !id && value.trim()) throw new Error("it holds a name with a value that is not understood");
    if (name === undefined) return id ?? "";
    if (steps > 5 || name.startsWith("/") || name.split("/").includes("..")) throw new Error("it holds a name that leads nowhere known");
    return follow(refs.get(name) ?? text(join(git, name)), steps + 1);
  };
  const all = [...folders.map((folder) => text(join(folder, "HEAD"))), ...refs.values()].map((value) => follow(value));
  return [all[0], ...new Set(all.filter(Boolean))];
}

// The paths that are a repository in one of these commits and not in `base`. Only looks at `paths`, if given.
function repositoriesIn(git: string, tips: string[], base: string, paths: string[] = []): string[] {
  const empty = tips[0]?.length === 64 ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const asked = [base, ...tips].flatMap((id) => [`${id}^{tree}\n`, `${id}^{blob}\n`]);
  const kinds = runGit(["cat-file", "--batch-check=%(objectname)"], asked.join(""), git)?.toString().split("\n") ?? [];
  const trees = tips.map((_, i) => [kinds[2 * i + 2], kinds[2 * i + 3]]).filter(([, blob]) => blob?.endsWith(" missing") !== false).map(([tree]) => tree);
  const pairs = trees.map((tree) => `${kinds[0]?.endsWith(" missing") ? empty : kinds[0]} ${tree}\n`).join("");
  // Also if a name leads to a commit that is not there: it could be made later, when nobody looks.
  const changes = runGit(["diff-tree", "--stdin", "-r", "-z", "--raw", "--diff-filter=AT", "--ignore-submodules=none", "--", ...paths], pairs, git)?.toString("latin1");
  if (changes === undefined || trees.some((tree) => !/^[0-9a-f]+$/.test(tree))) throw new Error("a branch, tag or stash names a commit that Git cannot read");
  return [...new Set([...changes.matchAll(/:\d{6} 16\d{4} \w+ \w+ [AT]\0([^\0]*)\0/g)].map(([, path]) => path))];
}

const asText = (raw: string) => Buffer.from(raw, "latin1").toString();
// Where the files of a repository are, if nothing else says so.
const filesOf = (git: string) => (basename(git) === ".git" ? dirname(git) : git);
const atHome = (path: string) => path.replace(/^~(?=\/)/, homedir());

// What `git rebase --continue` does without starting a program that the file names.
const plainStep =
  /^\s*($|#|(pick|p|reword|r|edit|e|squash|s|fixup|f|drop|d|label|l|reset|t|merge|m|break|b|noop|revert|update-ref|u)(\s|$))/;

type Repository = {
  settings: Setting[];
  scripts: Array<{ path: string; from: string }>; // files or folders that a setting or link names
  entered: Set<string>; // the paths of repositories in its index and those of its worktrees
};

// `risks` holds what can start a program, under a key that changes with its content. `keep` lists the files
// and folders that no command may change. `isScript` tells whether a file is a script that a setting or a link to
// hooks names, and that Git does not track. Those that Git tracks are code of the project like any other.
// `tips` are the commits that names lead to, by repository. Given those from `before` a command, a repository
// in a commit that came under a name since then is a risk.
export function inspectGit(roots: string[], before?: Record<string, string[]>) {
  looked.clear();
  const risks = new Map<string, Finding>();
  const keep = new Set<string>();
  const repositories = new Map<string, Repository>();
  const tips = new Map<string, string[]>();
  const seen = new Set<string>();
  const scripts: Array<{ path: string; isTracked: (file: string) => boolean }> = [];
  const inProject = (path: string) => roots.some((root) => inside(root, path));

  const keyOf = (path: string, why: string, id = "") => `${path}\0${why}\0${id}`;
  const risk = (path: string, why: string, { id = "", detail = "" } = {}, more = {}) =>
    void risks.set(keyOf(path, why, id), { text: `${show(path)} ${why}`, detail, ...more });
  const check = (path: string, use: () => void) => {
    try {
      use();
    } catch (error) {
      const message = (error as Error).message.replace(/, \w+ '.*/s, "");
      risk(path, `cannot be checked: ${show(message)}`, look(path));
    }
  };
  // Where a file or folder of Git really is. A link to it can be changed, so it is a risk itself. In a folder
  // that was followed before, only the last name can be a link.
  const followed = new Set<string>();
  const real = (path: string) => {
    const isLink = entry(path)?.isSymbolicLink();
    if (isLink) risk(path, `is a link to ${show(readlinkSync(path))}`, { id: realPath(path) });
    const to = isLink || !followed.has(dirname(path)) ? realPath(path) : path;
    followed.add(to);
    return to;
  };

  // The settings in a file, and in the files it includes, whatever their conditions.
  function readSettings(path: string, git: string, all: Setting[]) {
    if (all.some(({ file }) => file === path)) return;
    check(path, () => {
      const file = real(path);
      if (dirname(file) !== git) scripts.push({ path: file, isTracked: () => false }); // Git obeys it, tracked or not
      const text = read(file);
      if (!text) return;
      if (dirname(file) === git) keep.add(file);
      const found = settings(text);
      if (!found) return risk(path, "cannot be read by Git", look(file));
      for (const [key, value] of found) {
        all.push({ file: path, git, key, value });
        if (/^include(if\..*)?\.path$/s.test(key) && value) readSettings(resolve(dirname(path), atHome(value)), git, all);
      }
    });
  }

  // What a folder with HEAD, objects and refs in it holds.
  function contents(git: string): Repository {
    const known = repositories.get(git);
    if (known) return known;
    const all: Repository = { settings: [], scripts: [], entered: new Set() };
    repositories.set(git, all);
    followed.add(git);
    for (const name of ["config", "config.worktree"]) readSettings(join(git, name), git, all.settings);
    const common = join(git, "commondir");
    check(common, () => {
      const file = real(common);
      const text = read(file)?.toString();
      if (text === undefined) return check(join(git, "refs"), () => void tips.set(git, tipsOf(git)));
      if (file === common) keep.add(common);
      if (withoutLineEnd(text) !== "../..") risk(common, "makes Git use the settings of another folder", look(file));
      const shared = repository(realPath(pathIn(withoutLineEnd(text), git)));
      all.settings.push(...shared.settings);
      all.scripts.push(...shared.scripts);
      all.entered = shared.entered;
    });
    for (const [name, why] of [["hooks", "is a program that Git starts"], ["remotes", "is an old kind of remote"], ["branches", "is an old kind of remote"]]) {
      const own = join(git, name);
      check(own, () => {
        const folder = real(own);
        if (folder !== own && name === "hooks") return all.scripts.push({ path: folder, from: `the link ${show(own)}` });
        if (name === "hooks" && entry(folder)) keep.add(folder);
        for (const path of list(folder).filter((name) => !name.endsWith(".sample")).map((name) => join(folder, name))) {
          check(path, () => {
            const to = real(path);
            if (to === path) risk(path, why, look(path));
            else all.scripts.push({ path: to, from: `the link ${show(path)}` });
          });
        }
      });
    }
    // Not in the project's files, so the owner would not see it change.
    const attributes = join(git, "info", "attributes");
    check(attributes, () => entry(attributes) && risk(attributes, "tells Git which files not to show in a diff, and which to convert", look(attributes)));
    for (const todo of ["rebase-merge/git-rebase-todo", "sequencer/todo"].map((name) => join(git, name))) {
      check(todo, () => {
        const strange = (read(todo)?.toString() ?? "").split("\n").filter((line) => !plainStep.test(line));
        if (strange.length === 0) return;
        risk(todo, "holds commands that `git rebase --continue` runs", { ...look(todo), detail: firstLines(strange.join("\n")) }, { waitingRebase: true });
      });
    }
    for (const file of ["rebase-merge/strategy", "sequencer/opts"].map((name) => join(git, name))) {
      check(file, () => {
        const text = read(file)?.toString() ?? "";
        const strategy = file.endsWith("opts") ? /strategy\s*=(.*)/i.exec(text)?.[1] : text;
        if (strategy && !/^\s*"?(ort|recursive|resolve|octopus|ours|subtree)?"?\s*$/.test(strategy)) risk(file, "names a program that Git starts to merge", look(file));
      });
    }
    const worktrees = join(git, "worktrees");
    check(worktrees, () => {
      const folder = real(worktrees);
      for (const path of list(folder).map((name) => join(folder, name))) check(path, () => worktree(real(path)));
    });
    modules(join(git, "modules"));
    return all;
  }

  // The repositories of submodules. Their names can hold slashes.
  function modules(path: string) {
    check(path, () => {
      const folder = real(path);
      if (!entry(folder)?.isDirectory()) return;
      if (list(folder).includes("HEAD")) repository(folder);
      else for (const name of list(folder)) modules(join(folder, name));
    });
  }

  // Where a .git file or folder leads.
  function gitFolder(path: string): string | undefined {
    const place = realPath(path);
    if (entry(place)?.isDirectory()) return place;
    const text = read(place)?.toString() ?? "";
    return text.startsWith("gitdir: ") ? realPath(pathIn(withoutLineEnd(text.slice(8)), dirname(path))) : undefined;
  }

  function dotGit(path: string) {
    check(path, () => {
      const found = entry(path);
      if (!found) return;
      if (found.isFile()) keep.add(path);
      const git = gitFolder(real(path));
      if (git) repository(git, dirname(path));
      else risk(path, "holds something that Git does not understand", look(path));
    });
  }

  // Git itself writes `gitdir` again from time to time, so it cannot be read-only. Without it, nobody knows
  // where the files of the worktree are.
  function worktree(git: string) {
    const text = read(join(git, "gitdir"))?.toString();
    const wasThere = keyOf(git, "is a worktree");
    risk(git, "is a worktree", {}, { after: wasThere }); // only to know later that it was there
    risk(join(git, "gitdir"), "was changed or removed, so Git no longer says where this worktree is", { id: text }, { after: wasThere });
    if (text === undefined) return void repository(git);
    const path = pathIn(withoutLineEnd(text), git);
    repository(git, realPath(dirname(path)));
    check(path, () => {
      if (entry(path) && gitFolder(path) !== git) risk(path, "does not lead to the worktree it was made for", look(path));
    });
  }

  // Everything about a repository. `folder` is where Git finds it from, and so where its files are, unless
  // core.worktree names another place. If nothing says where, its entries count all the same.
  function repository(git: string, folder?: string): Repository {
    if (!entry(git)?.isDirectory()) return { settings: [], scripts: [], entered: new Set() };
    const all = contents(git);
    const elsewhere = all.settings.filter(({ key }) => key === "core.worktree").map(({ git, value }) => realPath(resolve(git, value ?? "")));
    const unknown = elsewhere.length > 0 ? [] : [filesOf(git)];
    for (const base of new Set([...(folder ? [folder] : unknown), ...elsewhere])) {
      if (seen.has(`${git}\0${base}`)) continue;
      seen.add(`${git}\0${base}`);
      const risky = all.settings.filter((setting) => !isHarmless(setting, roots));
      for (const { file, key, value } of risky) {
        const to = value === undefined ? "" : ` to ${JSON.stringify(value.slice(0, 80))}${cut(value, 80)}`;
        const detail = value && value.length > 80 ? firstLines(value) : "";
        risk(file, `sets ${show(`${key}${to}`)}, which can start a program or lead Git to other files`, { id: value ?? "", detail });
      }
      const { nested, isTracked } = indexOf(git, base, all.settings);
      // Only if the worktree really is where Git's record says.
      const main = basename(dirname(git)) === "worktrees" && base === folder && leadsTo(join(base, ".git"), git) ? dirname(dirname(git)) : undefined;
      const inMain = main ? indexOf(main, filesOf(main), all.settings).nested.map(({ path }) => path) : [];
      for (const one of nested) {
        all.entered.add(one.path);
        // What `git worktree add` leaves for a submodule: an empty folder, where Git enters nothing.
        if (inMain.includes(one.path) && isEmpty(resolve(base, asText(one.path)))) continue;
        submodule(git, base, one);
      }
      for (const { path, from } of all.scripts) script(path, from, isTracked);
      for (const setting of risky) {
        for (const path of named(setting, base)) script(path, `${show(setting.key)} in ${show(setting.file)}`, isTracked);
      }
    }
    return all;
  }

  const leadsTo = (path: string, git: string) => {
    try {
      return entry(path)?.isFile() === true && gitFolder(path) === git;
    } catch {
      return false;
    }
  };

  const isEmpty = (path: string) => {
    try {
      return realPath(path) === path && (!entry(path) || list(path).length === 0);
    } catch {
      return false;
    }
  };

  function indexOf(git: string, base: string, settings: Setting[]) {
    const file = join(git, "index");
    let all: IndexEntry[] = [];
    check(file, () => {
      const data = read(file, 2 ** 28);
      // Git only uses a shared index if these letters are in the index, as the name of that part.
      const shared = data?.includes("link") ? list(git).filter((name) => name.startsWith("sharedindex.")).sort().map((name) => read(join(git, name), 2 ** 28)!) : [];
      if (data) all = entries(git, hash(git, data, JSON.stringify(settings), ...shared));
    });
    let names: Map<string, IndexEntry> | undefined;
    // Tracked means that the owner sees in a diff what a command did to the file. That is not so if the index
    // tells Git not to look at it, or holds the size and time of the changed file next to the old content.
    const isTracked = (file: string) => {
      const path = relative(base, file);
      const found = (names ??= new Map(all.map((one) => [asText(one.path), one]))).get(path);
      if (!found) return false;
      try {
        const kind = lstatSync(file, { throwIfNoEntry: false });
        if (!kind) return true;
        const data = kind.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : read(file, 2 ** 24)!;
        if (createHash(found.blob.length === 64 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex") === found.blob) return true;
        const [, seconds, size, flags] = /^  mtime: (\d+):.*\n.*\n.*\n  size: (\d+)\tflags: (\w+)$/m.exec(runGit(["ls-files", "--debug", "--", path], "", git)!.toString("latin1"))!;
        const [told, sameFile] = [parseInt(flags, 16) & 0x40008000, Number(size) === kind.size % 2 ** 32 && Number(seconds) === Math.floor(kind.mtimeMs / 1000)];
        return !told && !sameFile;
      } catch {
        return false;
      }
    };
    return { nested: all.filter(isRepositoryEntry), isTracked };
  }

  // A repository that Git enters by itself. Any new one counts, wherever it leads, and any that leads elsewhere.
  function submodule(git: string, base: string, { path }: IndexEntry) {
    const place = resolve(base, asText(path));
    check(place, () => {
      const why = "is in Git's index as a repository, so Git enters it and obeys its settings";
      risk(place, why, { id: path });
      if (place.includes("\ufffd")) throw new Error("its name is not valid text");
      const folder = realPath(place);
      const own = join(folder, ".git");
      check(own, () => {
        const found = entry(own);
        const leadsTo = found?.isFile() ? look(own).id : found && realPath(own);
        risk(place, "leads to another repository than before", { id: `${folder}\0${leadsTo}` }, { after: keyOf(place, why, path) });
      });
      dotGit(own);
    });
  }

  // The files that a setting names, from any folder that Git may start in.
  function named({ key, value, file, git }: Setting, base: string): string[] {
    if (!value || key.startsWith("include")) return [];
    const folders = [dirname(file), git, base];
    if (key === "core.hookspath") return folders.map((folder) => resolve(folder, atHome(value)));
    const words = new Set([value, ...value.split(/[\s"'`=;!|&()<>]+/)].filter(Boolean));
    return [...words].flatMap((word) => folders.map((folder) => ({ word, path: resolve(folder, atHome(word)) }))).filter(({ word, path }) => {
      try {
        const kind = entry(realPath(path));
        // One that is missing can still be made. Words without a slash are mostly programs from the PATH.
        return kind ? !kind.isDirectory() : word.includes("/");
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ENAMETOOLONG";
      }
    }).map(({ path }) => path);
  }

  // A script, or a folder of them. Git starts nothing from folders in there.
  function script(path: string, from: string, isTracked: (file: string) => boolean) {
    check(path, () => {
      const place = realPath(path);
      scripts.push({ path: place, isTracked });
      const isFolder = entry(place)?.isDirectory();
      for (const file of isFolder ? list(place).map((name) => join(place, name)) : [place]) {
        check(file, () => {
          const to = realPath(file);
          if (to !== file) scripts.push({ path: to, isTracked });
          if (!entry(to) || entry(to)!.isDirectory() || !(inProject(file) || inProject(to))) return;
          const why = `is a script that ${from} names, and Git does not track it`;
          const after = keyOf(file, why);
          // Otherwise a command could change a script and then have it tracked.
          if (isTracked(file) && isTracked(to)) return risk(file, "is a script that Git did not track before, and now does", look(file), { after });
          risk(file, why, {}, { after }); // only to know later that it was not tracked
          risk(file, why, look(file));
        });
      }
    });
  }

  const isRepository = (folder: string) => {
    const names = list(folder).map((name) => name.toLowerCase());
    return names.includes("head") && (names.includes("commondir") || (names.includes("objects") && names.includes("refs")));
  };

  for (const root of roots) {
    check(root, () => {
      if (isRepository(root)) {
        risk(root, "holds HEAD, objects and refs, so Git can take it for a repository and obey the config file in it");
        repository(root, root);
      }
      const git = join(root, ".git");
      if (entry(git)?.isDirectory() && !isRepository(git)) risk(git, "is not a complete repository, so Git may use another folder's settings");
      // The project can be a part of a repository.
      let folder = root;
      while (folder !== "/" && !entry(join(folder, ".git"))) folder = dirname(folder);
      dotGit(join(folder, ".git"));
    });
  }
  // A switch, merge or `stash pop` by the owner puts the entries of that commit into the index.
  for (const [git, [, ...now]] of before ? tips : []) {
    const [head = "", ...old] = before![git] ?? [];
    const fresh = now.filter((id) => !old.includes(id));
    check(join(git, "refs"), () => {
      const entered = repositories.get(git)!.entered;
      const added = fresh.length > 0 ? repositoriesIn(git, fresh, head).filter((path) => !entered.has(path)) : [];
      let known: string[] = [];
      try {
        if (added.length > 0) known = repositoriesIn(git, old, "", added);
      } catch {
        // Then none of them counts as known.
      }
      for (const path of added.filter((path) => !known.includes(path))) {
        risk(resolve(filesOf(git), asText(path)), "is a repository in a commit that a branch, tag or stash now names, so Git enters it after a switch or merge", { id: fresh.join() });
      }
    });
  }
  return {
    risks,
    tips: Object.fromEntries(tips),
    keep: [...keep].filter(inProject),
    isScript: (file: string) => scripts.some(({ path, isTracked }) => [file, dirname(file)].includes(path) && !isTracked(file)),
  };
}
