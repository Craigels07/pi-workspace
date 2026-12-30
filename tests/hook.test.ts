// Commits in a throwaway repository, through the real hook and scripts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const word = "Zorblatt"; // invented
const temps: string[] = [];

after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function write(path: string, text: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// A repository set up by bin/setup, with a stand-in npm so nothing is downloaded, and so
// nothing to patch either.
// Spaces in the name catch unquoted paths.
function repository({ words }: { words?: string | Buffer } = {}) {
  const base = mkdtempSync(join(tmpdir(), "pi hook "));
  temps.push(base);
  const dir = join(base, "repo");
  for (const file of [
    ".githooks/pre-commit",
    ".githooks/pre-merge-commit",
    ".githooks/commit-msg",
    ".githooks/pre-push",
    "bin/check-push",
    "bin/check-private-words",
    "bin/setup",
    "package.json",
    "tests/privacy.test.ts",
    "tests/support/privacy.ts",
  ]) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(root, file), join(dir, file));
  }
  mkdirSync(join(dir, "npm"));
  write(join(base, "stub", "npm"), "#!/bin/sh\n");
  chmodSync(join(base, "stub", "npm"), 0o755);
  write(join(dir, "bin", "apply-patches"), "#!/bin/sh\n");
  chmodSync(join(dir, "bin", "apply-patches"), 0o755);
  const listWords = (text: string | Buffer) => write(join(base, "config", "pi-workspace", "private-words"), text);
  if (words !== undefined) listWords(words);

  // A clean environment: no GIT_* from a surrounding hook, no real word list.
  const env = {
    PATH: `${join(base, "stub")}:${process.env.PATH}`,
    HOME: base,
    XDG_CONFIG_HOME: join(base, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (command: string, ...args: string[]) =>
    spawnSync(command, args, { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  const git = (...args: string[]) => {
    const result = run("git", ...args);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", ["test", "users.noreply.github.com"].join("@"));
  assert.equal(run("bin/setup").status, 0);
  git("add", "-A");

  const result = ({ status, stdout, stderr }: ReturnType<typeof run>) => ({ ok: status === 0, output: stdout + stderr });

  return {
    dir,
    git,
    listWords,
    removeWords: () => rmSync(join(base, "config"), { recursive: true, force: true }),
    // To a bare repository next to this one.
    push: (...refs: string[]) => {
      if (!existsSync(join(base, "remote"))) {
        git("init", "--quiet", "--bare", join(base, "remote"));
        git("remote", "add", "origin", join(base, "remote"));
      }
      return result(run("git", "push", "--quiet", "origin", ...refs));
    },
    merge: (branch: string) => result(run("git", "merge", "--no-ff", "--no-edit", branch)),
    stage(file: string, text: string | Buffer) {
      write(join(dir, file), text);
      git("add", "--", file);
    },
    edit: (file: string, text: string) => write(join(dir, file), text),
    commit: (message = "test", ...args: string[]) => result(run("git", "commit", "--quiet", "-m", message, ...args)),
  };
}

test("bin/setup turns the hook on", () => {
  assert.equal(repository().git("config", "core.hooksPath").stdout.trim(), ".githooks");
});

// bin/setup with only these programs on the PATH. Each is a script, or undefined for the real one.
function setup(programs: Record<string, string | undefined>) {
  const { dir } = repository();
  const bin = join(dirname(dir), "programs");
  mkdirSync(bin);
  for (const [name, script] of Object.entries({ bash: undefined, env: undefined, git: undefined, dirname: undefined, readlink: undefined, ...programs })) {
    if (script === undefined) symlinkSync(spawnSync("which", [name], { encoding: "utf8" }).stdout.trim(), join(bin, name));
    else writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  const { status, stdout, stderr } = spawnSync(join(dir, "bin", "setup"), { cwd: dir, env: { PATH: bin, HOME: dirname(dir) }, encoding: "utf8", timeout: 60_000 });
  return { status, output: stdout + stderr };
}

test("bin/setup says what is missing, and what to do", () => {
  const all = { node: "echo v24.0.0", npm: "", bwrap: "", socat: "", rg: "", which: "" };
  const good = setup(all);
  assert.equal(good.status, 0, good.output);
  assert.match(good.output, /Ready\. In a project folder, run .*\/bin\/pi-next$/m);

  const { npm: _npm, ...noNpm } = all;
  for (const programs of [{}, noNpm, { ...all, node: "echo v18.19.1" }, { ...all, node: "echo v22.18.0" }]) {
    const { status, output } = setup(programs);
    assert.equal(status, 1);
    assert.match(output, /needs Node 22\.19 or later, with npm.*https:\/\/nodejs\.org/);
  }

  const { socat: _socat, bwrap: _bwrap, ...noSandbox } = all;
  const missing = setup(noSandbox);
  assert.equal(missing.status, 0);
  assert.match(missing.output, /sudo apt install bubblewrap socat ripgrep/);
  assert.doesNotMatch(missing.output, /Ready/);

  const refused = setup({ ...all, bwrap: "echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1" });
  assert.equal(refused.status, 0);
  assert.match(refused.output, /setting up uid map: Permission denied[^]*docs\/guide\.md, "If the sandbox does not start"/);
});

test("commits with a warning when there is no word list", () => {
  const repo = repository();
  repo.stage("notes.txt", word);
  const { ok, output } = repo.commit();
  assert.ok(ok, output);
  assert.match(output, /warning: no private word list/);
});

test("refuses a listed word in any case, naming the file but not the word", () => {
  const repo = repository({ words: `# names\n\n${word}\r\n` });
  repo.stage("my notes.txt", `about ${word.toUpperCase()} today\n`);
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /my notes\.txt/);
  assert.doesNotMatch(output, /zorblatt|today/i);
});

test("treats listed words as plain text and ignores comments and empty lines", () => {
  const repo = repository({ words: "# hello\n\n   \nz.rb\n" });
  repo.stage("notes.txt", "# hello\n\nzorb\n");
  const { ok, output } = repo.commit();
  assert.ok(ok, output);
});

test("looks for listed words in what is staged, not the working copy", () => {
  const repo = repository({ words: word });
  repo.stage("notes.txt", word);
  repo.edit("notes.txt", "clean");
  assert.equal(repo.commit().ok, false);

  repo.stage("notes.txt", "clean");
  repo.edit("notes.txt", word);
  const { ok, output } = repo.commit();
  assert.ok(ok, output);
});

const address = ["jane.doe", "example.org"].join("@");
const secretly = /zorblatt|jane\.doe/i;

test("a NUL byte hides nothing, and UTF-16 is read", () => {
  const hidden = { "a.bin": `\0${word}`, "b.txt": `a\0b\n${address}\0c`, "c.txt": Buffer.from(`\ufeff${word}\r\n`, "utf16le") };
  for (const [file, content] of Object.entries(hidden)) {
    const repo = repository({ words: word });
    repo.stage(file, content);
    const { ok, output } = repo.commit();
    assert.equal(ok, false, file);
    assert.ok(output.includes(file), output);
    assert.doesNotMatch(output, secretly);
  }
});

test("refuses private data in file names and commit messages, without printing it", () => {
  for (const text of [word, address]) {
    const named = repository({ words: word });
    named.stage(`about ${text}.txt`, "clean");
    const name = named.commit();
    assert.equal(name.ok, false, text);
    assert.match(name.output, /name of a/);
    assert.doesNotMatch(name.output, /zorblatt/i);

    const repo = repository({ words: word });
    const message = repo.commit(`first line\n\nthanks to ${text}`);
    assert.equal(message.ok, false, text);
    assert.match(message.output, /commit message/);
    assert.doesNotMatch(message.output, secretly);
    const { ok, output } = repo.commit("first line\n\nfine");
    assert.ok(ok, output);
  }
});

test("a push is refused without a word list, and says how to make one", () => {
  const repo = repository();
  assert.ok(repo.commit().ok);
  const { ok, output } = repo.push("HEAD:main");
  assert.equal(ok, false);
  assert.match(output, /private-words/);
  assert.match(output, /one word .*per line/);
  repo.listWords("# none\n");
  assert.ok(repo.push("HEAD:main").ok);
});

test("a push checks every new commit: files, names, messages, authors, merges, tags and branch names", () => {
  // Each made while the hooks were off, as in a rebase.
  const free = (repo: ReturnType<typeof repository>, ...args: string[]) => repo.git("-c", "core.hooksPath=/dev/null", ...args);
  const cases: Record<string, (repo: ReturnType<typeof repository>) => string[]> = {
    "a file that a later commit removes": (repo) => {
      repo.stage("notes.txt", `about ${word}`);
      free(repo, "commit", "-qm", "one");
      repo.git("rm", "-q", "notes.txt");
      free(repo, "commit", "-qm", "two");
      return ["HEAD:main"];
    },
    "a commit that a made-up remote branch holds": (repo) => {
      repo.stage("notes.txt", word);
      free(repo, "commit", "-qm", "one");
      repo.git("update-ref", "refs/remotes/origin/made-up", "HEAD");
      return ["HEAD:main"];
    },
    "a file name": (repo) => {
      repo.git("mv", "package.json", `${word}.json`);
      free(repo, "commit", "-qm", "one");
      return ["HEAD:main"];
    },
    "a message": (repo) => (free(repo, "commit", "-q", "--allow-empty", "-m", `for ${word}`), ["HEAD:main"]),
    "an address in a message": (repo) => (free(repo, "commit", "-q", "--allow-empty", "-m", address), ["HEAD:main"]),
    "an author": (repo) => (free(repo, "commit", "-q", "--allow-empty", "-m", "one", `--author=x <${address}>`), ["HEAD:main"]),
    "a merge that adds something itself": (repo) => {
      repo.git("switch", "-q", "-c", "side");
      free(repo, "commit", "-q", "--allow-empty", "-m", "side");
      repo.git("switch", "-q", "-");
      free(repo, "merge", "-q", "--no-ff", "--no-commit", "side");
      repo.stage("merged.txt", word);
      free(repo, "commit", "-qm", "merge");
      return ["HEAD:main"];
    },
    "a tag's message": (repo) => (repo.git("tag", "-a", "v1", "-m", word), ["v1"]),
    "a branch name": (repo) => (repo.git("branch", word), [`HEAD:refs/heads/${word}`]),
    "a new branch": (repo) => {
      repo.git("switch", "-q", "-c", "other");
      repo.stage("notes.txt", word);
      free(repo, "commit", "-qm", "one");
      return ["other"];
    },
  };
  for (const [name, make] of Object.entries(cases)) {
    const repo = repository({ words: word });
    assert.ok(repo.commit().ok);
    const first = repo.push("HEAD:main");
    assert.ok(first.ok, first.output);
    const refs = make(repo);
    const { ok, output } = repo.push(...refs);
    assert.equal(ok, false, name);
    assert.doesNotMatch(output.replaceAll(/^error: failed.*$/gm, ""), secretly, name);
    // What is on the server already is not checked again, and a branch can be deleted.
    repo.listWords("unrelated");
    if (name.startsWith("an ")) continue;
    const allowed = repo.push(...refs);
    assert.ok(allowed.ok, allowed.output);
    repo.listWords(word);
    repo.git("switch", "-q", "--detach");
    free(repo, "commit", "-q", "--allow-empty", "-m", "clean");
    const next = repo.push("HEAD:refs/heads/next");
    assert.ok(next.ok, `${name} ${next.output}`);
    assert.ok(repo.push(":next").ok);
  }
});

test("skips deletions", () => {
  const repo = repository();
  repo.stage("old.txt", word);
  assert.ok(repo.commit().ok);
  repo.listWords(word);
  repo.git("rm", "--quiet", "old.txt");
  repo.stage("image.bin", Buffer.from("\0clean"));
  const { ok, output } = repo.commit();
  assert.ok(ok, output);
});

test("refuses private data that is staged, giving file and line", () => {
  const repo = repository();
  const address = ["jane.doe", "example.org"].join("@");
  repo.stage("my notes.txt", `first\n${address}\n`);
  repo.edit("my notes.txt", "clean");
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /my notes\.txt:2 email/);
});

test("ignores private data that is not staged", () => {
  const repo = repository();
  repo.stage("notes.txt", "clean");
  repo.edit("notes.txt", ["jane.doe", "example.org"].join("@"));
  const { ok, output } = repo.commit();
  assert.ok(ok, output);
});

test("checks a renamed file under its new name", () => {
  const repo = repository();
  repo.stage("old name.txt", word);
  assert.ok(repo.commit().ok);
  repo.listWords(word);
  repo.git("mv", "old name.txt", "new name.txt");
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /new name\.txt/);
});

test("matches accented words however they are encoded", () => {
  const accented = "Zorbl\u00e4tt"; // invented
  for (const [listed, written] of [["NFC", "NFD"], ["NFD", "NFC"]]) {
    const repo = repository({ words: accented.normalize(listed) });
    repo.stage("notes.txt", accented.toUpperCase().normalize(written));
    const { ok, output } = repo.commit();
    assert.equal(ok, false, `${listed} list, ${written} file\n${output}`);
    assert.match(output, /private word found in: notes\.txt/);
  }
});

test("reads a list with Windows line endings and no final newline", () => {
  const repo = repository({ words: `other\r\n${word}` });
  repo.stage("notes.txt", word);
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /private word found in: notes\.txt/);
});

test("refuses to commit when the word list is UTF-16", () => {
  const repo = repository({ words: Buffer.from(`\ufeff${word}\r\n`, "utf16le") });
  repo.stage("notes.txt", "clean");
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /word list.*UTF-8/);
  assert.doesNotMatch(output, /zorblatt/i);
});

// ":0:foo" means the file "foo" to git, so a file really named that needs care.
test("reads a file named like an index stage", () => {
  const repo = repository({ words: word });
  repo.stage("foo", "clean");
  repo.stage("0:foo", word);
  const { ok, output } = repo.commit();
  assert.equal(ok, false, output);
  assert.match(output, /private word found in: 0:foo/);

  repo.stage("0:foo", ["jane.doe", "example.org"].join("@"));
  assert.match(repo.commit().output, /0:foo:1 email/);
});

test("checks a clean merge too", () => {
  const repo = repository();
  assert.ok(repo.commit().ok);
  repo.git("switch", "--quiet", "-c", "side");
  repo.stage("side.txt", word);
  assert.ok(repo.commit().ok);
  repo.git("switch", "--quiet", "-");
  repo.stage("main.txt", "clean");
  assert.ok(repo.commit().ok);
  repo.listWords(word);
  const { ok, output } = repo.merge("side");
  assert.equal(ok, false, output);
  assert.match(output, /private word found in: side\.txt/);
});
