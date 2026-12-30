// Puts a patch into a project: either every file ends up new, or every file is as it was.
//
// `git apply` cannot promise that: it deletes all files it will change before it writes the first
// new one. So this makes the new files in a folder of its own first, then swaps them in by renaming.
// The owner's files are moved aside, never copied over, and deleted only once all is in place.
//
// If the process is killed halfway, nothing is repaired later. The owner's files stay in .pi-apply,
// and no patch goes in until the owner has dealt with that folder: only they know what to keep.
//
// Runs on its own, inside the main session's sandbox, as `node apply.mjs <patch>` in the project
// folder. The sandbox hides the rest of this repository, so it may import nothing of ours.
// applyCheck uses plan() on the host, which must not change the project.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// In the project while a patch goes in. Git ignores it, through the .gitignore inside.
//   added      the files and folders the patch adds, with this folder's own number
//   new/       the changed files, until they are moved into the project
//   old/       the owner's files that they replace
//   replaced/  what old/ is called once the patch is in
export const workName = ".pi-apply";

export const windowsDrive = 0x01021997; // the file system type that WSL uses for them

// Attributes in a Git folder's own info/attributes win over every .gitattributes file.
export const rawBytes = "* -text -ident -filter -working-tree-encoding\n";

export const gitSettings = {
  LC_ALL: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "none", // no network, whatever a repository asks for
  GIT_NO_LAZY_FETCH: "1",
};

// --- Paths ---

// File names can be any bytes, so a path is a string with one character per byte.
export const bytes = (path) => Buffer.from(path, "latin1");
export const shown = (path) => bytes(path).toString("utf8");
export const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const pathIn = (folder, path) => Buffer.concat([Buffer.from(`${folder}/`), bytes(path)]);

export const isWellFormed = (path) => path.split("/").every((part) => ![".", "..", ""].includes(part));

// Also catches the other names that Windows gives these folders, for projects under /mnt.
export function isInside(path, folders) {
  return path.split(/[/\\]/).some((part) => {
    const plain = part.toLowerCase().replace(/:.*$/s, "").replace(/[ .]+$/, "");
    return folders.some((folder) => plain === folder || plain === `${folder.slice(1, 7)}~1`);
  });
}

// What no patch may touch.
export const protectedFolders = [".git", ".pi", workName];

// "a/b/c" gives "a", "a/b".
const parents = (path) => [...path.matchAll(/\//g)].map(({ index }) => path.slice(0, index));

const statOf = (path) => fs.lstatSync(path, { throwIfNoEntry: false, bigint: true });

// lstat reports ENOTDIR as an error, unlike a missing file.
function look(folder, path) {
  try {
    return statOf(path === "" ? folder : pathIn(folder, path));
  } catch (error) {
    if (error.code !== "ENOTDIR") throw error;
  }
}

// Is this a folder, reached without going through a link? `known` saves asking again, which is slow
// on a Windows drive. Leave it out where the answer may have changed.
function isFolder(folder, path, known = new Map()) {
  if (path === "") return true;
  if (!known.has(path)) {
    known.set(path, isFolder(folder, path.slice(0, Math.max(path.lastIndexOf("/"), 0)), known) && look(folder, path)?.isDirectory() === true);
  }
  return known.get(path);
}

// The folder for a file, made once.
function makeParents(folder, path, made) {
  const parent = path.slice(0, path.lastIndexOf("/") + 1);
  if (!made.has(parent)) fs.mkdirSync(pathIn(folder, parent), { recursive: true });
  made.add(parent);
}

const identity = (stat) => [stat.ino, stat.size, stat.mtimeNs, stat.mode].join(" ");
const isExecutable = (stat) => (stat.mode & 0o100n) !== 0n;

// --- Planning: changes nothing outside `work` ---

export async function emptyGitFolder(git, folder, ...options) {
  const made = await git(["init", "-q", "--bare", "--template=", "--initial-branch=main", ...options, folder], "/");
  if (made.code !== 0) throw new Error(`Git failed (init): ${made.errors.trim()}`);
  fs.mkdirSync(join(folder, "info"), { recursive: true });
  fs.writeFileSync(join(folder, "info/attributes"), rawBytes);
}

// Makes the new files in work/new, and finds what stands in the way.
// `git(args, cwd)` gives { code, output, errors }.
export async function plan({ project, patch, work, git }) {
  const made = join(work, "new");
  fs.mkdirSync(made);
  await emptyGitFolder(git, join(work, "git"));
  const apply = [`--git-dir=${join(work, "git")}`, "-c", "core.bare=false", `--work-tree=${made}`, "apply"];
  const listed = await git([...apply, "--numstat", "-z", patch], made);
  if (listed.code !== 0) return { conflicts: [listed.errors.trim()] };
  const files = [...new Set(listed.output.split("\0").slice(0, -1).map((line) => line.split("\t").slice(2).join("\t")))];
  const conflicts = new Set(files.filter((path) => !isWellFormed(path) || isInside(path, protectedFolders)));
  const root = look(project, "");

  const sameName = sameButForCase(project, files);
  if (sameName && ignoresCase(project)) {
    const [one, other] = sameName.map(shown);
    return { conflicts: [`${one} and ${other} are the same file on this disk, because it ignores upper and lower case. Rename one by hand`] };
  }

  // Copy the files the patch works on.
  const known = new Set(files);
  const before = new Map();
  const folders = new Map();
  const makeOnce = new Set();
  for (const path of files) {
    if (conflicts.has(path)) continue;
    // A parent that is a file or a link must itself be removed by the patch.
    const blocker = parents(path).find((parent) => {
      if (isFolder(project, parent, folders)) return false;
      const stat = look(project, parent);
      return stat && !stat.isDirectory();
    });
    if (blocker !== undefined && !known.has(blocker)) conflicts.add(path);
    const stat = blocker === undefined ? look(project, path) : undefined;
    if (!stat || stat.isDirectory()) continue;
    if (stat.dev !== root.dev || !(stat.isFile() || stat.isSymbolicLink())) {
      conflicts.add(path);
      continue;
    }
    before.set(path, stat);
    const target = pathIn(made, path);
    makeParents(made, path, makeOnce);
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(pathIn(project, path), { encoding: "buffer" }), target);
    else if (!copyFile(pathIn(project, path), target)) conflicts.add(path);
  }

  const applied = await git([...apply, patch], made);
  if (applied.code !== 0) {
    // Git's messages name the file, with most control characters as "?".
    for (const path of files) {
      const name = shown(path).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "?");
      const texts = [`error: ${name}: `, `error: patch failed: ${name}:`, `'${name}'`];
      if (texts.some((text) => applied.errors.includes(text))) conflicts.add(path);
    }
    if (conflicts.size === 0) return { conflicts: [applied.errors.trim() || "Git stopped"] };
    return { conflicts: [...conflicts].sort(byPath).map(shown) };
  }

  const written = new Map(files.map((path) => [path, look(made, path)]).filter(([, stat]) => stat && !stat.isDirectory()));
  const writes = [...written.keys()];
  const deletes = new Set(files.filter((path) => before.has(path) && !written.has(path)));

  // Git does not look for these: a folder to be replaced that still holds something, and folders
  // that cannot be written.
  const usable = new Map();
  const canChange = (folder) => {
    if (!usable.has(folder)) {
      let fine = look(project, folder).dev === root.dev;
      try {
        fs.accessSync(folder === "" ? project : pathIn(project, folder), fs.constants.W_OK | fs.constants.X_OK);
      } catch {
        fine = false;
      }
      usable.set(folder, fine);
    }
    return usable.get(folder);
  };
  const replaced = []; // folders that make way for a file
  const canClear = (folder, top) => {
    replaced.push(folder);
    if (!canChange(folder)) return false;
    const names = fs.readdirSync(pathIn(project, folder), { encoding: "latin1" });
    if (names.length === 0) return top;
    return names.every((name) => {
      const path = `${folder}/${name}`;
      return look(project, path)?.isDirectory() ? canClear(path, false) : deletes.has(path);
    });
  };
  for (const path of [...writes, ...deletes]) {
    if (conflicts.has(path)) continue;
    const folder = parents(path).findLast((parent) => isFolder(project, parent, folders)) ?? "";
    if (!canChange("") || !canChange(folder)) conflicts.add(path);
    else if (written.has(path) && !before.has(path) && isFolder(project, path) && !canClear(path, true)) conflicts.add(path);
  }
  return { conflicts: [...conflicts].sort(byPath).map(shown), written, writes, deletes: [...deletes], before, replaced };
}

// Two paths, or folders in them, that differ only in case. Git may know one folder of the project
// under two spellings, which does no harm.
function sameButForCase(project, files) {
  const seen = new Map();
  for (const path of files.flatMap((file) => [...parents(file), file])) {
    const other = seen.get(path.toLowerCase());
    const isOneFolder = () => isFolder(project, path) && isFolder(project, other) && look(project, path).ino === look(project, other).ino;
    if (other !== undefined && other !== path && !isOneFolder()) return [other, path];
    seen.set(path.toLowerCase(), path);
  }
}

// As Windows drives do. Tells by finding something in the project under another name.
function ignoresCase(project) {
  return fs.readdirSync(project, { encoding: "latin1" }).some((name) => {
    const swapped = name.replace(/[a-z]/gi, (letter) => (letter < "a" ? letter.toLowerCase() : letter.toUpperCase()));
    return swapped !== name && look(project, swapped)?.ino === look(project, name)?.ino;
  });
}

// Never follows a link and never waits for a pipe.
function copyFile(from, to) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return false;
    fs.writeFileSync(to, fs.readFileSync(fd), { flag: "wx", mode: stat.mode & 0o100 ? 0o755 : 0o644 });
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

// A project can bring a .pi-apply of its own, but cannot know the number that its copy of the
// folder gets on this disk. So a list with the right number was made here.
const folderNumber = (work) => [statOf(work).ino, statOf(work).birthtimeNs].join(" ");

// What the patch added and is still there. Undefined if the list was not made here.
function readAdded(project, work) {
  try {
    const list = join(work, "added");
    if (!statOf(list).isFile()) return;
    const { number, files, folders } = JSON.parse(fs.readFileSync(list, "utf8"));
    if (number !== folderNumber(work)) return;
    const lines = [];
    const different = [];
    for (const { path, id } of files) {
      const here = look(project, path);
      if (!here || here.isDirectory()) continue; // not put in place yet
      (identity(here) === id ? lines : different).push(`  ${JSON.stringify(shown(path))}`);
    }
    // Folders last, the deepest first, so that each is empty when its turn comes.
    for (const path of folders.toReversed()) {
      if (isFolder(project, path)) lines.push(`  ${JSON.stringify(`${shown(path)}/`)}, a folder, if it is empty then`);
    }
    return { lines, different };
  } catch {} // no list, or an odd one
}

function listSaved(work) {
  const lines = [];
  const visit = (below) => {
    for (const name of fs.readdirSync(pathIn(join(work, "old"), below), { encoding: "latin1" })) {
      const path = below + name;
      if (look(join(work, "old"), path)?.isDirectory()) visit(`${path}/`);
      else lines.push(`  ${JSON.stringify(shown(`${workName}/old/${path}`))} belongs at ${JSON.stringify(shown(path))}`);
    }
  };
  if (statOf(join(work, "old"))?.isDirectory()) visit("");
  return lines;
}

// Undefined if there is no .pi-apply, which is the only state a patch may start from. Otherwise what
// to tell. Only looks, and through no link. Names are quoted: a project could have put them there.
export function leftover(project) {
  const work = join(project, workName);
  if (!statOf(work)) return;
  const story = [];
  const tell = (heading, lines, place) => {
    if (lines.length > 0) story.push(heading, ...lines.slice(0, 100));
    if (lines.length > 100) story.push(`  and ${lines.length - 100} more, see ${workName}/${place}`);
  };
  if (!statOf(work).isDirectory()) story.push("It is not a folder, so Pi did not make it.");
  else if (statOf(join(work, "replaced"))) story.push("The earlier patch went in completely. The folder only holds versions that it replaced.");
  else {
    const added = readAdded(project, work);
    const saved = listSaved(work);
    if (added) {
      tell("Added by the patch, delete these to go back:", added.lines, "added");
      tell("At a place where the patch adds a file, but different from it. Probably yours, keep it.", added.different, "added");
    } else story.push(`There is no list, made here, of what a patch added. The folder may have come with the project.`);
    tell("Moved aside for the patch. In the project there is now the version from the patch, or nothing, or something newer:", saved, "old");
    if (saved.length === 0) story.push(`There are no saved files in ${workName}/old.`);
  }
  return `No patch can go in, because ${work} exists. An earlier one was probably interrupted. Nothing was changed now.
${story.join("\n")}
What the owner can do: look at each file, go through these lists from top to bottom for what they want back, then delete ${workName}. After that, patches can go in again.
An agent must ask the owner first, and not move, restore or delete any of this by itself.`;
}

// --- Swapping: from here on, only in the sandbox ---

// The kernel ends this lock when the process ends, however that happens. It counts for every
// session and sandbox on this computer. flock locks the folder we opened, so it stays locked after
// flock has ended, until we close it, which we never do.
function lock(project) {
  const fd = fs.openSync(project, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const { status, error, stderr } = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  if (error?.code === "ENOENT") throw new Error("The program flock is missing. It keeps two patches from going in at once. Install it with: sudo apt install util-linux");
  if (error) throw error;
  if (status === 1) throw new Error("Another patch is going into this project right now. Try again when it is done");
  if (status !== 0) throw new Error(`Could not lock the project: ${stderr}`);
}

// Into the project. Never overwrites: a link fails if the target exists. Not all disks have links.
// Out of the project, use a plain rename: if an editor puts a newer file there in between, that one
// moves too, and its identity shows it. Two steps would delete it.
function moveIn(from, to) {
  try {
    fs.linkSync(from, to);
  } catch (error) {
    if (error.code === "EEXIST" || statOf(to)) throw error;
    fs.renameSync(from, to);
    return;
  }
  fs.unlinkSync(from);
}

function attempt(action) {
  try {
    action();
  } catch {}
}

// Not through a link.
function setFolderMode(project, path, mode) {
  if (!isFolder(project, path)) return;
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(pathIn(project, path), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

// Everything swap() and undo() need to know, and room in old/ for what will be moved there.
function prepare(project, work, { written, writes, before, deletes, replaced }) {
  const all = (paths) => [...new Set(paths.flatMap(parents))].sort(byPath);
  const needed = all(writes);
  const folders = new Map();
  const exists = (path) => isFolder(project, path, folders);
  const makeOnce = new Set();
  const newFolders = needed.filter((folder) => !exists(folder));
  const emptied = [...new Set([...all(deletes), ...replaced])].filter((folder) => !needed.includes(folder)).sort(byPath);
  const saved = join(work, "old");
  fs.mkdirSync(saved);
  for (const path of before.keys()) makeParents(saved, path, makeOnce);
  const withIds = writes.map((path) => ({ path, id: identity(written.get(path)) }));
  const added = { number: folderNumber(work), files: withIds.filter(({ path }) => !before.has(path)), folders: newFolders };
  fs.writeFileSync(join(work, "added"), JSON.stringify(added, null, 1));
  return {
    made: join(work, "new"),
    saved,
    writes: withIds,
    moved: [...before].map(([path, stat]) => ({ path, id: identity(stat) })),
    newFolders,
    emptied: emptied.map((path) => ({ path, mode: Number(look(project, path).mode & 0o7777n) })),
  };
}

function swap(project, { made, saved, writes, moved, newFolders, emptied }) {
  for (const { path } of moved) fs.renameSync(pathIn(project, path), pathIn(saved, path));
  // Like Git, drop folders that are now empty. If one is not, a file that needs its place says so.
  for (const { path } of emptied.toReversed()) attempt(() => fs.rmdirSync(pathIn(project, path)));
  for (const path of newFolders) fs.mkdirSync(pathIn(project, path));
  for (const { path } of writes) moveIn(pathIn(made, path), pathIn(project, path));
  forceToDisk(project);
  for (const { path, id } of moved) {
    if (identity(look(saved, path)) !== id) throw new Error(`${shown(path)} was changed at the same moment`);
  }
}

// Puts back all it can. Returns the paths where something is in the way, with the reason.
function undo(project, { made, saved, writes, moved, newFolders, emptied }) {
  const clashes = new Map();
  const step = (path, action) => {
    try {
      action();
    } catch (error) {
      if (!clashes.has(path)) clashes.set(path, error.message);
    }
  };
  for (const { path, id } of writes) {
    step(path, () => {
      const here = look(project, path);
      const there = look(made, path);
      if (!here || (there && there.ino !== here.ino)) return; // not put in place yet
      if (there) fs.unlinkSync(pathIn(made, path));
      fs.renameSync(pathIn(project, path), pathIn(made, path));
      if (identity(look(made, path)) === id) return;
      moveIn(pathIn(made, path), pathIn(project, path));
      throw new Error("it was changed at the same moment");
    });
  }
  for (const path of newFolders.toReversed()) attempt(() => fs.rmdirSync(pathIn(project, path)));
  for (const { path, mode } of emptied) {
    step(path, () => {
      if (look(project, path)) return;
      fs.mkdirSync(pathIn(project, path));
      setFolderMode(project, path, mode);
    });
  }
  for (const { path } of moved) {
    step(path, () => {
      if (look(saved, path)) moveIn(pathIn(saved, path), pathIn(project, path));
    });
  }
  return clashes;
}

// Everything on the same disk, in one go. On a Windows drive that does not reach the disk, so there
// the given files are forced one by one.
function forceToDisk(folder, files = []) {
  if (fs.statfsSync(folder).type === windowsDrive) {
    for (const path of files) {
      const fd = fs.openSync(pathIn(folder, path), "r+");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return;
  }
  const { status, error, stderr } = spawnSync("sync", ["-f", folder], { encoding: "utf8" });
  if (error || status !== 0) throw new Error(`Could not force the files to disk: ${error?.message ?? stderr.trim()}`);
}

function runGit(args, cwd) {
  const path = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const env = { ...gitSettings, PATH: path, HOME: "/nonexistent" };
  const { status, stdout, stderr, error } = spawnSync("git", args, { cwd, env, encoding: "latin1", maxBuffer: 2 ** 30 });
  if (error) throw error;
  return { code: status, output: stdout, errors: Buffer.from(stderr, "latin1").toString("utf8") };
}

async function main(patch) {
  const project = fs.realpathSync(process.cwd());
  const work = join(project, workName);
  // Being asked to stop must not cut the swap in two. It is short.
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (stopped = true));

  const unchanged = (error) => new Error(`${error.message}. Nothing was changed.`);
  try {
    lock(project);
    if (fs.statSync(patch).size === 0) return console.log("The patch is empty.");
  } catch (error) {
    throw unchanged(error);
  }
  const inTheWay = leftover(project);
  if (inTheWay) throw new Error(inTheWay);

  // From here on, .pi-apply is ours, and we hold the lock.
  const cleanUp = () => fs.rmSync(work, { recursive: true, force: true });
  const giveUp = (error) => {
    attempt(cleanUp);
    return new Error(`${unchanged(error).message}${statOf(work) ? ` But ${work} could not be deleted. It holds none of your files.` : ""}`);
  };
  let changes;
  let steps;
  try {
    fs.mkdirSync(work, { mode: 0o700 });
    fs.writeFileSync(join(work, ".gitignore"), "# Made by Pi while it applies a patch.\n*\n");
    changes = await plan({ project, patch, work, git: runGit });
    if (changes.conflicts.length > 0) throw new Error(`The patch does not fit: ${changes.conflicts.join(", ")}`);
    // Before a file may become read-only.
    forceToDisk(join(work, "new"), changes.writes.filter((path) => changes.written.get(path).isFile()));
    keepModes(join(work, "new"), changes);
    steps = prepare(project, work, changes);
    await nextTurn(); // lets a signal that came in be seen
    if (stopped) throw new Error("Stopped");
  } catch (error) {
    throw giveUp(error);
  }

  try {
    swap(project, steps);
    fs.renameSync(steps.saved, join(work, "replaced"));
  } catch (error) {
    const clashes = undo(project, steps);
    if (clashes.size === 0) throw giveUp(error);
    const list = [...clashes].map(([path, reason]) => `  ${JSON.stringify(shown(path))}: ${reason}`);
    throw new Error(`${error.message}. The patch was undone, except for:
${list.join("\n")}
Their other versions are in ${work}, in old/ and new/. Ask the owner what to keep, and do not delete ${work} without them.`);
  }
  const counts = `${changes.writes.length} written, ${changes.deletes.length} deleted`;
  attempt(cleanUp);
  console.log(`Applied: ${counts}.${statOf(work) ? ` ${work} could not be deleted. The owner can do that.` : ""}`);
}

// A changed file keeps its permissions. Only the executable bit follows the patch.
function keepModes(made, { written, before }) {
  for (const [path, now] of written) {
    const old = before.get(path);
    if (!old?.isFile() || !now.isFile()) continue;
    let mode = Number(old.mode & 0o7777n);
    if (isExecutable(old) !== isExecutable(now)) mode = (mode & ~0o111) | (isExecutable(now) ? (mode & 0o444) >> 2 : 0);
    if (mode === Number(now.mode & 0o7777n)) continue;
    attempt(() => fs.chmodSync(pathIn(made, path), mode));
    written.set(path, look(made, path));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
