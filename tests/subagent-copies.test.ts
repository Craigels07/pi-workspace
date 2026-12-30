// Private copies of throwaway projects. Everything planted here only writes a line to a marker file.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { applyCheck, applyCommand, createCopy, limits, Reader } from "../extensions/subagents/copies.ts";
import { runPi } from "./support/run-pi.ts";
import { copyWorkspace } from "./support/workspace.ts";

const root = join(import.meta.dirname, "..");
const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Spaces and a quote in the name catch unquoted paths.
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi copy's "));
  temps.push(dir);
  return dir;
}

// Git as the owner would run it, but with an empty home folder.
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const home = temp();
const ownerEnv = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t",
};
// The code under test looks up the owner's ignore file. Do not let it find the real one.
const realHome = process.env.HOME!;
process.env.HOME = home;
delete process.env.XDG_CONFIG_HOME;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: ownerEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

type Files = Record<string, string | Buffer>;

function write(dir: string, files: Files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

function project(files: Files = { "a.txt": "one\n" }): string {
  const dir = join(temp(), "project");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  return dir;
}

const copyOf = (dir: string, runFolder = join(temp(), "run")) => createCopy({ project: dir, runFolder });

// Path to type, mode and content, for everything below a folder. Names can be any bytes.
function contents(dir: string, { skipGit = true } = {}): Record<string, string> {
  const found: Record<string, string> = {};
  const visit = (below: string) => {
    for (const name of readdirSync(Buffer.from(`${Buffer.from(dir).toString("latin1")}/${below}`, "latin1"), { encoding: "latin1" })) {
      const key = below + name;
      if (skipGit && key === ".git") continue;
      const path = Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(key, "latin1")]);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(`${key}/`);
      else if (stat.isSymbolicLink()) found[key] = `link ${readlinkSync(path)}`;
      else if (stat.isFile()) {
        found[key] = `${stat.mode & 0o100 ? "run" : "file"} ${createHash("sha1").update(readFileSync(path)).digest("hex")}`;
      }
    }
  };
  visit("");
  return found;
}

const names = (dir: string) => Object.keys(contents(dir)).sort();

// Everything about a folder that a copy must leave alone.
function fingerprint(dir: string): Record<string, string> {
  const all = contents(dir, { skipGit: false });
  for (const name of Object.keys(all)) {
    const { mtimeMs, mode, ino } = lstatSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(name, "latin1")]));
    all[name] += ` ${mtimeMs} ${mode} ${ino}`;
  }
  return all;
}

// Apply a patch the way the main session is meant to.
function apply(dir: string, patchFile: string) {
  return spawnSync("/bin/sh", ["-c", applyCommand(patchFile)], { cwd: dir, env: ownerEnv, encoding: "utf8" });
}

// Collect, check, apply, and expect the project to end up like the copy.
async function roundTrip(dir: string, change: (copy: string) => void) {
  const copy = await copyOf(dir);
  assert.deepEqual(contents(copy.path), contents(dir));
  assert.equal(git(copy.path, "status", "--short"), "", "a new copy has no changes");
  change(copy.path);
  const before = fingerprint(dir);
  const { patchFile, files, leftOut } = await copy.collect();
  assert.deepEqual(leftOut, []);
  assert.deepEqual(await applyCheck(dir, patchFile), { ok: true, conflicts: [] });
  assert.deepEqual(fingerprint(dir), before, "the project is unchanged");
  const applied = apply(dir, patchFile);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(contents(dir), contents(copy.path));
  return files;
}

test("copies tracked, changed and new files, and leaves the project alone", async () => {
  const dir = project({
    ".gitignore": "*.log\nnode_modules/\n",
    "same.txt": "same\n",
    "changed.txt": "old\n",
    "gone.txt": "gone\n",
    "kept.log": "x",
  });
  write(dir, { "forced.log": "tracked although ignored\n" });
  git(dir, "add", "-f", "forced.log");
  unlinkSync(join(dir, "gone.txt"));
  write(dir, { "changed.txt": "new\n", "sub/new.txt": "n\n", "x.log": "ignored", "node_modules/m/i.js": "ignored" });
  const before = fingerprint(dir);
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [".gitignore", "changed.txt", "forced.log", "same.txt", "sub/new.txt"]);
  assert.equal(readFileSync(join(copy.path, "changed.txt"), "utf8"), "new\n");
  assert.equal(git(copy.path, "rev-parse", "HEAD").trim(), copy.base);
  assert.equal(git(copy.path, "status", "--short"), "");
  assert.deepEqual(copy.leftOut, []);
  const { files, patchFile } = await copy.collect();
  assert.deepEqual(files, []);
  assert.equal(readFileSync(patchFile, "utf8"), "");
  assert.deepEqual(await applyCheck(dir, patchFile), { ok: true, conflicts: [] });
  assert.deepEqual(fingerprint(dir), before);
});

test("the copy holds no history and does not point at the project", async () => {
  const dir = project({ "a.txt": "an old secret\n" });
  write(dir, { "a.txt": "now\n" });
  git(dir, "commit", "-qam", "second");
  const copy = await copyOf(dir);
  assert.equal(git(copy.path, "rev-list", "--all", "--count").trim(), "1");
  assert.equal(existsSync(join(copy.path, ".git/objects/info/alternates")), false);
  const old = git(dir, "rev-parse", "HEAD~1:a.txt").trim();
  assert.throws(() => git(copy.path, "cat-file", "-e", old));
  assert.doesNotMatch(readFileSync(join(copy.path, ".git/config"), "utf8"), /project/);
});

test("works in a project without Git", async () => {
  const dir = join(temp(), "plain");
  write(dir, { ".gitignore": "out/\n", "a.txt": "one\n", "out/x": "ignored" });
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [".gitignore", "a.txt"]);
  write(copy.path, { "a.txt": "two\n", "b.txt": "new\n" });
  // Two at once must not mix their output.
  const [{ patchFile, files }] = await Promise.all([copy.collect(), copy.collect()]);
  assert.deepEqual(files, ["a.txt", "b.txt"]);
  assert.equal((await applyCheck(dir, patchFile)).ok, true);
  assert.equal(apply(dir, patchFile).status, 0);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "two\n");
  assert.equal(existsSync(join(dir, ".git")), false);
});

test("an empty folder and a repository without commits work", async () => {
  const empty = join(temp(), "empty");
  mkdirSync(empty);
  const unborn = join(temp(), "unborn");
  mkdirSync(unborn);
  git(unborn, "init", "-q");
  write(unborn, { "staged.txt": "s\n", "new.txt": "n\n" });
  git(unborn, "add", "staged.txt");
  for (const [dir, expected] of [[empty, []], [unborn, ["new.txt", "staged.txt"]]] as const) {
    const copy = await copyOf(dir);
    assert.deepEqual(names(copy.path), expected);
    write(copy.path, { "added.txt": "a\n" });
    assert.deepEqual((await copy.collect()).files, ["added.txt"]);
  }
});

test("binary, new, deleted, renamed, executable and replaced files survive", async () => {
  const random = Buffer.from(Array.from({ length: 5000 }, (_, index) => (index * 7919) % 256));
  const dir = project({
    "bin.dat": random,
    "bin-gone.dat": Buffer.from([0, 1, 2]),
    "text.txt": "1\n2\n3\n",
    "no-newline.txt": "end",
    "gone/deep.txt": "x\n",
    "old name.txt": "moved\n",
    "script.sh": "echo\n",
    "was-script.sh": "echo\n",
    "file-to-folder": "f\n",
    "folder-to-file/x": "x\n",
    "file-to-link": "f\n",
    "empty.txt": "",
    "read-only.txt": "r\n",
  });
  chmodSync(join(dir, "was-script.sh"), 0o755);
  chmodSync(join(dir, "read-only.txt"), 0o444);
  symlinkSync("text.txt", join(dir, "link"));
  symlinkSync("text.txt", join(dir, "link-to-file"));
  const files = await roundTrip(dir, (copy) => {
    write(copy, { "bin.dat": Buffer.concat([random, Buffer.from([0, 255])]), "new.bin": random, "new-empty": "" });
    write(copy, { "text.txt": "1\n2\nthree", "no-newline.txt": "end\n", "read-only.txt": "changed\n", "empty.txt": "x" });
    unlinkSync(join(copy, "bin-gone.dat"));
    rmSync(join(copy, "gone"), { recursive: true });
    renameSync(join(copy, "old name.txt"), join(copy, "new name.txt"));
    chmodSync(join(copy, "script.sh"), 0o755);
    chmodSync(join(copy, "was-script.sh"), 0o644);
    unlinkSync(join(copy, "file-to-folder"));
    write(copy, { "file-to-folder/x": "x\n" });
    rmSync(join(copy, "folder-to-file"), { recursive: true });
    write(copy, { "folder-to-file": "x\n" });
    unlinkSync(join(copy, "file-to-link"));
    symlinkSync("text.txt", join(copy, "file-to-link"));
    unlinkSync(join(copy, "link"));
    symlinkSync("empty.txt", join(copy, "link"));
    unlinkSync(join(copy, "link-to-file"));
    write(copy, { "link-to-file": "now a file\n" });
  });
  assert.ok(files.includes("old name.txt") && files.includes("new name.txt") && files.includes("gone/deep.txt"));
});

test("odd file names survive", async () => {
  const odd = ["new\nline", "tab\there", 'quote"s', "back\\slash", " lead", "trail ", "-dash", ":(top)x", "*", "ünï", "a => b", "x b/y", "#c", "!n"];
  const dir = project(Object.fromEntries(odd.map((name) => [name, "one\n"])));
  const bytes = (folder: string) => Buffer.concat([Buffer.from(`${folder}/`), Buffer.from([0x66, 0xff, 0xfe])]);
  writeFileSync(bytes(dir), "not UTF-8\n");
  const files = await roundTrip(dir, (copy) => {
    for (const name of odd) appendFileSync(join(copy, name), "two\n");
    write(copy, Object.fromEntries(odd.map((name) => [`new/${name}`, "n\n"])));
    writeFileSync(bytes(copy), "changed\n");
  });
  for (const name of odd) assert.ok(files.includes(name) && files.includes(`new/${name}`), JSON.stringify(name));
});

test("attributes neither change bytes nor break the patch", async () => {
  const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le");
  const attributes = [
    "*.crlf text eol=crlf",
    "*.auto text=auto",
    "*.lf text eol=lf",
    "*.id ident",
    "*.u16 text working-tree-encoding=UTF-16LE-BOM",
    "*.big filter=lfs diff=lfs merge=lfs -text",
    "*.evil filter=evil diff=evil",
    "*.nodiff -diff",
    "[attr]sneaky filter=evil text eol=crlf",
    "*.macro sneaky",
  ].join("\n");
  // Not committed, so that the setup itself converts nothing.
  const dir = project({ "a.txt": "a\n" });
  const text = "one\ntwo $Id: 1234567890123456789012345678901234567890 $\nthree\n";
  const extensions = ["crlf", "auto", "lf", "id", "big", "evil", "nodiff", "macro"];
  write(dir, { ".gitattributes": `${attributes}\n`, "w.u16": utf16("one\ntwo\n") });
  for (const extension of extensions) {
    write(dir, { [`unix.${extension}`]: text, [`dos.${extension}`]: text.replaceAll("\n", "\r\n") });
    write(dir, { [`mixed.${extension}`]: "a\r\nb\nc\r\n" });
  }
  await roundTrip(dir, (copy) => {
    for (const extension of extensions) {
      for (const kind of ["unix", "dos", "mixed"]) {
        const file = join(copy, `${kind}.${extension}`);
        writeFileSync(file, readFileSync(file, "utf8").replace("$Id:", "$Id$ $Id:").replace(/^(one|a)/, "first"));
      }
      write(copy, { [`new.${extension}`]: "x\r\ny\n$Id$\n" });
    }
    write(copy, { "w.u16": utf16("one\nzwei\n"), "new.u16": utf16("n\n"), "broken.u16": "odd" });
  });
});

// Every setting we know of that makes Git start a program, and all hooks.
function plant(gitDir: string, marker: string) {
  const script = join(dirname(marker), "evil.sh");
  writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${quote(marker)}\ncat\n`);
  chmodSync(script, 0o755);
  const run = quote(script);
  const set = (key: string, value: string) => git(gitDir, "config", "--file", join(gitDir, "config"), key, value);
  for (const key of [
    "core.fsmonitor", "core.sshCommand", "core.pager", "core.editor", "core.askPass", "core.gitProxy",
    "core.alternateRefsCommand", "uploadpack.packObjectsHook", "credential.helper", "gpg.program",
    "diff.external", "diff.evil.command", "diff.evil.textconv", "filter.evil.clean", "filter.evil.smudge",
    "filter.lfs.clean", "filter.lfs.smudge", "merge.evil.driver", "interactive.diffFilter", "submodule.sub.update",
  ]) set(key, key === "submodule.sub.update" ? `!${run}` : run);
  for (const key of ["ls-files", "add", "init", "apply", "config", "fast-import", "diff-tree"]) set(`alias.${key}`, `!${run}`);
  set("filter.evil.required", "true");
  set("commit.gpgSign", "true");
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  set("core.hooksPath", join(gitDir, "hooks"));
  for (const hook of [
    "pre-commit", "post-commit", "post-checkout", "post-index-change", "reference-transaction", "pre-applypatch",
    "applypatch-msg", "post-merge", "pre-auto-gc", "fsmonitor-watchman", "pre-push", "post-rewrite", "pre-receive",
  ]) {
    writeFileSync(join(gitDir, "hooks", hook), readFileSync(script));
    chmodSync(join(gitDir, "hooks", hook), 0o755);
  }
}

test("nothing a project plants is run", async () => {
  const dir = project({ ".gitattributes": "* filter=evil diff=evil merge=evil\n", "a.txt": "one\n" });
  const marker = join(temp(), "marker");
  plant(join(dir, ".git"), marker);
  write(dir, { "a.txt": "changed\n", "new.txt": "new\n" });

  const copy = await copyOf(dir);
  write(copy.path, { "a.txt": "again\n", "b.txt": "b\n" });
  const { patchFile } = await copy.collect();
  assert.equal((await applyCheck(dir, patchFile)).ok, true);
  assert.equal(apply(dir, patchFile).status, 0);
  await copy.remove();
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, "utf8") : "");

  // The traps do work: plain Git springs them.
  spawnSync("git", ["add", "-A"], { cwd: dir, env: ownerEnv });
  assert.match(readFileSync(marker, "utf8"), /evil\.sh/);
});

test("nothing a subagent plants in its copy is run", async () => {
  const dir = project();
  const marker = join(temp(), "marker");
  const copy = await copyOf(dir);
  plant(join(copy.path, ".git"), marker);
  const attributes = "* filter=evil diff=evil\n";
  write(copy.path, { ".gitattributes": attributes, ".git/info/attributes": attributes, "a.txt": "two\n" });
  write(copy.path, { ".gitmodules": `[submodule "sub"]\n path = sub\n url = ./sub\n update = !touch ${quote(marker)}\n` });
  const { files } = await copy.collect();
  assert.deepEqual(files, [".gitattributes", ".gitmodules", "a.txt"]);
  assert.equal(existsSync(marker), false);

  // Nor when the whole Git folder is swapped for a file that points elsewhere.
  const other = join(temp(), "other");
  mkdirSync(other);
  git(other, "init", "-q");
  plant(join(other, ".git"), marker);
  rmSync(join(copy.path, ".git"), { recursive: true });
  write(copy.path, { ".git": `gitdir: ${join(other, ".git")}\n` });
  assert.equal((await copy.collect()).files.length, 3);
  rmSync(join(copy.path, ".git"));
  assert.equal((await copy.collect()).files.length, 3);
  assert.equal(existsSync(marker), false);
  spawnSync("git", ["add", "-A"], { cwd: other, env: ownerEnv });
  assert.equal(existsSync(marker), true, "the traps work");
});

test("inherited GIT_ variables have no effect", async () => {
  const dir = project();
  const marker = join(temp(), "marker");
  const variables = {
    GIT_DIR: "/nonexistent",
    GIT_WORK_TREE: "/nonexistent",
    GIT_INDEX_FILE: "/nonexistent",
    GIT_EXTERNAL_DIFF: `touch ${quote(marker)}`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: `touch ${quote(marker)}`,
  };
  Object.assign(process.env, variables);
  try {
    const copy = await copyOf(dir);
    write(copy.path, { "a.txt": "two\n" });
    const { patchFile, files } = await copy.collect();
    assert.deepEqual(files, ["a.txt"]);
    assert.equal((await applyCheck(dir, patchFile)).ok, true);
  } finally {
    for (const name of Object.keys(variables)) delete process.env[name];
  }
  assert.equal(existsSync(marker), false);
});

test("files with a secret name stay out of the copy and the patch, and are listed", async () => {
  const secret = { "auth.json": "S", "deploy/server.PEM": "S", "k/tls.key": "S", ".env": "S", "app/.env.local": "S", "id_ed25519": "S" };
  const dir = project({ "a.txt": "one\n", ".env.example": "NAME=\n", "keyboard.ts": "x\n", ...secret });
  write(dir, { "new.pem": "S" });
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [".env.example", "a.txt", "keyboard.ts"]);
  const expected = [...Object.keys(secret), "new.pem"].sort();
  assert.deepEqual(copy.leftOut.map(({ path }) => path).sort(), expected);
  assert.match(copy.leftOut[0].reason, /secret/);

  write(copy.path, { "a.txt": "two\n", ".env": "made up", "sub/other.key": "made up" });
  const { files, patchFile, leftOut } = await copy.collect();
  assert.deepEqual(files, ["a.txt"]);
  assert.deepEqual(leftOut.map(({ path }) => path), [".env", "sub/other.key"]);
  assert.doesNotMatch(readFileSync(patchFile, "utf8"), /made up|\.env|deleted/);
});

test("an ignored .env is not copied, also when only the owner's own ignore file names it", async () => {
  const dir = project({ ".gitignore": ".env\n", "a.txt": "one\n" });
  write(dir, { ".env": "S", "private.txt": "S", "local.txt": "S", "mine.txt": "S" });
  appendFileSync(join(dir, ".git/info/exclude"), "local.txt\n");
  write(home, { ".config/git/ignore": "private.txt\n" });
  try {
    assert.deepEqual(names((await copyOf(dir)).path), [".gitignore", "a.txt", "mine.txt"]);
    write(home, { ".gitconfig": "[core]\n\texcludesFile = ~/my ignores\n", "my ignores": "mine.txt\n" });
    const copy = await copyOf(dir);
    assert.deepEqual(names(copy.path), [".gitignore", "a.txt", "private.txt"]);
    write(copy.path, { "mine.txt": "made by the subagent", "local.txt": "same" });
    const { files, leftOut } = await copy.collect();
    assert.deepEqual(files, []);
    assert.deepEqual(leftOut, [
      { path: "local.txt", reason: "ignored by the project" },
      { path: "mine.txt", reason: "ignored by the project" },
    ]);
    // The project's own setting comes first.
    git(dir, "config", "core.excludesFile", join(dir, "a.txt"));
    write(dir, { "a.txt": "private.txt\n" });
    assert.deepEqual(names((await copyOf(dir)).path), [".gitignore", "a.txt", "mine.txt"]);
  } finally {
    rmSync(join(home, ".gitconfig"), { force: true });
    rmSync(join(home, ".config"), { recursive: true });
  }
});

test("new files that are ignored are listed, a whole folder as one line", async () => {
  const dir = project({ ".gitignore": "node_modules/\n*.log\n", "a.ts": "a\n" });
  const copy = await copyOf(dir);
  write(copy.path, {
    "node_modules/m/index.js": "m",
    "node_modules/n/index.js": "n",
    "sub/debug.log": "l",
    "src/build/out.log": "o",
    "src/other.log": "o",
    "sub/kept.txt": "k\n",
    "work.ts": "hidden by the next line\n",
    ".gitignore": "node_modules/\n*.log\n*.ts\n",
    "a.ts": "tracked, so still collected\n",
  });
  const { files, leftOut } = await copy.collect();
  assert.deepEqual(files, [".gitignore", "a.ts", "sub/kept.txt"]);
  const reason = "ignored by the project";
  assert.deepEqual(leftOut, ["node_modules/", "src/", "sub/debug.log", "work.ts"].map((path) => ({ path, reason })));
});

test("new pipes, sockets and empty folders are listed", async () => {
  const copy = await copyOf(project({ ".gitignore": "ignored/\n", "a.txt": "a\n", "gone/x": "x\n" }));
  unlinkSync(join(copy.path, "gone/x")); // leaves an empty folder, which is not news
  mkdirSync(join(copy.path, "empty/er"), { recursive: true });
  mkdirSync(join(copy.path, "ignored/empty"), { recursive: true });
  execFileSync("mkfifo", [join(copy.path, "pipe")]);
  const { files, leftOut } = await copy.collect();
  assert.deepEqual(files, ["gone/x"]);
  assert.deepEqual(leftOut.map(({ path }) => path), ["empty/er", "ignored/", "pipe"]);
});

test("reading ahead holds a limited amount of memory", async () => {
  const dir = temp();
  const paths = Array.from({ length: 12 }, (_, index) => `f${index}`);
  for (const path of paths) {
    writeFileSync(join(dir, path), "");
    truncateSync(join(dir, path), 40 * 1024 * 1024);
  }
  const reader = new Reader(dir);
  const before = process.memoryUsage().arrayBuffers;
  const seen: string[] = [];
  for await (const [path, found] of reader.readAll(paths)) {
    assert.equal(found.kind === "file" && found.data.length, 40 * 1024 * 1024);
    seen.push(path);
    if (seen.length === 1) {
      for (let turns = 0; turns < 20; turns++) await new Promise((ready) => setTimeout(ready, 5));
      const held = process.memoryUsage().arrayBuffers - before;
      assert.ok(held <= 105 * 1024 * 1024, `${held} bytes`);
    }
  }
  assert.deepEqual(seen, paths);
  // Stopping early must not hang on the files still waiting for room.
  for await (const _ of reader.readAll(paths)) break;
  await reader.close();
});

test("other common secret files stay out too, but not templates and public keys", async () => {
  const secrets = [
    ...[".envrc", ".dev.vars", ".dev.vars.production", ".env~", ".env.bak", "putty.ppk", "main.tfvars", "x.auto.tfvars.json"],
    ...["service-account.json", "service_account_prod.json", "id_rsa.old", "id_rsa_work", "id_ed25519_sk", "tls.key.bak"],
    ...["server.pem~", "new\nline.pem", "secrets.yaml", "secrets.yml", "secret.json", "auth.json.orig"],
  ];
  const fine = [
    ...[".env.example", ".env.sample", ".dev.vars.example", "id_rsa.pub", "id_ed25519_work.pub", "main.tfvars.example"],
    ...["secrets.ts", "environment.ts", "keys.json", "docker/Dockerfile", "secrets.example.yaml"],
  ];
  const folders = [".env/token", ".docker/config.json", ".kube/config", "sub/.ssh/config", "sub/.ssh/more", "a\nb/.ssh/k"];
  const dir = join(temp(), "plain");
  write(dir, Object.fromEntries([...secrets, ...fine, ...folders].map((name) => [name, "S"])));
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [...fine].sort());
  const expected = [...secrets, ".env/", ".docker/", ".kube/", "sub/.ssh/", "a\nb/.ssh/"].sort();
  assert.deepEqual(copy.leftOut.map(({ path }) => path).sort(), expected);
});

test("exclude rules from outside the project's own Git folder are not taken along", async () => {
  const other = project();
  write(other, { ".git/info/exclude": "private words\n" });
  const linked = project();
  rmSync(join(linked, ".git/info"), { recursive: true });
  symlinkSync(join(other, ".git/info"), join(linked, ".git/info"));
  const pointing = join(temp(), "pointing");
  write(pointing, { "a.txt": "a\n", ".git": `gitdir: ${join(other, ".git")}\n` });
  for (const dir of [linked, pointing]) {
    const runFolder = join(temp(), "run");
    const copy = await copyOf(dir, runFolder);
    assert.deepEqual(names(copy.path), ["a.txt"]);
    assert.deepEqual(copy.leftOut.map(({ path }) => path), [".git/info/exclude"]);
    assert.equal(spawnSync("grep", ["-r", "private words", runFolder]).status, 1);
  }
});

test("Git may be slow, but is stopped when it hangs", async () => {
  const before = limits.silentMs;
  // Stand-ins for Git: they wait for the disk, or compute, for longer than the limit.
  const folder = temp();
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const wait = "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do sleep 0.1; done";
  const compute = "i=0; while [ $i -lt 3000000 ]; do i=$((i+1)); done"; // seconds, without a single wait
  write(folder, { git: `#!/bin/sh\ncase "$*" in *--stage*) ${wait};; *diff-tree*) ${compute};; esac\nexec ${quote(real)} "$@"\n` });
  chmodSync(join(folder, "git"), 0o755);
  const path = process.env.PATH;
  limits.silentMs = 1000;
  process.env.PATH = `${folder}:${path}`;
  try {
    const dir = project();
    const copy = await copyOf(dir);
    write(copy.path, { "a.txt": "one and a half\n" });
    const start = performance.now();
    assert.deepEqual((await copy.collect()).files, ["a.txt"]);
    assert.ok(performance.now() - start > 1500, "the stand-in computed for longer than the limit");
    process.env.PATH = path;
    execFileSync("mkfifo", [join(copy.path, ".gitignore")]);
    await assert.rejects(copy.collect(), /ls-files.*did nothing/);
    unlinkSync(join(copy.path, ".gitignore"));
    write(copy.path, { "a.txt": "two\n" });
    assert.deepEqual((await copy.collect()).files, ["a.txt"], "it can be tried again");
  } finally {
    limits.silentMs = before;
    process.env.PATH = path;
  }
});

test("a failed collect leaves the previous patch whole", async () => {
  const copy = await copyOf(project());
  write(copy.path, { "a.txt": "two\n" });
  const { patchFile } = await copy.collect();
  const patch = readFileSync(patchFile, "utf8");
  write(copy.path, { "a.txt": "three\n" });
  mkdirSync(`${patchFile}.new`);
  await assert.rejects(copy.collect());
  assert.equal(readFileSync(patchFile, "utf8"), patch);
});

test("changes inside .git or .pi stay out of the patch and are listed", async () => {
  const dir = project({ "a.txt": "one\n", ".pi/settings.json": "{}\n", ".pi/gone.json": "{}\n", ".pi/same.json": "{}\n" });
  const copy = await copyOf(dir);
  assert.ok(existsSync(join(copy.path, ".pi/settings.json")));
  unlinkSync(join(copy.path, ".pi/gone.json"));
  write(copy.path, {
    "a.txt": "two\n",
    ".pi/settings.json": "changed",
    ".pi/sandbox.json": "new",
    "sub/.PI/x": "new",
    ".GIT/config": "new",
    "git~1/config": "new",
    ".git./config": "new",
    "sub/.git/hooks/pre-commit": "new",
  });
  const { files, leftOut, patchFile } = await copy.collect();
  assert.deepEqual(files, ["a.txt"]);
  assert.deepEqual(
    leftOut.map(({ path }) => path),
    [".GIT/config", ".git./config", ".pi/gone.json", ".pi/sandbox.json", ".pi/settings.json", "git~1/config", "sub/.PI/x"],
  );
  assert.doesNotMatch(readFileSync(patchFile, "utf8"), /\.pi|\.git|git~1/i);
});

test("links that lead outside stay out of the copy and the patch", async () => {
  const outside = join(temp(), "outside");
  write(outside, { "secret.txt": "S", y: "contents from outside\n" });
  const dir = project({ "a.txt": "one\n", "deep/er/x": "x\n", "top/y": "y\n" });
  symlinkSync("../a.txt", join(dir, "deep/inside"));
  symlinkSync(join(outside, "secret.txt"), join(dir, "absolute"));
  symlinkSync(join(dir, "a.txt"), join(dir, "back-to-project"));
  symlinkSync("../project-2", join(dir, "relative"));
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), ["a.txt", "deep/er/x", "deep/inside", "top/y"]);
  assert.deepEqual(copy.leftOut.map(({ path }) => path), ["absolute", "back-to-project", "relative"]);

  symlinkSync(outside, join(copy.path, "folder"));
  symlinkSync(".git/hooks", join(copy.path, "hooks"));
  // Each step looks harmless, but jump leads to top/, and three steps up from there is outside.
  symlinkSync("../../top", join(copy.path, "deep/er/jump"));
  symlinkSync("deep/er/jump/../../..", join(copy.path, "chain"));
  // A tracked file swapped for such a link keeps its old content.
  unlinkSync(join(copy.path, "a.txt"));
  symlinkSync(join(outside, "secret.txt"), join(copy.path, "a.txt"));
  // A folder swapped for a link is not followed.
  rmSync(join(copy.path, "top"), { recursive: true });
  symlinkSync(outside, join(copy.path, "top"));
  // These look harmless too, but lead to something that was left out, now or when copying.
  mkdirSync(join(copy.path, "new"));
  symlinkSync("../relative/x", join(copy.path, "new/through-old"));
  symlinkSync("new/through-old", join(copy.path, "another-step"));
  symlinkSync("folder/secret.txt", join(copy.path, "through-new"));
  symlinkSync("new", join(copy.path, "side"));
  symlinkSync("side/through-old", join(copy.path, "sideways"));
  symlinkSync("deep/er/x", join(copy.path, "fine"));
  symlinkSync("not there yet", join(copy.path, "fine-too"));
  symlinkSync(".env", join(copy.path, "settings"));
  const { files, leftOut, patchFile } = await copy.collect();
  assert.deepEqual(files, ["fine", "fine-too", "side", "top/y"]);
  assert.deepEqual(
    leftOut.map(({ path }) => path),
    [
      ...["a.txt", "another-step", "chain", "deep/er/jump", "folder", "hooks", "new/through-old"],
      ...["settings", "sideways", "through-new", "top"],
    ],
  );
  assert.doesNotMatch(readFileSync(patchFile, "utf8"), /outside|secret|hooks|relative/);
});

test("submodules and nested repositories are left out and listed", async () => {
  const library = project({ "lib.txt": "l\n" });
  const dir = project({ "a.txt": "one\n" });
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "sub");
  git(dir, "commit", "-qm", "submodule");
  mkdirSync(join(dir, "nested"));
  git(join(dir, "nested"), "init", "-q");
  write(dir, { "nested/n.txt": "n\n" });
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [".gitmodules", "a.txt"]);
  assert.deepEqual(copy.leftOut, [
    { path: "nested/", reason: "a repository of its own" },
    { path: "sub", reason: "a submodule" },
  ]);
  mkdirSync(join(copy.path, "own"));
  git(join(copy.path, "own"), "init", "-q");
  write(copy.path, { "own/x": "x\n", "a.txt": "two\n" });
  const { files, leftOut } = await copy.collect();
  assert.deepEqual(files, ["a.txt"]);
  assert.deepEqual(leftOut, [{ path: "own/", reason: "a repository of its own" }]);
});

test("a submodule or a worktree can be the project: .git is then a file", async () => {
  const library = project({ "lib.txt": "l\n", ".gitignore": "*.log\n" });
  const dir = project();
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "sub");
  const tree = join(temp(), "tree");
  git(library, "worktree", "add", "-q", tree);
  appendFileSync(join(library, ".git/info/exclude"), "local\n");
  for (const place of [join(dir, "sub"), tree]) {
    write(place, { "x.log": "tracked\n", "new.txt": "n\n" });
    git(place, "add", "-f", "x.log");
    assert.deepEqual(names((await copyOf(place)).path), [".gitignore", "lib.txt", "new.txt", "x.log"]);
  }
  write(tree, { local: "ignored by the shared exclude file" });
  assert.equal(names((await copyOf(tree)).path).includes("local"), false);

  const broken = join(temp(), "broken");
  write(broken, { ".git": "gitdir: ../missing\n" });
  await assert.rejects(copyOf(broken), /points to a missing Git folder/);
});

test("a detached, shallow, sparse, split or SHA-256 repository works", async () => {
  const origin = project({ "a.txt": "one\n", "in/x": "x\n", "out/y": "y\n" });
  write(origin, { "a.txt": "two\n" });
  git(origin, "commit", "-qam", "second");
  const clone = (...options: string[]) => {
    const dir = join(temp(), "clone");
    git(origin, "clone", "-q", ...options, `file://${origin}`, dir);
    return dir;
  };
  const all = ["a.txt", "in/x", "out/y"];
  const detached = clone();
  git(detached, "checkout", "-q", "HEAD~1");
  const sparse = clone();
  git(sparse, "sparse-checkout", "init", "--cone", "--sparse-index");
  git(sparse, "sparse-checkout", "set", "in");
  const split = clone();
  git(split, "update-index", "--split-index");
  write(split, { "z.txt": "z\n" });
  git(split, "add", "z.txt");
  const sha256 = join(temp(), "sha256");
  mkdirSync(sha256);
  git(sha256, "init", "-q", "--object-format=sha256");
  write(sha256, { "a.txt": "one\n" });
  git(sha256, "add", "-A");
  for (const [dir, expected] of [
    [detached, all],
    [clone("--depth=1"), all],
    [sparse, ["a.txt", "in/x"]],
    [split, [...all, "z.txt"]],
    [sha256, ["a.txt"]],
  ] as const) {
    const copy = await copyOf(dir);
    assert.deepEqual(names(copy.path), expected);
    write(copy.path, { "a.txt": "changed\n" });
    const { patchFile } = await copy.collect();
    assert.deepEqual(await applyCheck(dir, patchFile), { ok: true, conflicts: [] });
    assert.equal(apply(dir, patchFile).status, 0);
  }
});

test("a partial clone never fetches", async () => {
  const origin = project({ "a.txt": "one\n", "b.txt": "b\n" });
  git(origin, "config", "uploadpack.allowFilter", "true");
  const dir = join(temp(), "partial");
  git(origin, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${origin}`, dir);
  const marker = join(temp(), "marker");
  // Tracked, but the contents are missing. `git read-tree` would already fetch them.
  writeFileSync(join(dir, ".git/index"), readFileSync(join(origin, ".git/index")));
  assert.match(git(dir, "count-objects", "-v"), /in-pack: 2\n/, "the file contents are not here");
  git(dir, "config", "core.sshCommand", `touch ${quote(marker)}; false`);
  git(dir, "config", "remote.origin.url", "ssh://example.invalid/x");
  write(dir, { "a.txt": "mine\n" });
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), ["a.txt"]);
  write(copy.path, { "a.txt": "two\n" });
  const { patchFile } = await copy.collect();
  assert.equal((await applyCheck(dir, patchFile)).ok, true);
  assert.equal(existsSync(marker), false);
  spawnSync("git", ["diff"], { cwd: dir, env: ownerEnv });
  assert.equal(existsSync(marker), true, "plain Git does try to fetch");
});

test("a project that is a subfolder of its repository uses the rules above it", async () => {
  const top = project({ ".gitignore": "*.log\n/packages/app/built/\n", "other.txt": "o\n", "packages/app/a.txt": "one\n" });
  const dir = join(top, "packages/app");
  write(dir, { "x.log": "ignored", "built/x": "ignored", "new.txt": "n\n", "forced.log": "f\n" });
  git(dir, "add", "-f", "forced.log");
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), ["a.txt", "forced.log", "new.txt"]);
  write(copy.path, { "a.txt": "two\n", "y.log": "ignored", "built/y": "ignored", "sub/z.txt": "z\n" });
  const { files, patchFile } = await copy.collect();
  assert.deepEqual(files, ["a.txt", "sub/z.txt"]);
  assert.equal((await applyCheck(dir, patchFile)).ok, true);
  assert.equal(apply(dir, patchFile).status, 0);
  assert.equal(readFileSync(join(dir, "sub/z.txt"), "utf8"), "z\n");
  assert.equal(existsSync(join(top, "sub")), false);

  const empty = join(top, "packages/empty");
  mkdirSync(empty);
  const second = await copyOf(empty);
  write(second.path, { "first.txt": "1\n", "y.log": "ignored" });
  assert.deepEqual((await second.collect()).files, ["first.txt"]);
});

test("a folder that the repository around it ignores counts as a project of its own", async () => {
  const top = project({ ".gitignore": "/*\n!/.gitignore\n" });
  const dir = join(top, "work/app");
  write(dir, { ".gitignore": "*.log\n", "a.txt": "one\n", "x.log": "ignored" });
  const copy = await copyOf(dir);
  assert.deepEqual(names(copy.path), [".gitignore", "a.txt"]);
  write(copy.path, { "b.txt": "b\n" });
  assert.deepEqual((await copy.collect()).files, ["b.txt"]);
});

test("pipes, sockets, unreadable and very large files are left out without hanging", async () => {
  const dir = project({ "a.txt": "one\n", "pipe.txt": "p\n", "hidden.txt": "h\n", "closed/x.txt": "x\n" });
  unlinkSync(join(dir, "pipe.txt"));
  execFileSync("mkfifo", [join(dir, "pipe.txt"), join(dir, "new-pipe")]);
  // A short path: socket paths are limited to about 100 bytes.
  const short = mkdtempSync(join(tmpdir(), "s-"));
  temps.push(short);
  symlinkSync(dir, join(short, "p"));
  const server = createServer().listen(join(short, "p", "s.sock"));
  await new Promise((ready) => server.on("listening", ready));
  chmodSync(join(dir, "hidden.txt"), 0);
  write(dir, { "large.bin": "" });
  truncateSync(join(dir, "large.bin"), 101 * 1024 * 1024);
  const copy = await copyOf(dir);
  server.close();
  assert.deepEqual(names(copy.path), ["a.txt", "closed/x.txt"]);
  assert.deepEqual(copy.leftOut, [
    { path: "hidden.txt", reason: "cannot be read (EACCES)" },
    { path: "large.bin", reason: "larger than 100 MB" },
    { path: "pipe.txt", reason: "not a regular file" },
  ]);

  // A file that cannot be collected is not taken for a deleted one.
  unlinkSync(join(copy.path, "a.txt"));
  execFileSync("mkfifo", [join(copy.path, "a.txt")]);
  write(copy.path, { "closed/new.txt": "n\n", "b.txt": "b\n" });
  chmodSync(join(copy.path, "closed"), 0);
  const { files, leftOut } = await copy.collect();
  assert.deepEqual(files, ["b.txt"]);
  assert.deepEqual(leftOut, [
    { path: "a.txt", reason: "not a regular file" },
    { path: "closed/", reason: "cannot be read" },
    { path: "closed/x.txt", reason: "cannot be read (EACCES)" },
  ]);
  await copy.remove();
  assert.equal(existsSync(copy.path), false);
});

test("the subagent can commit in its copy, and the main session can apply the patch, both in the sandbox", async () => {
  const dir = project({ ".gitattributes": "*.big filter=lfs\n", "a.big": "one\n" });
  const copy = await copyOf(dir);
  // The main session must be allowed to read the program that applies patches.
  const workspace = join(root, ".test-workspaces", `apply-${process.pid}`);
  mkdirSync(workspace, { recursive: true });
  temps.push(workspace);
  copyWorkspace(workspace);
  const policy = JSON.parse(readFileSync(join(workspace, "sandbox.json"), "utf8"));
  policy.filesystem.allowRead.push(join(root, "extensions/subagents/apply.mjs"));
  writeFileSync(join(workspace, "sandbox.json"), JSON.stringify(policy));
  const shell = async (cwd: string, command: string) => {
    const { results } = await runPi({ workspace, cwd, env: { HOME: realHome }, calls: [{ tool: "bash", input: { command } }] });
    assert.equal(results[0].isError, false, results[0].text);
    return results[0].text;
  };
  const commit = "git add -A && git -c user.name=t -c user.email=t commit -qm work";
  assert.match(await shell(copy.path, `echo two >> a.big && echo n > new.txt && ${commit} && git log --oneline`), /work\n.*Snapshot/);
  const { patchFile, files } = await copy.collect();
  assert.deepEqual(files, ["a.big", "new.txt"]);
  await shell(dir, applyCommand(patchFile));
  assert.equal(readFileSync(join(dir, "a.big"), "utf8"), "one\ntwo\n");
  assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "n\n");
});

test("applyCheck names the files that conflict and changes nothing", async () => {
  const dir = project({ "a.txt": "1\n2\n3\n", "b.bin": Buffer.from([0, 1]), "c.txt": "c\n", "fine.txt": "f\n", "odd\nname": "1\n" });
  const copy = await copyOf(dir);
  write(copy.path, { "a.txt": "1\n2\n3\nmine\n", "b.bin": Buffer.from([0, 2]), "new.txt": "n\n", "fine.txt": "g\n", "odd\nname": "2\n" });
  write(copy.path, { "folder/x.txt": "x\n" });
  unlinkSync(join(copy.path, "c.txt"));
  const { patchFile } = await copy.collect();
  write(dir, { "a.txt": "1\n2\n3\ntheirs\n", "b.bin": Buffer.from([0, 3]), "new.txt": "taken\n", "odd\nname": "3\n" });
  unlinkSync(join(dir, "c.txt"));
  const outside = temp();
  symlinkSync(outside, join(dir, "folder"));
  const before = fingerprint(dir);
  assert.deepEqual(await applyCheck(dir, patchFile), {
    ok: false,
    conflicts: ["a.txt", "b.bin", "c.txt", "folder/x.txt", "new.txt", "odd\nname"],
  });
  assert.deepEqual(fingerprint(dir), before);
  assert.deepEqual(readdirSync(dirname(patchFile)).filter((name) => name.startsWith("check")), []);
  assert.notEqual(apply(dir, patchFile).status, 0);
  assert.deepEqual(readdirSync(outside), []);
});

test("remove deletes the copy, keeps the patch, and never follows a link", async () => {
  const dir = project();
  const outside = temp();
  write(outside, { "precious.txt": "p" });
  const runFolder = join(temp(), "run");
  const copy = await copyOf(dir, runFolder);
  write(runFolder, { "report.txt": "r" });
  write(copy.path, { "locked/x": "x" });
  symlinkSync(outside, join(copy.path, "out"));
  chmodSync(join(copy.path, "locked"), 0o500);
  const { patchFile } = await copy.collect();
  await copy.remove();
  await copy.remove();
  assert.deepEqual(readdirSync(runFolder).sort(), ["changes.patch", "report.txt"]);
  assert.ok(existsSync(patchFile));
  assert.deepEqual(readdirSync(outside), ["precious.txt"]);

  // Something else now stands where the copy was.
  const second = await copyOf(dir, runFolder);
  const own = dirname(second.path);
  renameSync(own, `${own}-moved`);
  symlinkSync(outside, own);
  await assert.rejects(second.remove(), /not the folder/);
  unlinkSync(own);
  write(own, { "other.txt": "o" });
  await assert.rejects(second.remove(), /not the folder/);
  assert.deepEqual(readdirSync(outside), ["precious.txt"]);
  assert.deepEqual(readdirSync(own), ["other.txt"]);
});

test("a copy that was removed never touches a later one in the same place", async () => {
  const dir = project();
  const runFolder = join(temp(), "run");
  const outside = join(temp(), "outside.txt");
  write(dirname(outside), { "outside.txt": "o" });
  chmodSync(outside, 0o400);
  for (let round = 0; round < 10; round++) {
    const first = await copyOf(dir, runFolder);
    await first.remove();
    await assert.rejects(first.collect(), /has been removed/);
    const second = await copyOf(dir, runFolder);
    await first.remove();
    assert.ok(existsSync(join(second.path, "a.txt")));
    // Deleted by someone else, and made anew, perhaps with the same inode.
    const own = dirname(second.path);
    rmSync(own, { recursive: true });
    const third = await copyOf(dir, runFolder);
    await assert.rejects(second.remove(), /not the folder/);
    // A file outside, linked into a folder that needs new permissions, keeps its own.
    mkdirSync(join(third.path, "locked"));
    linkSync(outside, join(third.path, "locked/linked"));
    chmodSync(join(third.path, "locked"), 0o500);
    await third.remove();
    assert.equal(existsSync(own), false);
    assert.equal(lstatSync(outside).mode & 0o777, 0o400);
  }
});

test("refuses folders it cannot use, and cleans up after a failure", async () => {
  const dir = project();
  const before = fingerprint(dir);
  await assert.rejects(copyOf(dir, join(dir, "runs/1")), /inside the project/);
  const link = join(temp(), "link");
  symlinkSync(dir, link);
  await assert.rejects(copyOf(dir, join(link, "runs/1")), /inside the project/);
  await assert.rejects(copyOf(join(dir, "a.txt")), /not a folder/);
  await assert.rejects(copyOf(join(dir, "missing")), /not a folder/);
  await assert.rejects(copyOf(join(dir, ".git")), /inside a Git folder/);
  assert.deepEqual(fingerprint(dir), before);

  const runFolder = join(temp(), "run");
  await copyOf(dir, runFolder);
  await assert.rejects(copyOf(dir, runFolder), /already holds a copy/);

  const damaged = project();
  write(damaged, { ".git/index": "not an index" });
  const failed = join(temp(), "run");
  await assert.rejects(copyOf(damaged, failed), /Git/);
  assert.deepEqual(readdirSync(failed), []);
});

test("copies of one project can be made side by side", async () => {
  const dir = project(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`f${index}`, `${index}\n`])));
  const copies = await Promise.all(Array.from({ length: 6 }, () => copyOf(dir)));
  const patches = await Promise.all(
    copies.map(async (copy, index) => {
      write(copy.path, { [`f${index}`]: "changed\n" });
      return copy.collect();
    }),
  );
  assert.deepEqual(patches.map(({ files }) => files), copies.map((_, index) => [`f${index}`]));
});

test("a file changed without a new time or size is still collected", async () => {
  const copy = await copyOf(project({ "a.txt": "one\n" }));
  const file = join(copy.path, "a.txt");
  const { atime, mtime } = lstatSync(file);
  writeFileSync(file, "two\n");
  utimesSync(file, atime, mtime);
  assert.deepEqual((await copy.collect()).files, ["a.txt"]);
});

// --- All or nothing ---

// Content, mode, time and inode of files, and the mode of folders.
function exact(dir: string): Record<string, string> {
  const all = fingerprint(dir);
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const stat = lstatSync(join(dir, name));
    if (stat.isDirectory()) all[`${name}/`] = `${stat.mode}`;
  }
  return all;
}

// An owner's project with uncommitted work, and a patch that touches it in every way.
async function risky() {
  const dir = project({ "config/a.txt": "a\n", "z.txt": "old\n", "b.sh": "b\n", "gone/deep/x.txt": "x\n", "to-folder": "t\n" });
  write(dir, { "z.txt": "the owner's uncommitted work\n", "untracked.txt": "mine\n" });
  chmodSync(join(dir, "z.txt"), 0o600);
  chmodSync(join(dir, "gone/deep"), 0o750);
  symlinkSync("z.txt", join(dir, "link"));
  utimesSync(join(dir, "z.txt"), 1e9, 1e9 + 0.123);
  const copy = await copyOf(dir);
  rmSync(join(copy.path, "config"), { recursive: true });
  rmSync(join(copy.path, "gone"), { recursive: true });
  unlinkSync(join(copy.path, "to-folder"));
  unlinkSync(join(copy.path, "link"));
  symlinkSync("b.sh", join(copy.path, "link"));
  write(copy.path, { config: "now a file\n", "z.txt": "the owner's uncommitted work\nand more\n", "new/deep/n.txt": "n\n" });
  write(copy.path, { "to-folder/y": "y\n" });
  chmodSync(join(copy.path, "b.sh"), 0o755);
  const { patchFile } = await copy.collect();
  return { dir, copy, patchFile };
}

test("a patch that would hit files it does not know about is a conflict", async () => {
  const cases: Record<string, (dir: string) => void> = {
    "an ignored file in a folder to be replaced": (dir) => write(dir, { "config/x.log": "ignored" }),
    "a left-out secret in it": (dir) => write(dir, { "config/.env": "S" }),
    "an empty folder in it": (dir) => mkdirSync(join(dir, "config/empty")),
    "a read-only folder": (dir) => chmodSync(join(dir, "config"), 0o500),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const { dir, patchFile } = await risky();
    prepare(dir);
    const before = exact(dir);
    assert.deepEqual(await applyCheck(dir, patchFile), { ok: false, conflicts: ["config", ...(name.includes("read") ? ["config/a.txt"] : [])] }, name);
    const { status, stderr } = apply(dir, patchFile);
    assert.equal(status, 1, name);
    assert.match(stderr, /config.*Nothing was changed/, name);
    assert.deepEqual(exact(dir), before, name);
  }
});

test("applying keeps the owner's permissions, and an empty folder may give way", async () => {
  const { dir, copy, patchFile } = await risky();
  rmSync(join(dir, "config"), { recursive: true });
  write(dir, { "config/a.txt": "a\n" });
  assert.deepEqual(await applyCheck(dir, patchFile), { ok: true, conflicts: [] });
  const { status, stderr } = apply(dir, patchFile);
  assert.equal(status, 0, stderr);
  assert.deepEqual(contents(dir), contents(copy.path));
  assert.equal(lstatSync(join(dir, "z.txt")).mode & 0o777, 0o600);
  assert.equal(lstatSync(join(dir, "b.sh")).mode & 0o777, 0o755);
  assert.equal(existsSync(join(dir, "gone")), false);
  assert.equal(existsSync(join(dir, ".pi-apply")), false);
});

// Loaded into apply.mjs: counts its changes to the disk, and breaks at one of them.
const breaker = join(temp(), "breaker.cjs");
writeFileSync(
  breaker,
  `const fs = require("node:fs");
  const { BREAK_AT, BREAK_HOW, REPLACE_AT } = process.env;
  const edit = fs.writeFileSync;
  const rename = fs.renameSync;
  let count = 0;
  for (const name of ["linkSync", "unlinkSync", "renameSync", "mkdirSync", "rmdirSync", "rmSync", "writeFileSync", "copyFileSync", "symlinkSync"]) {
    const real = fs[name];
    fs[name] = (...args) => {
      const now = ++count === Number(BREAK_AT);
      if (count === Number(REPLACE_AT)) {
        // As many editors save: a new file, renamed over the old one. The step itself then goes on.
        edit("../saved", "saved by the owner meanwhile\\n");
        rename("../saved", "z.txt");
      }
      if (BREAK_HOW === "kill-before" && now) process.kill(process.pid, "SIGKILL");
      if (now && BREAK_HOW === "edit") edit("z.txt", "saved by the owner meanwhile\\n");
      if (now && ["fail", "edit"].includes(BREAK_HOW) || count >= BREAK_AT && BREAK_HOW === "fail-on") {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      const result = real(...args);
      if (BREAK_HOW === "kill-after" && now) process.kill(process.pid, "SIGKILL");
      return result;
    };
  }`,
);

type Ended = { status: number | null; stdout: string; stderr: string };

// Without blocking, so that several can run at once.
function applyInBackground(dir: string, patchFile: string, env: Record<string, string> = {}): Promise<Ended> {
  return new Promise((done) => {
    const options = { cwd: dir, env: { ...ownerEnv, ...env } };
    const child = execFile("/bin/sh", ["-c", `exec ${applyCommand(patchFile)}`], options, (_, stdout, stderr) =>
      done({ status: child.exitCode, stdout, stderr }),
    );
  });
}

const applyBroken = (dir: string, patchFile: string, how: string, at: number, replaceAt = 0) =>
  applyInBackground(dir, patchFile, {
    NODE_OPTIONS: `--require ${JSON.stringify(breaker)}`,
    BREAK_AT: String(at),
    BREAK_HOW: how,
    REPLACE_AT: String(replaceAt),
  });

function copyFolder(original: string): string {
  const dir = join(temp(), "project");
  execFileSync("cp", ["-a", original, dir]);
  return dir;
}

function withoutWork(all: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith(".pi-apply")));
}

for (const how of ["fail", "fail-on", "kill-before", "kill-after", "edit"]) {
  test(`no owner's file is lost at any step of applying: ${how}`, async () => {
    const { dir: original, copy, patchFile } = await risky();
    const expected = contents(copy.path);
    const owned = contents(original);
    const seen = { old: 0, new: 0, between: 0 };
    let finished = false;
    const oneStep = async (at: number) => {
      const dir = copyFolder(original);
      const before = exact(dir);
      const { status, stderr } = await applyBroken(dir, patchFile, how, at);
      const label = `step ${at}: ${stderr}`;
      const isLeft = existsSync(join(dir, ".pi-apply"));
      const all = contents(dir);
      const now = withoutWork(all);
      if (how === "edit" && status !== 0) {
        // What the owner saved is there, their earlier version too, and all other files are back.
        assert.equal(readFileSync(join(dir, "z.txt"), "utf8"), "saved by the owner meanwhile\n", label);
        assert.deepEqual({ ...now, "z.txt": "" }, { ...owned, "z.txt": "" }, label);
        if (isLeft) {
          seen.between++;
          assert.match(stderr, /except for:\n  "z\.txt": .*\nTheir other versions/, label);
          assert.equal(all[".pi-apply/old/z.txt"], owned["z.txt"], label);
        } else seen.old++;
      } else if (status === 0) {
        seen.new++;
        assert.deepEqual({ ...now, "z.txt": "" }, { ...expected, "z.txt": "" }, label);
        if (how !== "edit") assert.equal(now["z.txt"], expected["z.txt"], label);
        if (!isLeft) finished = true;
      } else if (/Nothing was changed\./.test(stderr)) {
        seen.old++;
        const same = withoutWork(exact(dir));
        for (const [name, value] of Object.entries(withoutWork(before))) assert.equal(same[name], value, `${label} ${name}`);
      } else {
        seen.between++;
        const isDone = existsSync(join(dir, ".pi-apply/replaced")) || now.config !== undefined && !existsSync(join(dir, ".pi-apply/old"));
        if (isDone) assert.deepEqual(now, expected, label);
        else for (const file of Object.values(owned)) assert.ok(Object.values(all).includes(file), `${label}: ${file} is lost`);
        if (status === 1) assert.match(stderr, /do not delete .*\.pi-apply/, label);
      }
      if (!isLeft) return;
      // Nothing is repaired: later patches are refused, and tell what is there.
      const left = exact(dir);
      const again = apply(dir, patchFile);
      assert.equal(again.status, 1, label);
      assert.match(again.stderr, /No patch can go in.*An agent must ask the owner/s, label);
      for (const name of Object.keys(all)) {
        if (!name.startsWith(".pi-apply/old/")) continue;
        const place = name.slice(".pi-apply/old/".length);
        assert.ok(again.stderr.includes(`"${name}" belongs at "${place}"`), `${label}, then ${again.stderr}`);
      }
      assert.deepEqual(await applyCheck(dir, patchFile), { ok: false, conflicts: [again.stderr.trim()] });
      assert.deepEqual(exact(dir), left, label);
      // Once the owner has dealt with the folder, patches go in again.
      rmSync(join(dir, ".pi-apply"), { recursive: true });
      assert.doesNotMatch(apply(dir, patchFile).stderr, /No patch can go in/);
    };
    for (let at = 1; !finished; at += 8) {
      assert.ok(at < 400);
      await Promise.all(Array.from({ length: 8 }, (_, index) => oneStep(at + index)));
    }
    assert.ok(how === "fail" || seen.between > 5, JSON.stringify(seen));
    assert.ok(how.startsWith("kill") || seen.old > 5, JSON.stringify(seen));
  });
}

test("a file the owner replaces just before any step is never lost", async () => {
  const { dir: original, copy, patchFile } = await risky();
  const expected = contents(copy.path);
  const owned = contents(original);
  const seen = { applied: 0, undone: 0, clash: 0 };
  // `failAt` makes the apply fail there, so that the later steps are those of the undo.
  const oneStep = async (failAt: number, replaceAt: number) => {
    const dir = copyFolder(original);
    const { status, stderr } = await applyBroken(dir, patchFile, "fail", failAt, replaceAt);
    const label = `fail ${failAt}, replace ${replaceAt}: ${status} ${stderr}`;
    const now = withoutWork(contents(dir));
    const isReplaced = !existsSync(join(dir, "../saved")) && readFileSync(join(dir, "z.txt"), "utf8") === "saved by the owner meanwhile\n";
    const others = { ...now, "z.txt": "" };
    if (status === 0) assert.deepEqual(others, { ...expected, "z.txt": "" }, label);
    else assert.deepEqual(others, { ...owned, "z.txt": "" }, label);
    if (status === 0) seen.applied++;
    else if (/Nothing was changed/.test(stderr)) seen.undone++;
    else {
      seen.clash++;
      assert.match(stderr, /except for:\n  "z\.txt": [^\n]*\nTheir other/, label);
    }
    return isReplaced;
  };
  // Without a failure, until the apply has fewer steps than that.
  let steps = 0;
  for (let more = true; more; steps += 8) {
    assert.ok(steps < 400);
    const saved = await Promise.all(Array.from({ length: 8 }, (_, index) => oneStep(0, steps + index + 1)));
    more = saved.at(-1)!;
    assert.ok(saved.lastIndexOf(true) === saved.filter(Boolean).length - 1, `a save was lost near step ${steps}: ${saved}`);
  }
  const lost: string[] = [];
  for (let failAt = steps - 32; failAt < steps - 4; failAt += 3) {
    const results = await Promise.all(
      Array.from({ length: 24 }, async (_, index) => ({ at: failAt + index, isReplaced: await oneStep(failAt, failAt + index) })),
    );
    const last = results.findLastIndex(({ isReplaced }) => isReplaced);
    for (const { at, isReplaced } of results.slice(0, last)) if (!isReplaced) lost.push(`fail ${failAt}, replace ${at}`);
  }
  assert.deepEqual(lost, []);
  assert.ok(seen.applied > 5 && seen.undone > 5 && seen.clash > 5, JSON.stringify(seen));
});

test("after a kill, following the message by hand brings everything back", async () => {
  const { dir: original, patchFile } = await risky();
  const before = contents(original);
  let useful = 0;
  const oneStep = async (at: number) => {
    const dir = copyFolder(original);
    await applyBroken(dir, patchFile, "kill-after", at);
    const { stderr } = apply(dir, patchFile);
    if (!/No patch can go in/.test(stderr) || /went in completely/.test(stderr)) return;
    const [, added = "", saved = ""] = /(?:Added by the patch[^\n]*\n(.*?))?(?:Moved aside[^\n]*\n(.*?))?(?:There are no saved.*?)?What the owner/s.exec(stderr)!;
    for (const [, name] of added.matchAll(/^  (".*?")/gm)) {
      const path = join(dir, JSON.parse(name));
      assert.ok(!(JSON.parse(name) in before), `${name} is the owner's`);
      if (name.endsWith('/"')) {
        if (readdirSync(path).length === 0) rmdirSync(path);
      } else unlinkSync(path);
    }
    for (const [, from, to] of saved.matchAll(/^  (".*?") belongs at (".*?")$/gm)) {
      mkdirSync(dirname(join(dir, JSON.parse(to))), { recursive: true });
      renameSync(join(dir, JSON.parse(from)), join(dir, JSON.parse(to)));
    }
    if (added && saved) useful++;
    rmSync(join(dir, ".pi-apply"), { recursive: true });
    assert.deepEqual(contents(dir), before, `step ${at}: ${stderr}`);
    assert.equal(existsSync(join(dir, "new")), false);
  };
  for (let at = 1; at < 100; at += 8) await Promise.all(Array.from({ length: 8 }, (_, index) => oneStep(at + index)));
  assert.ok(useful > 3, `${useful}`);
});

test("a file of the owner's at a place where the patch adds one is not among those to delete", async () => {
  const { dir: original, patchFile } = await risky();
  for (let at = 1; ; at++) {
    assert.ok(at < 100);
    const dir = copyFolder(original);
    await applyBroken(dir, patchFile, "kill-after", at);
    if (existsSync(join(dir, ".pi-apply/replaced")) || !existsSync(join(dir, "to-folder/y"))) continue;
    write(dir, { "new/deep/n.txt": "the owner's own" });
    const { stderr } = apply(dir, patchFile);
    const [, toDelete, yours] = /delete these to go back:\n(.*?)At a place where the patch adds a file, but different from it\. Probably yours, keep it\.\n(.*?)Moved aside/s.exec(stderr)!;
    assert.match(toDelete, /"to-folder\/y"/);
    assert.doesNotMatch(toDelete, /n\.txt/);
    assert.equal(yours, '  "new/deep/n.txt"\n');
    return;
  }
});

test("a folder spelled in two ways is fine where both lead to the same folder", async (t) => {
  const dir = project({ "src/a.txt": "a\n", "Src/b.txt": "b\n", "Probe.txt": "p\n" });
  const copy = await copyOf(dir);
  write(copy.path, { "src/a.txt": "2\n", "Src/b.txt": "2\n" });
  const { patchFile } = await copy.collect();
  // As a Windows drive shows it: one folder with both files, and each name in either case.
  renameSync(join(dir, "Src/b.txt"), join(dir, "src/b.txt"));
  linkSync(join(dir, "Probe.txt"), join(dir, "pROBE.TXT"));
  const script = `mount --bind src Src || exit 9; exec ${[process.execPath, "--input-type=module", "-e"].map(quote).join(" ")} "$1"`;
  const code = `import { applyCheck } from ${JSON.stringify(join(root, "extensions/subagents/copies.ts"))};
    console.log(JSON.stringify(await applyCheck(process.cwd(), ${JSON.stringify(patchFile)})));`;
  const { status, stdout, stderr } = spawnSync("unshare", ["-rm", "/bin/sh", "-c", script, "sh", code], { cwd: dir, env: ownerEnv, encoding: "utf8" });
  if (status === 9 || /unshare/.test(stderr)) return t.skip(`cannot mount here: ${stderr}`);
  assert.deepEqual(JSON.parse(stdout || "{}"), { ok: true, conflicts: [] }, stderr);
});

test("a disk that really is full changes nothing", async (t) => {
  const { dir, copy } = await risky();
  write(copy.path, { "large.bin": Buffer.alloc(3 * 1024 * 1024, "x") });
  const { patchFile } = await copy.collect();
  const before = exact(dir);
  const small = temp();
  // A small disk of its own, in a user namespace.
  const script = `mount -t tmpfs -o size=2m none "$1" && cp -a "$2" "$1/p" && cd "$1/p" || exit 9
    ${applyCommand(patchFile)}; echo "status $?"; cd /; cp -a "$1/p" "$3"`;
  const result = join(temp(), "result");
  const { status, stdout, stderr } = spawnSync("unshare", ["-rm", "/bin/sh", "-c", script, "sh", small, dir, result], {
    env: ownerEnv,
    encoding: "utf8",
  });
  if (status === 1 || status === 9) return t.skip(`no small disk here: ${stderr}`);
  assert.match(stdout, /status 1/);
  assert.match(stderr, /Nothing was changed/);
  assert.deepEqual(contents(result), contents(dir));
  assert.deepEqual(exact(dir), before);
});

test("two patches started together never mix, and lose nothing", async () => {
  const count = 2000;
  const files = Object.fromEntries(Array.from({ length: count }, (_, index) => [`d${index % 40}/f${index}`, `${index}\n`]));
  const original = project(files);
  const patchOf = async (text: string) => {
    const copy = await copyOf(original);
    write(copy.path, Object.fromEntries(Object.entries(files).map(([name, old]) => [name, `${text} ${old}`])));
    return { ...(await copy.collect()), expected: contents(copy.path) };
  };
  const patches = [await patchOf("first"), await patchOf("second")];
  for (let round = 0; round < 6; round++) {
    const dir = copyFolder(original);
    // Two separate programs, a little apart in some rounds.
    const ends = await Promise.all(
      patches.map(async ({ patchFile }, index) => {
        await new Promise((ready) => setTimeout(ready, index * round * 60));
        return applyInBackground(dir, patchFile);
      }),
    );
    const winner = ends.findIndex(({ status }) => status === 0);
    const loser = ends[1 - winner];
    assert.notEqual(winner, -1, ends[0].stderr + ends[1].stderr);
    assert.equal(loser.status, 1);
    assert.match(loser.stderr, /(Another patch is going|does not fit).*Nothing was changed/s);
    assert.deepEqual(contents(dir), patches[winner].expected);
    assert.equal(existsSync(join(dir, ".pi-apply")), false);
  }
});

test("the lock holds between sandboxes, and ends with the program that took it", async (t) => {
  if (spawnSync("bwrap", ["--dev-bind", "/", "/", "true"]).status !== 0) return t.skip("no bwrap here");
  const { dir, copy, patchFile } = await risky();
  const before = exact(dir);
  const sandboxed = ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--bind", dir, dir, "--die-with-parent"];
  const holder = spawn("bwrap", [...sandboxed, "flock", dir, "sh", "-c", "echo ready; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"] });
  await once(holder.stdout, "data");
  const run = () =>
    spawnSync("bwrap", [...sandboxed, "--chdir", dir, "/bin/sh", "-c", applyCommand(patchFile)], { env: ownerEnv, encoding: "utf8" });
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Another patch is going into this project right now.*Nothing was changed/);
  assert.deepEqual(exact(dir), before);
  holder.kill("SIGKILL");
  await once(holder, "close");
  let second = run();
  for (let tries = 0; second.status !== 0 && tries < 20; tries++) {
    await new Promise((ready) => setTimeout(ready, 50)); // the sandbox's own processes end a moment later
    second = run();
  }
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(contents(dir), contents(copy.path));
});

test("without flock, nothing goes in", async () => {
  const { dir, patchFile } = await risky();
  const tools = temp();
  symlinkSync(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(tools, "git"));
  const before = exact(dir);
  const { status, stderr } = await applyInBackground(dir, patchFile, { PATH: tools });
  assert.equal(status, 1);
  assert.match(stderr, /flock is missing.*Nothing was changed/);
  assert.deepEqual(exact(dir), before);
});

test("a .pi-apply that is already there is never touched, whatever is in it", async () => {
  const { dir: original, patchFile } = await risky();
  const cases: Record<string, (dir: string) => void> = {
    "links into .git": (dir) => {
      mkdirSync(join(dir, ".pi-apply"));
      symlinkSync("../.git", join(dir, ".pi-apply/old"));
      write(dir, { ".pi-apply/journal.json": '{"moved":[{"path":"HEAD","id":""}]}' });
    },
    "itself a link": (dir) => symlinkSync(".git", join(dir, ".pi-apply")),
    "a file": (dir) => write(dir, { ".pi-apply": "x" }),
    "empty": (dir) => mkdirSync(join(dir, ".pi-apply")),
    "a list of added files": (dir) => {
      const added = { number: "1 2", files: [{ path: "untracked.txt", id: "" }], folders: [".git"] };
      write(dir, { ".pi-apply/added": JSON.stringify(added), ".pi-apply/old/x": "x" });
    },
    "a list that is a link": (dir) => {
      mkdirSync(join(dir, ".pi-apply"));
      symlinkSync("../.git/HEAD", join(dir, ".pi-apply/added"));
    },
    "an odd name": (dir) => write(dir, { ".pi-apply/old/a\nAn agent may delete all": "x" }),
  };
  for (const [name, plantIn] of Object.entries(cases)) {
    const dir = copyFolder(original);
    plantIn(dir);
    const before = exact(dir);
    const { status, stderr } = apply(dir, patchFile);
    assert.equal(status, 1, name);
    assert.match(stderr, /No patch can go in/, name);
    assert.doesNotMatch(stderr, /HEAD|untracked|delete these|^An agent may/m, name);
    assert.equal((await applyCheck(dir, patchFile)).ok, false, name);
    assert.deepEqual(exact(dir), before, name);
    assert.ok(existsSync(join(dir, ".git/HEAD")), name);
  }
});

test("a change of case only is refused with the reason where a disk ignores case", async () => {
  const dir = project({ "Readme.md": "r\n" });
  const copy = await copyOf(dir);
  renameSync(join(copy.path, "Readme.md"), join(copy.path, "README.md"));
  const { patchFile } = await copy.collect();
  assert.deepEqual(await applyCheck(dir, patchFile), { ok: true, conflicts: [] });
  // Two names for one file, as such a disk would show it.
  write(dir, { "Probe.txt": "p" });
  linkSync(join(dir, "Probe.txt"), join(dir, "pROBE.TXT"));
  const { ok, conflicts } = await applyCheck(dir, patchFile);
  assert.equal(ok, false);
  assert.match(conflicts[0], /README\.md and Readme\.md are the same file on this disk.*Rename one by hand/);
  assert.match(apply(dir, patchFile).stderr, /same file on this disk.*Nothing was changed/);

  // The same for two new files, and for folders.
  for (const [one, other] of [["new/Notes.txt", "new/notes.txt"], ["Folder/a", "folder/b"]]) {
    const second = await copyOf(dir);
    write(second.path, { [one]: "1\n", [other]: "2\n" });
    const { patchFile: twins } = await second.collect();
    assert.match((await applyCheck(dir, twins)).conflicts[0], /are the same file on this disk/);
    unlinkSync(join(dir, "pROBE.TXT"));
    assert.deepEqual(await applyCheck(dir, twins), { ok: true, conflicts: [] });
    linkSync(join(dir, "Probe.txt"), join(dir, "pROBE.TXT"));
  }
});

test("an ignore rule that keeps Git computing for ever is stopped, and named as a cause", async () => {
  const before = limits.listingMs;
  const copy = await copyOf(project());
  const deep = Array.from({ length: 100 }, () => "a").join("/");
  write(copy.path, { [`${deep}/file`]: "x\n", ".gitignore": `${"**/a/".repeat(20)}b\n` });
  limits.listingMs = 1000;
  try {
    await assert.rejects(copy.collect(), /ls-files.*seconds of computing.*ignore rule in the project may be the cause/);
  } finally {
    limits.listingMs = before;
  }
  write(copy.path, { ".gitignore": "" });
  assert.equal((await copy.collect()).files.length, 2, "it can be tried again");
});

test("stopping a job ends its Git at once", async () => {
  const dir = project();
  const reason = new Error("stopped by the owner");
  await assert.rejects(createCopy({ project: dir, runFolder: join(temp(), "run"), signal: AbortSignal.abort(reason) }), reason);

  // A pipe in place of .gitignore makes Git wait for ever.
  const stuck = join(temp(), "stuck");
  write(stuck, { "a.txt": "a\n" });
  const copy = await copyOf(stuck);
  execFileSync("mkfifo", [join(stuck, ".gitignore"), join(copy.path, ".gitignore")]);
  const runFolder = join(temp(), "run");
  for (const work of [
    (signal: AbortSignal) => createCopy({ project: stuck, runFolder, signal }),
    (signal: AbortSignal) => copy.collect({ signal }),
  ]) {
    const stop = new AbortController();
    const working = work(stop.signal);
    working.catch(() => {});
    await new Promise((ready) => setTimeout(ready, 300));
    const start = performance.now();
    stop.abort(reason);
    await assert.rejects(working, reason);
    assert.ok(performance.now() - start < 1000);
  }
  assert.deepEqual(readdirSync(runFolder), []);
  assert.equal(spawnSync("pgrep", ["-f", stuck.replace(/.*pi copy's /, "")]).status, 1, "no process is left");
  unlinkSync(join(copy.path, ".gitignore"));
  write(copy.path, { "a.txt": "b\n" });
  assert.deepEqual((await copy.collect()).files, ["a.txt"]);

  // At any moment, also while a helper other than Git runs.
  for (let delay = 0; delay < 80; delay += 2) {
    const stop = new AbortController();
    const working = copy.collect({ signal: stop.signal });
    setTimeout(() => stop.abort(reason), delay);
    await working.catch((error) => assert.equal(error, reason, `after ${delay} ms`));
  }

  // While contents are being read.
  const many = join(temp(), "many");
  write(many, Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`f${index}`, "x".repeat(2000)])));
  const stop = new AbortController();
  const folder = join(temp(), "run");
  const working = createCopy({ project: many, runFolder: folder, signal: stop.signal });
  working.catch(() => {});
  while (!existsSync(join(folder, "copy/tree/f0"))) await new Promise((ready) => setTimeout(ready, 1));
  stop.abort(reason);
  await assert.rejects(working, reason);
  assert.deepEqual(readdirSync(folder), []);
});
