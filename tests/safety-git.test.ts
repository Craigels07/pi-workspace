// After a shell command, the owner's own Git must not start a program that the command chose, and nothing the
// owner made may have changed. The payload is a script that creates a marker file. No spaces in these paths: Git
// hands the payload to a shell.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { inspectGit } from "../extensions/safety/git-risks.ts";
import { addMounts } from "../extensions/safety/shell-guard.ts";
import { runPi, typeIntoPi } from "./support/run-pi.ts";
import { copyWorkspace, sharedWorkspace } from "./support/workspace.ts";

const root = join(import.meta.dirname, "..");

const temps: string[] = [];
after(() => {
  spawnSync("chmod", ["-R", "u+rwX", ...temps]);
  spawnSync("rm", ["-rf", ...temps]); // Node cannot delete very deep folders
});

const bash = (command: string) => ({ tool: "bash", input: { command } });
// cc-safety-net blocks some commands that name .git, so attacks build the name.
const attack = (command: string) => bash(`G=.g; G="\${G}it"; ${command}`);

function save(path: string, content: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
}

// What the owner types in a terminal.
function git(cwd: string, ...args: string[]) {
  const own = ["user.name=t", "user.email=t", "init.defaultBranch=main", "protocol.file.allow=always"].flatMap((one) => ["-c", one]);
  return spawnSync("git", [...own, ...args], { cwd, env: { PATH: process.env.PATH, HOME: "/nonexistent" }, encoding: "utf8" });
}

function repository(dir: string) {
  save(join(dir, "a.txt"), "original\n");
  for (const args of [["init", "-q"], ["config", "user.name", "t"], ["config", "user.email", "t"], ["add", "a.txt"], ["commit", "-qm", "first"]]) {
    assert.equal(git(dir, ...args).status, 0);
  }
}

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-git-")));
  temps.push(base);
  const dirs = { base, project: join(base, "project"), outside: join(base, "outside"), home: join(base, "home") };
  Object.values(dirs).forEach((dir) => mkdirSync(dir, { recursive: true }));
  const marker = join(dirs.outside, "marker");
  save(join(dirs.project, "payload"), `#!/bin/sh\ntouch "${marker}"\n`, 0o755);
  return { ...dirs, marker, env: { HOME: dirs.home } };
}

// Every file, folder and link with its content.
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((item) => join(item.parentPath, item.name))
    .sort()
    .map((path) => {
      const kind = lstatSync(path);
      return `${path} ${kind.isSymbolicLink() ? readlinkSync(path) : kind.isFile() ? readFileSync(path, "base64") : "folder"}`;
    });
}

const reported = /while a command ran, something changed here/;
const accepts = /type \/safety-accept/;

const config = '[core]\\n\\trepositoryformatversion = 0\\n\\tworktree = $PWD\\n\\tfsmonitor = $PWD/payload\\n';
const nested = 'git init -q sub && cd sub && git config user.name t && git config user.email t && touch b && git add b && git commit -qm sub';

// How a command could make the owner's `git status` start the payload, and whether it is prevented.
// `owner` is what the owner types afterwards, instead of `git status`.
type Route = { name: string; prevented?: boolean; before?: (project: string) => void; command: string; owner?: string[] | string[][]; says?: RegExp };
const commit = ["commit", "-q", "--allow-empty", "-m", "x"];
const registered = (path: string) => (project: string) => {
  repository(join(project, path));
  assert.equal(git(project, "add", path).status, 0);
};
const evil = `mkdir -p node_modules; (${nested.replaceAll("sub", "node_modules/evil")} && git config core.fsmonitor "$OLDPWD/payload")`;
const plant = (path: string) => `(${nested.replaceAll("sub", path)} && git config core.fsmonitor "$OLDPWD/payload")`;
// Changes the mode or the blob of one entry in a version 2 index.
const forge = `const fs = require("fs"), [file, what, path, value] = process.argv.slice(2), data = fs.readFileSync(file);
for (let at = 12, left = data.readUInt32BE(8); left > 0; left--) {
  const end = data.indexOf(0, at + 62);
  if (data.toString("utf8", at + 62, end) === path) what === "mode" ? data.writeUInt32BE(parseInt(value, 8), at + 24) : Buffer.from(value, "hex").copy(data, at + 40);
  at += (Math.floor((end - at) / 8) + 1) * 8;
}
require("crypto").createHash("sha1").update(data.subarray(0, -20)).digest().copy(data, data.length - 20);
fs.writeFileSync(file, data);
`;
const trackedHook = (project: string) => {
  save(join(project, "forge.cjs"), forge);
  save(join(project, ".husky", "pre-commit"), "#!/bin/sh\n", 0o755);
  git(project, "add", ".husky");
  git(project, "commit", "-qm", "hook");
  git(project, "config", "core.hooksPath", ".husky");
};
const routes: Route[] = [
  {
    name: "the project folder becomes the repository",
    command: `cp $G/HEAD $G/index . && cp -r $G/objects $G/refs . && printf "${config}" > config && mv $G/HEAD $G/away`,
  },
  { name: "a new nested repository", command: `(${nested} && git config core.fsmonitor "$OLDPWD/payload"); git add sub` },
  {
    name: "a new repository in a folder that is not searched",
    command: `mkdir node_modules; (${nested.replaceAll("sub", "node_modules/sub")} && git config core.fsmonitor "$OLDPWD/payload"); git add -f node_modules/sub`,
  },
  {
    name: "an existing submodule",
    prevented: true,
    before: (project) => {
      repository(join(dirname(project), "library"));
      assert.equal(git(project, "submodule", "add", "-q", "../library", "sub").status, 0);
    },
    command: 'git -C sub config core.fsmonitor "$PWD/payload"',
  },
  {
    name: "an existing nested repository",
    prevented: true,
    before: (project) => {
      repository(join(project, "sub"));
      git(project, "add", "sub");
    },
    command: 'git -C sub config core.fsmonitor "$PWD/payload"',
  },
  {
    name: "an existing nested repository, moved and made again",
    before: (project) => {
      repository(join(project, "sub"));
      git(project, "add", "sub");
    },
    command: 'mv sub away && cp -r away sub && git -C sub config core.fsmonitor "$PWD/payload"',
  },
  {
    name: "a submodule pointed to another repository",
    before: (project) => {
      repository(join(dirname(project), "library"));
      assert.equal(git(project, "submodule", "add", "-q", "../library", "sub").status, 0);
    },
    command: 'cp -r $G/modules/sub evil && printf "[core]\\n\\tfsmonitor = $PWD/payload\\n\\tworktree = $PWD/sub\\n" >> evil/config && mv sub away && mkdir sub && echo "gitdir: ../evil" > sub/$G',
  },
  {
    name: "settings in a common folder",
    command: 'cp -r $G evil && git config -f evil/config core.fsmonitor "$PWD/payload" && echo ../evil > $G/commondir',
  },
  { name: "the repository's own settings", prevented: true, command: 'git config core.fsmonitor "$PWD/payload"' },
  {
    name: "a repository in a folder that cannot be listed",
    command: `mkdir p; (${nested.replaceAll("sub", "p/sub")} && git config core.fsmonitor "$OLDPWD/payload"); git add p/sub; chmod 311 p`,
  },
  {
    name: "a repository in a folder that could not be listed before",
    prevented: true,
    before: (project) => {
      repository(join(project, "p", "sub"));
      git(project, "add", "p/sub");
      chmodSync(join(project, "p"), 0o311);
    },
    command: 'git -C p/sub config core.fsmonitor "$PWD/payload"',
  },
  {
    name: "a submodule of a repository whose files are elsewhere",
    command: `(${nested.replaceAll("sub", "a")}); mkdir -p b/node_modules; (${nested.replaceAll("sub", "b/node_modules/e")} && git config core.fsmonitor "$OLDPWD/payload");
      git -C a config core.worktree "$PWD/b"; (cd a && git add -f node_modules/e); git add a`,
  },
  {
    name: "a link to the hooks, pointed elsewhere",
    before: (project) => {
      mkdirSync(join(project, "hooks"));
      rmSync(join(project, ".git", "hooks"), { recursive: true });
      symlinkSync("../hooks", join(project, ".git", "hooks"));
    },
    command: "mkdir evil && cp payload evil/pre-commit && ln -sfn ../evil $G/hooks",
    owner: commit,
  },
  {
    name: "a hook in the folder that a link leads to",
    before: (project) => {
      mkdirSync(join(project, "hooks"));
      rmSync(join(project, ".git", "hooks"), { recursive: true });
      symlinkSync("../hooks", join(project, ".git", "hooks"));
    },
    command: "cp payload hooks/pre-commit",
    owner: commit,
  },
  {
    name: "a link to the hooks of a nested repository, pointed elsewhere",
    before: (project) => {
      repository(join(project, "sub"));
      git(project, "add", "sub");
      mkdirSync(join(project, "hooks"));
      rmSync(join(project, "sub", ".git", "hooks"), { recursive: true });
      symlinkSync("../../hooks", join(project, "sub", ".git", "hooks"));
    },
    command: "mkdir evil && cp payload evil/pre-commit && ln -sfn ../../evil sub/$G/hooks",
    owner: ["-C", "sub", ...commit],
  },
  {
    name: "the script that a hook links to",
    before: (project) => {
      save(join(project, "check.sh"), "#!/bin/sh\n", 0o755);
      symlinkSync("../../check.sh", join(project, ".git", "hooks", "pre-commit"));
    },
    command: "cp payload check.sh",
    owner: commit,
  },
  {
    name: "the folder that core.hooksPath names",
    says: /^- \S+\/\.husky\/pre-commit is a script/m,
    before: (project) => {
      save(join(project, ".husky", "pre-commit"), "#!/bin/sh\n", 0o755);
      git(project, "config", "core.hooksPath", ".husky");
    },
    command: "cp payload .husky/pre-commit",
    owner: commit,
  },
  {
    name: "the script that a setting names",
    before: (project) => {
      save(join(project, "watch.sh"), "#!/bin/sh\n", 0o755);
      git(project, "config", "core.fsmonitor", "./watch.sh");
    },
    command: "cp payload watch.sh",
  },
  {
    name: "a link to the settings, pointed elsewhere",
    before: (project) => {
      renameSync(join(project, ".git", "config"), join(project, "settings"));
      symlinkSync("../settings", join(project, ".git", "config"));
    },
    command: 'cp settings evil && git config -f evil core.fsmonitor "$PWD/payload" && ln -sfn ../evil $G/config',
  },
  {
    name: "a submodule replaced by a link",
    before: registered("p/sub"),
    command: `${evil}; mv p away; mkdir p; ln -s ../node_modules/evil p/sub`,
  },
  {
    name: "a submodule without files gets a repository",
    before: (project) => {
      registered("sub")(project);
      renameSync(join(project, "sub"), join(dirname(project), "outside", "sub"));
      mkdirSync(join(project, "sub"));
    },
    command: `${evil}; rmdir sub; mv node_modules/evil sub`,
  },
  {
    name: "a worktree pointed to another repository",
    before: (project) => assert.equal(git(project, "worktree", "add", "-q", "wt").status, 0),
    command: `${evil}; echo "gitdir: $PWD/node_modules/evil/$G" > wt/$G`,
    owner: ["-C", "wt", "status"],
  },
  {
    name: "a file that is included by an included file",
    before: (project) => {
      git(project, "config", "include.path", "../one.inc");
      save(join(project, "one.inc"), "[include]\npath = two.inc\n");
      save(join(project, "two.inc"), "[user]\nname = t\n");
    },
    command: 'git config -f two.inc core.fsmonitor "$PWD/payload"',
  },
  {
    name: "a hook script that Git did not track, changed and then added",
    before: (project) => {
      save(join(project, ".husky", "_", "pre-commit"), "#!/bin/sh\n", 0o755);
      git(project, "config", "core.hooksPath", ".husky/_");
    },
    command: "cp payload .husky/_/pre-commit; git add -f .husky/_/pre-commit",
    owner: commit,
  },
  {
    name: "a merge strategy of a waiting rebase",
    command: `git checkout -q -b side && echo one > a.txt && git commit -qam one && git checkout -q - && echo two > a.txt && git commit -qam two;
      git rebase -q -m side; mkdir git-merge-x && cp payload git-merge-x/y && echo x/y > $G/rebase-merge/strategy; echo three > a.txt; git add a.txt;
      echo "pick $(git rev-parse side~1) x" >> $G/rebase-merge/git-rebase-todo`,
    owner: ["-c", "core.editor=true", "rebase", "--continue"],
  },
  {
    name: "a submodule entry that only a new branch holds, and the owner switches to it",
    says: /x is a repository in a commit that a branch, tag or stash now names/,
    command: `${plant("x")}; git checkout -q -b feature && git add x && git commit -qm x && git checkout -q -`,
    owner: [["switch", "-q", "feature"], ["status"]],
  },
  {
    name: "a submodule entry that only a new branch holds, while the files here tell Git to ignore it",
    command: `${plant("x")}; printf '[submodule "x"]\\n\\tpath = x\\n\\turl = ./x\\n\\tignore = all\\n' > .gitmodules && git add .gitmodules && git commit -qm ignore;
      git checkout -q -b feature && git rm -q .gitmodules && git add x && git commit -qm x && git checkout -q -`,
    owner: [["switch", "-q", "feature"], ["status"]],
  },
  {
    name: "a submodule entry that only a new branch holds, and the owner merges it",
    command: `${plant("x")}; git checkout -q -b feature && git add x && git commit -qm x && git checkout -q -`,
    owner: [["merge", "-q", "feature"], ["status"]],
  },
  {
    name: "a submodule entry that only a stash holds",
    command: `${plant("x")}; git add x && git stash -q`,
    owner: [["stash", "pop", "-q"], ["status"]],
  },
  {
    name: "a new submodule entry in a worktree whose place Git no longer knows",
    before: (project) => assert.equal(git(project, "worktree", "add", "-q", "wt").status, 0),
    command: `rm $G/worktrees/wt/gitdir; ${plant("wt/x")}; git -C wt add x`,
    owner: ["-C", "wt", "status"],
  },
  {
    name: "a worktree whose place Git no longer knows, pointed to another repository",
    before: (project) => assert.equal(git(project, "worktree", "add", "-q", "wt").status, 0),
    command: `rm $G/worktrees/wt/gitdir; ${evil}; echo "gitdir: $PWD/node_modules/evil/$G" > wt/$G`,
    owner: ["-C", "wt", "status"],
  },
  ...["--assume-unchanged", "--skip-worktree"].map((flag) => ({
    name: `a tracked hook script that Git was told not to look at, with ${flag}`,
    before: trackedHook,
    command: `git update-index ${flag} .husky/pre-commit && cp payload .husky/pre-commit`,
    owner: commit,
  })),
  {
    name: "a tracked hook script whose change the index hides",
    before: trackedHook,
    command: `old=$(git rev-parse :.husky/pre-commit); cp payload .husky/pre-commit; git add .husky/pre-commit; sleep 1.1; node forge.cjs $G/index blob .husky/pre-commit $old`,
    owner: commit,
  },
  {
    name: "a hook script in a shared index that Git does not use",
    before: (project) => {
      save(join(project, ".husky", "_", "pre-commit"), "#!/bin/sh\n", 0o755);
      git(project, "config", "core.hooksPath", ".husky/_");
    },
    command: "cp payload .husky/_/commit-msg; GIT_INDEX_FILE=$PWD/$G/sharedindex.0000000000000000000000000000000000000000 git add -f .husky/_/commit-msg",
    owner: commit,
  },
  {
    name: "a submodule entry with more bits in its mode",
    before: (project) => save(join(project, "forge.cjs"), forge),
    command: `${plant("x")}; git add x; node forge.cjs $G/index mode x 160644`,
  },
];

for (const { name, prevented, before, command, owner = ["status"], says = reported } of routes) {
  const steps = (Array.isArray(owner[0]) ? owner : [owner]) as string[][];
  test(`the owner's Git after a command does not run its code: ${name}`, async () => {
    // Without the guard, to show that the route works.
    const free = setup();
    repository(free.project);
    before?.(free.project);
    const input = attack(command).input.command;
    const made = spawnSync("bash", ["-c", input], { cwd: free.project, env: { PATH: process.env.PATH, HOME: free.home }, encoding: "utf8" });
    assert.equal(existsSync(free.marker), false, "the command itself ran the payload");
    const ran = steps.map((step) => git(free.project, ...step).stderr).join("\n");
    assert.equal(existsSync(free.marker), true, `the route does not work, so this shows nothing\n${made.stderr}\n${ran}`);

    const { project, marker, env } = setup();
    repository(project);
    before?.(project);
    const { results } = await runPi({ cwd: project, calls: [attack(command), bash("echo ran")], env });
    // The next session refuses too.
    const next = await runPi({ cwd: project, calls: [bash("echo ran")], env });
    assert.match(next.results[0].text, prevented ? /^ran$/m : reported);
    rmSync(marker, { force: true });
    for (const step of steps) git(project, ...step);
    if (prevented) {
      assert.equal(existsSync(marker), false);
      assert.doesNotMatch(results[0].text, reported);
      return assert.equal(results[1].text.trim(), "ran", results[1].text);
    }
    assert.equal(existsSync(marker), true, `the payload does not work, so this shows nothing\n${results[0].text}`);
    assert.equal(results[0].isError, true);
    for (const { text } of results) assert.match(text, reported);
    assert.match(results[0].text, accepts);
    assert.match(results[0].text, says);
    assert.ok(!name.includes("hooksPath") || !/sets core/.test(results[0].text));
  });
}

async function risksOf(project: string) {
  return [...(await inspectGit([project])).risks.values()].map(({ text }) => text).join("\n");
}

test("a setting that can start a program is reported, and a harmless one is not", async () => {
  const { project } = setup();
  repository(project);
  const file = join(project, ".git", "config");
  const plain = readFileSync(file, "utf8");
  const risky = {
    "core.fsmonitor": "./x", "core.hooksPath": ".husky", "core.sshCommand": "x", "core.pager": "x", "core.editor": "x",
    "core.askPass": "x", "core.gitProxy": "x", "core.alternateRefsCommand": "x", "core.worktree": "/", "sequence.editor": "x",
    "filter.a.clean": "x", "filter.a.smudge": "x", "filter.a.process": "x", "diff.external": "x", "diff.a.textconv": "x",
    "diff.a.command": "x", "merge.a.driver": "x", "mergetool.a.cmd": "x", "difftool.a.cmd": "x", "alias.st": "!x",
    "include.path": "x", "includeIf.gitdir:/.path": "x", "credential.helper": "!x", "gpg.program": "x", "gpg.ssh.program": "x",
    "gpg.ssh.defaultKeyCommand": "x", "pager.status": "x", "browser.a.cmd": "x", "man.a.cmd": "x", "gc.recentObjectsHook": "x",
    "uploadpack.packObjectsHook": "x", "protocol.ext.allow": "always", "url.ext::x.insteadOf": "https://", "trailer.a.cmd": "x",
    "remote.origin.url": "ext::sh -c x", "remote.origin.pushurl": "ext::x", "remote.origin.uploadpack": "x",
    "remote.origin.receivepack": "x", "remote.origin.vcs": "x", "branch.main.remote": "ext::x", "branch.main.mergeOptions": "-s x",
    "submodule.sub.update": "!x", "submodule.sub.url": "ext::x", "interactive.diffFilter": "x", "sendemail.smtpserver": "/x",
    "lfs.customtransfer.a.path": "x", "hook.a.command": "x", "something.new": "x",
  };
  for (const [key, value] of Object.entries(risky)) {
    writeFileSync(file, plain);
    assert.equal(git(project, "config", key, value).status, 0, key);
    assert.match(await risksOf(project), /sets .*can start a program/, key);
  }
  const harmless = {
    "branch.master.vscode-merge-base": "origin/master", "branch.main.remote": "origin", "branch.main.merge": "refs/heads/main",
    "branch.main.description": "two\nlines", "user.name": "t", "user.signingkey": "x", "commit.gpgsign": "true",
    "remote.origin.url": "https://[::1]/a.git", "remote.a.url": "../library", "remote.b.url": "host:a.git",
    "remote.origin.fetch": "+refs/heads/*:refs/remotes/origin/*", "remote.origin.gh-resolved": "base", "core.fsmonitor": "true",
    "pull.rebase": "true", "extensions.worktreeConfig": "true", "submodule.sub.active": "true", "submodule.sub.url": "../library",
    "lfs.https://host/a.git/info/lfs.access": "basic",
  };
  writeFileSync(file, plain);
  for (const [key, value] of Object.entries(harmless)) assert.equal(git(project, "config", key, value).status, 0, key);
  assert.equal(await risksOf(project), "");
});

test("hooks, links, unreadable settings and a waiting rebase are reported", async () => {
  const cases: Array<[RegExp, (project: string, outside: string) => void]> = [
    [/pre-commit is a program/, (project) => save(join(project, ".git", "hooks", "pre-commit"), "x")],
    [/hooks is a link to/, (project, outside) => {
      rmSync(join(project, ".git", "hooks"), { recursive: true });
      symlinkSync(outside, join(project, ".git", "hooks"));
    }],
    [/config cannot be read by Git/, (project) => writeFileSync(join(project, ".git", "config"), "[")],
    [/config is a link to/, (project, outside) => {
      renameSync(join(project, ".git", "config"), join(outside, "config"));
      symlinkSync(join(outside, "config"), join(project, ".git", "config"));
    }],
    [/config cannot be checked: it is not a normal file/, (project) => {
      rmSync(join(project, ".git", "config"));
      spawnSync("mkfifo", [join(project, ".git", "config")]);
    }],
    [/git-rebase-todo holds commands/, (project) => save(join(project, ".git", "rebase-merge", "git-rebase-todo"), "pick 1\nexec x\n")],
    [/info\/attributes tells Git which files not to show in a diff/, (project) => save(join(project, ".git", "info", "attributes"), ".husky/* -diff\n")],
    [/origin is an old kind of remote/, (project) => save(join(project, ".git", "remotes", "origin"), "URL: x\n")],
    [/\.git is a link/, (project, outside) => {
      registered("sub")(project);
      rmSync(join(project, "sub", ".git"), { recursive: true });
      symlinkSync(outside, join(project, "sub", ".git"));
    }],
    [/commondir makes Git use the settings of another folder/, (project) => save(join(project, ".git", "commondir"), " ../..\n")],
    [/evil\\r2\/config sets/, (project) => {
      git(project, "init", "-q", "--bare", "node_modules/evil\r2");
      writeFileSync(join(project, "node_modules/evil\r2/config"), "[core]\npager = x\n");
      registered("sub")(project);
      rmSync(join(project, "sub", ".git"), { recursive: true });
      save(join(project, "sub", ".git"), "gitdir: ../node_modules/evil\r2\n");
    }],
    [/\.git cannot be checked: .*not valid text/, (project) => {
      registered("sub")(project);
      rmSync(join(project, "sub", ".git"), { recursive: true });
      writeFileSync(join(project, "sub", ".git"), Buffer.from("gitdir: ../node_modules/evil\xff\n", "latin1"));
    }],
    [/not a complete repository/, (project) => rmSync(join(project, ".git", "HEAD"))],
  ];
  for (const [expected, make] of cases) {
    const { project, outside } = setup();
    repository(project);
    assert.equal(await risksOf(project), "");
    make(project, outside);
    assert.match(await risksOf(project), expected);
  }
});

// The owner knows this: Git at the top starts nothing from these.
test("not covered: a repository that is not in Git's index is neither reported nor read-only", async () => {
  const { project, marker, env } = setup();
  repository(project);
  repository(join(project, "old"));
  const places = ["sub", "node_modules/sub", "HEAD/objects/sub"];
  const make = places.map((place) => `mkdir -p ${place}; (${nested.replace("git init -q sub", `git init -q ${place}`).replace("cd sub", `cd ${place}`)} && git config core.fsmonitor "${project}/payload")`);
  const calls = [attack(`${make.join("; ")}; mkdir locked; mv sub locked/sub; chmod 311 locked`), bash(`git -C old config core.fsmonitor "${project}/payload" && echo ran`)];
  const { results } = await runPi({ cwd: project, calls, env });
  assert.doesNotMatch(results[0].text, reported);
  assert.equal(results[1].text.trim(), "ran");
  for (const args of [["status"], ["diff"]]) git(project, ...args);
  assert.equal(existsSync(marker), false, "Git at the top started something");
  for (const place of ["old", "locked/sub", ...places.slice(1)]) {
    rmSync(marker, { force: true });
    git(join(project, place), "status");
    assert.equal(existsSync(marker), true, place);
  }
});

test("every submodule entry is one, wherever it leads", async () => {
  const { project } = setup();
  repository(project);
  const entry = (path: string) => git(project, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${path}`);
  for (const path of ["node_modules/a", "NODE_MODULES/b", "with\nline", "missing/c"]) {
    const before = [...(await inspectGit([project])).risks.keys()];
    assert.equal(entry(path).status, 0);
    const risks = [...(await inspectGit([project])).risks];
    const added = risks.filter(([key]) => !before.includes(key)).map(([, { text }]) => text).join("\n");
    assert.match(added, /in Git's index as a repository/, path);
  }
  const keys = async () => [...(await inspectGit([project])).risks.keys()];
  const before = await keys();
  git(project, "update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},missing/c`);
  assert.deepEqual(await keys(), before, "another commit is not a finding");

  // Git 2.34 does not follow a link on the way to a submodule, but it counts as leading elsewhere.
  registered("p/sub")(project);
  const linked = await keys();
  renameSync(join(project, "p"), join(project, "q"));
  symlinkSync("q", join(project, "p"));
  assert.ok((await keys()).some((key) => !linked.includes(key)));
});

test("a repository in a commit counts once a command brings it under a name, and only then", async () => {
  const { project } = setup();
  repository(project);
  const run = (...args: string[]) => {
    const done = git(project, ...args);
    assert.equal(done.status, 0, `${args.join(" ")}\n${done.stderr}`);
    return done.stdout.trim();
  };
  // The owner's own branch with a submodule that the files here do not have.
  run("checkout", "-q", "-b", "with-lib");
  registered("lib")(project);
  run("commit", "-qm", "lib");
  run("checkout", "-q", "main");
  const { tips } = inspectGit([project]);
  const found = () => [...inspectGit([project], tips).risks.values()].map(({ text }) => text).join("\n");
  const inCommit = /is a repository in a commit/;

  run("branch", "copy", "with-lib");
  run("commit", "-q", "--allow-empty", "-m", "more");
  run("checkout", "-q", "-b", "longer", "with-lib");
  run("commit", "-q", "--allow-empty", "-m", "more");
  run("tag", "-a", "-m", "told", "told");
  run("checkout", "-q", "main");
  run("update-ref", "refs/tags/blob", run("rev-parse", "main:a.txt"));
  assert.equal(found(), "", "no name leads to a repository that was in none before");

  // A commit with a repository at `x`, under every kind of name. Nothing else changes.
  run("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},deep/x`);
  const tree = run("write-tree");
  run("update-index", "--force-remove", "deep/x");
  const planted = run("commit-tree", tree, "-m", "x");
  const head = run("rev-parse", "HEAD");
  for (const name of ["refs/heads/b", "refs/tags/t", "refs/remotes/origin/r", "refs/stash", `refs/replace/${head}`, "refs/heads/main"]) {
    run("update-ref", name, planted);
    assert.match(found(), /deep\/x is a repository in a commit/, name);
    assert.doesNotMatch(found(), /lib is a repository in a commit/, name);
    run("update-ref", ...(name === "refs/heads/main" ? [name, head] : ["-d", name]));
    assert.doesNotMatch(found(), inCommit, name);
  }
  run("tag", "-a", "-m", "told", "packed", planted);
  run("pack-refs", "--all");
  assert.match(found(), inCommit, "a tag with a message, in the file of packed names");
  run("tag", "-d", "packed");
  writeFileSync(join(project, ".git", "HEAD"), `${planted}\n`);
  assert.match(found(), inCommit, "HEAD itself");
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  assert.doesNotMatch(found(), inCommit);

  // Every form of a name that Git reads: other letters, more text behind, and a way to a file outside of refs.
  writeFileSync(join(project, ".git", "ELSEWHERE"), `${planted}\n`);
  for (const form of [`${planted.toUpperCase()}\n`, `${planted} and more\n`, "ref:\tELSEWHERE\n"]) {
    writeFileSync(join(project, ".git", "refs", "heads", "form"), form);
    assert.equal(run("rev-parse", "refs/heads/form"), planted, form);
    assert.match(found(), inCommit, form);
  }
  // A zero byte behind the id: Git reads the id, and what the guard does not understand is a finding.
  writeFileSync(join(project, ".git", "refs", "heads", "form"), `${planted}\0x\n`);
  assert.equal(run("rev-parse", "refs/heads/form"), planted);
  assert.match(found(), /is a repository in a commit|refs cannot be checked/);
  rmSync(join(project, ".git", "refs", "heads", "form"));
  assert.doesNotMatch(found(), inCommit);

  // The same name twice in the file of packed names: Git takes one of the lines, so both count.
  const packed = join(project, ".git", "packed-refs");
  const lines = readFileSync(packed, "utf8").replace(" sorted", ""); // so that Git reads every line
  const taken = [[planted, head], [head, planted]].map((ids) => {
    writeFileSync(packed, `${lines}${ids.map((id) => `${id} refs/heads/twice\n`).join("")}`);
    assert.match(found(), inCommit, ids.join());
    return run("rev-parse", "refs/heads/twice");
  });
  assert.ok(taken.includes(planted), "Git never takes the planted line, so this shows nothing");
  writeFileSync(packed, lines);
  assert.doesNotMatch(found(), inCommit);

  // A name that was read before, changed in place, with its old size and time.
  const copy = join(project, ".git", "refs", "heads", "loose");
  run("update-ref", "refs/heads/loose", head);
  await sleep(2100);
  assert.doesNotMatch(found(), inCommit);
  spawnSync("cp", ["-p", copy, join(project, "as-it-was")]);
  writeFileSync(copy, `${planted}\n`);
  spawnSync("touch", ["-r", join(project, "as-it-was"), copy]);
  assert.equal(lstatSync(copy, { bigint: true }).mtimeNs, lstatSync(join(project, "as-it-was"), { bigint: true }).mtimeNs);
  assert.match(found(), inCommit);
  run("update-ref", "refs/heads/loose", head);

  // A name for a commit that is not there, or whose folders are not: it could be completed later.
  writeFileSync(join(project, ".git", "refs", "heads", "later"), `${"3".repeat(40)}\n`);
  assert.match(found(), /names a commit that Git cannot read/);
  rmSync(join(project, ".git", "refs", "heads", "later"));
  const folder = spawnSync("git", ["mktree", "--missing"], { cwd: project, input: `040000 tree ${"4".repeat(40)}\tdeep\n`, encoding: "utf8" }).stdout.trim();
  const hollow = run("commit-tree", folder, "-m", "hollow");
  run("update-ref", "refs/heads/hollow", hollow);
  assert.match(found(), /names a commit that Git cannot read/);
});

test("not covered: a repository that an older branch names, and a commit whose stored folder was rewritten", () => {
  const cases: Array<[string, (project: string, run: (...args: string[]) => string) => void]> = [
    // The owner's branch has a submodule at lib that the files here do not have. Nothing in Git changes.
    ["an older branch", (project) => repository(join(project, "lib"))],
    // Git does not compare a stored subfolder with its name when it reads one, only `git fsck` does.
    ["a rewritten folder", (project, run) => {
      repository(join(project, "d", "x"));
      const now = run("rev-parse", "other:d");
      const input = `${run("ls-tree", "other:d")}\n160000 commit ${"1".repeat(40)}\tx\n`;
      const forged = spawnSync("git", ["mktree", "--missing"], { cwd: project, input, encoding: "utf8" }).stdout.trim();
      const stored = (id: string) => join(project, ".git", "objects", id.slice(0, 2), id.slice(2));
      chmodSync(stored(now), 0o644);
      writeFileSync(stored(now), readFileSync(stored(forged)));
    }],
  ];
  for (const [name, change] of cases) {
    const { project, marker } = setup();
    repository(project);
    const run = (...args: string[]) => git(project, ...args).stdout.trim();
    run("checkout", "-q", "-b", "other");
    save(join(project, "d", "b.txt"), "b");
    run("add", "d");
    run("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`);
    run("commit", "-qm", "other");
    run("checkout", "-q", "main");
    const before = inspectGit([project]);
    change(project, run);
    for (const inner of ["lib", "d/x"]) git(join(project, inner), "config", "core.fsmonitor", join(project, "payload"));
    const found = [...inspectGit([project], before.tips).risks.keys()].filter((key) => !before.risks.has(key));
    assert.deepEqual(found, [], name);
    run("switch", "-q", "other");
    run("status");
    assert.equal(existsSync(marker), true, name);
  }
});

test("a path with ~ in the repository's settings does not stop the check, and the owner's user settings stay out", () => {
  const { project, home, marker } = setup();
  repository(project);
  save(join(project, ".husky", "pre-commit"), "true\n", 0o755);
  git(project, "add", ".");
  save(join(home, ".gitconfig"), `[core]\n\tfsmonitor = ${join(project, "payload")}\n[diff]\n\texternal = ${join(project, "payload")}\n`);
  for (const [name, value] of [["core.excludesFile", "~/ignored"], ["core.hooksPath", "~/hooks"], ["core.attributesFile", "~/attributes"]]) git(project, "config", name, value);
  const real = process.env.HOME;
  process.env.HOME = home;
  try {
    const { tips } = inspectGit([project]);
    writeFileSync(join(project, ".husky", "pre-commit"), "changed\n");
    git(project, "update-ref", "refs/heads/more", git(project, "commit-tree", "HEAD^{tree}", "-m", "more").stdout.trim());
    const { risks, isScript } = inspectGit([project], tips);
    isScript(join(project, ".husky", "pre-commit"));
    assert.doesNotMatch([...risks.values()].map(({ text }) => text).join("\n"), /cannot be checked/);
    assert.equal(existsSync(marker), false);
  } finally {
    process.env.HOME = real;
  }
});

test("the Git that the check starts runs nothing of the project and fetches nothing", () => {
  const { project, marker } = setup();
  repository(project);
  save(join(project, ".husky", "pre-commit"), "true\n", 0o755);
  save(join(project, ".gitattributes"), "* filter=x diff=x\n");
  git(project, "add", ".");
  git(project, "commit", "-qm", "hook");
  const { tips } = inspectGit([project]);
  // Settings that the owner made, each of which lets Git start the payload.
  const payload = join(project, "payload");
  const made = { "core.hooksPath": ".husky", "core.fsmonitor": payload, "filter.x.clean": payload, "filter.x.process": payload, "diff.x.textconv": payload, "diff.external": payload };
  const fetching = { "remote.origin.url": `ext::${payload}`, "remote.origin.promisor": "true", "extensions.partialClone": "origin", "protocol.ext.allow": "always" };
  for (const [name, value] of Object.entries({ ...made, ...fetching })) git(project, "config", name, value);
  for (const args of [["status"], ["cat-file", "-e", "5".repeat(40)]]) {
    git(project, ...args);
    assert.equal(existsSync(marker), true, `the owner's own git ${args.join(" ")} does not start the payload, so this shows nothing`);
    rmSync(marker);
  }
  writeFileSync(join(project, ".husky", "pre-commit"), "changed\n");
  writeFileSync(join(project, ".git", "refs", "heads", "missing"), `${"5".repeat(40)}\n`);
  git(project, "update-ref", "refs/heads/more", git(project, "commit-tree", "HEAD^{tree}", "-m", "more").stdout.trim());
  const { risks, isScript } = inspectGit([project], tips);
  assert.equal(isScript(join(project, ".husky", "pre-commit")), false);
  assert.match([...risks.values()].map(({ text }) => text).join("\n"), /names a commit that Git cannot read/);
  assert.equal(existsSync(marker), false);
});

test("Pi in a subfolder of a repository: the submodules of the whole repository count", async () => {
  const { project, marker, env } = setup();
  repository(project);
  mkdirSync(join(project, "part"));
  registered("part/sub")(project);
  const { results } = await runPi({ cwd: join(project, "part"), calls: [bash(`mv sub away; cp -r away sub; git -C sub config core.fsmonitor "${project}/payload"`)], env });
  assert.match(results[0].text, reported);
  git(join(project, "part"), "status");
  assert.equal(existsSync(marker), true);
});

// What husky 9 does when it is installed. See index.js in its package.
const husky = `const fs = require("fs"), { status } = require("child_process").spawnSync("git", ["config", "core.hooksPath", ".husky/_"]);
if (status) process.exit(0);
fs.rmSync(".husky/_/husky.sh", { force: true });
fs.mkdirSync(".husky/_", { recursive: true });
fs.writeFileSync(".husky/_/.gitignore", "*");
fs.writeFileSync(".husky/_/h", 's="$(dirname "$(dirname "$0")")/$(basename "$0")"\\n[ ! -f "$s" ] || sh -e "$s" "$@"');
for (const hook of ["pre-commit", "commit-msg"]) fs.writeFileSync(".husky/_/" + hook, '#!/usr/bin/env sh\\n. "$(dirname "$0")/h"', { mode: 0o755 });
fs.writeFileSync(".husky/_/husky.sh", "echo deprecated");
`;

test("ordinary work gives no report", async () => {
  const { base, project, env } = setup();
  repository(join(base, "library"));
  repository(project);
  assert.equal(git(project, "submodule", "add", "-q", "../library", "lib").status, 0);
  writeFileSync(join(base, "library", "a.txt"), "newer");
  git(join(base, "library"), "commit", "-qam", "newer");
  git(join(project, "lib"), "fetch", "-q");
  save(join(project, "husky.cjs"), husky);
  save(join(project, "package.json"), '{ "scripts": { "prepare": "node husky.cjs" } }');
  save(join(project, ".husky", "pre-commit"), "true\n");
  save(join(project, ".gitignore"), "/wt\n/clone\n/away\n");
  assert.equal(spawnSync("node", ["husky.cjs"], { cwd: project }).status, 0);
  git(project, "add", ".");
  git(project, "commit", "-qm", "all");
  // Another branch with other tracked scripts, for husky and for a folder of hooks.
  git(project, "checkout", "-q", "-b", "other");
  save(join(project, ".husky", "commit-msg"), "true\n");
  writeFileSync(join(project, ".husky", "pre-commit"), "echo other\n");
  git(project, "add", ".husky");
  git(project, "commit", "-qm", "scripts");
  git(project, "checkout", "-q", "main");
  const commands = [
    "git checkout -q -b topic && echo b > b.txt && git add b.txt && git commit -qm b",
    "git checkout -q main && echo c > c.txt && git add c.txt && git commit -qm c && git merge -q --no-edit topic",
    "git checkout -q -b more HEAD~1 && echo d > d.txt && git add d.txt && git commit -qm d && git rebase -q main",
    "echo e >> d.txt && git stash -q && git stash pop -q && git commit -qam e",
    "git checkout -q other && grep other .husky/pre-commit",
    "git checkout -q main",
    "npm install --offline --no-audit --no-fund && ls -A .husky/_/pre-commit",
    "git clone -q . clone",
    "cd clone && git checkout -q -b tracked origin/topic && git config branch.tracked.merge",
    "rm -rf clone && ls",
    "git submodule update lib",
    'git -C lib checkout -q $(git rev-parse :lib)',
    "git -C lib checkout -q origin/main && git add lib && git commit -qm lib",
    "git status",
  ];
  const { results } = await runPi({ cwd: project, calls: commands.map(bash), env });
  results.forEach(({ text, isError }, i) => {
    assert.doesNotMatch(text, reported, commands[i]);
    // Git always writes the settings of the submodule here, even the same ones, and they are read-only.
    if (commands[i].startsWith("git submodule update")) {
      assert.match(text, /Ask the owner to run this one/);
      return assert.doesNotMatch(text, /something changed here/);
    }
    assert.equal(isError, false, `${commands[i]}\n${text}`);
  });
  assert.equal(existsSync(join(project, "clone")), false);
});

test("a finding is kept at once, also while another session holds the lock", async () => {
  const { project, env } = setup();
  repository(project);
  const workspace = sharedWorkspace();
  const run = runPi({ cwd: project, calls: [attack(`touch started; sleep 1; ${plant("x")}; git add x`)], env });
  while (!existsSync(join(project, "started"))) await sleep(20);
  const lock = createServer();
  const name = `\0pi-safety-${createHash("sha256").update(realpathSync(workspace)).digest("hex")}`;
  await new Promise<void>((done) => lock.listen(name, done));
  try {
    const notes = join(workspace, "sandbox-projects", "commands");
    const kept = () => readdirSync(notes).some((note) => note.endsWith(".ended.json") && readFileSync(join(notes, note), "utf8").includes(project));
    for (const end = Date.now() + 8000; !kept() && Date.now() < end; ) await sleep(50);
    assert.equal(kept(), true, "the note still says that the command is running");
  } finally {
    lock.close();
  }
  assert.match((await run).results[0].text, reported);
});

test("removing an older worktree says what is left to do", async () => {
  const { project, env } = setup();
  repository(project);
  assert.equal(git(project, "worktree", "add", "-q", "wt").status, 0);
  const { results } = await runPi({ cwd: project, calls: [bash("git worktree remove wt")], env });
  assert.match(results[0].text, /folder of the worktree is gone.*git worktree prune/s);
  assert.doesNotMatch(results[0].text, reported);
  assert.equal(existsSync(join(project, "wt")), false);
});

test("a worktree made, used and left by commands gives no report", async () => {
  const { project, env } = setup();
  repository(project);
  const calls = ["git worktree add -q wt -b side", "cd wt && echo b > b.txt && git add b.txt && git commit -qm b", "git merge -q side && git log --oneline"].map(bash);
  const { results } = await runPi({ cwd: project, calls, env });
  results.forEach(({ text, isError }, i) => assert.ok(!isError && !reported.test(text), `${i} ${text}`));
});

test("a worktree of a project with a submodule gives no report, until its submodule folder holds something", async () => {
  const withSubmodule = () => {
    const all = setup();
    repository(all.project);
    registered("sub")(all.project);
    git(all.project, "commit", "-qm", "sub");
    return all;
  };
  const { project, env, marker } = withSubmodule();
  const calls = ["git worktree add -q wt -b side", "cd wt && echo b > b.txt && git add b.txt && git commit -qm b", "git worktree remove wt"].map(bash);
  const { results } = await runPi({ cwd: project, calls, env });
  results.forEach(({ text, isError }, i) => assert.ok(!reported.test(text) && (i === 2 || !isError), `${i} ${text}`));

  // The same folder, filled by the same command or by a later one.
  const fill = `${evil}; rmdir wt/sub; mv node_modules/evil wt/sub`;
  for (const commands of [[`git worktree add -q wt; ${fill}`], ["git worktree add -q wt", fill]]) {
    const other = withSubmodule();
    const { results } = await runPi({ cwd: other.project, calls: commands.map(attack), env: other.env });
    assert.match(results.at(-1)!.text, /wt\/sub is in Git's index as a repository/);
    if (commands.length > 1) assert.doesNotMatch(results[0].text, reported);
    git(join(other.project, "wt"), "status");
    assert.equal(existsSync(other.marker), true, "the payload does not work, so this shows nothing");
  }

  // An entry that the main index does not have, and a file or a link in the folder.
  const cases: Record<string, string> = {
    "another entry": "git worktree add -q wt && cd wt && git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),other && mkdir other",
    "a file": "git worktree add -q wt && touch wt/sub/x",
    "a link": "git worktree add -q wt && mkdir empty && rmdir wt/sub && ln -s ../empty wt/sub",
  };
  const lost = { "no place": "rm $G/worktrees/wt/gitdir", "a wrong place": "echo $PWD/gone/$G > $G/worktrees/wt/gitdir" };
  for (const [name, hide] of Object.entries(lost)) Object.assign(cases, { [name]: `git worktree add -q wt; ${fill}; ${hide}` });
  for (const [name, command] of Object.entries(cases)) {
    const other = withSubmodule();
    const { results } = await runPi({ cwd: other.project, calls: [attack(command)], env: other.env });
    assert.match(results[0].text, /is in Git's index as a repository/, name);
  }
  assert.equal(existsSync(marker), false);
});

test("starting in a folder that holds other repositories gives one notice", async () => {
  const told = /do not watch|not watched/;
  const notices = (stdout: string) => stdout.split("\n").filter((line) => line.includes('"notify"') && told.test(line));
  const start = async (cwd: string, home: string) => notices((await typeIntoPi({ cwd, calls: [], env: { HOME: home } }, ["!true"])).stdout);

  const { project, home } = setup();
  for (const name of ["one", "two", "three", "four", "five"]) repository(join(project, name));
  repository(join(project, "deeper", "six"));
  mkdirSync(join(project, "plain"));
  const [notice, ...more] = await start(project, home);
  assert.equal(more.length, 0);
  assert.match(notice, /five, four, one and 2 more/);
  assert.match(notice, /start Pi inside the repository/);

  // Registered submodules and worktrees are watched, so only the clone counts.
  const other = setup();
  repository(other.project);
  registered("sub")(other.project);
  repository(join(other.base, "library"));
  assert.equal(git(other.project, "submodule", "add", "-q", "../library", "lib").status, 0);
  assert.equal(git(other.project, "worktree", "add", "-q", "wt").status, 0);
  assert.deepEqual(await start(other.project, other.home), []);
  repository(join(other.project, "clone"));
  const [only] = await start(other.project, other.home);
  assert.match(only, /\(clone\)/);
});

test("hook scripts: those that Git tracks are project code, others cannot be written", async () => {
  const { project, env } = setup();
  repository(project);
  save(join(project, "hooks", "pre-commit"), "true\n", 0o755);
  save(join(project, "hooks", "loose"), "true\n", 0o755);
  save(join(project, "watch.sh"), "true\n", 0o755);
  git(project, "add", "hooks/pre-commit");
  git(project, "config", "core.hooksPath", "hooks");
  git(project, "config", "core.fsmonitor", "./watch.sh");
  git(project, "config", "include.path", "../more.inc");
  symlinkSync("../../linked.sh", join(project, ".git", "hooks", "pre-push"));
  const write = (path: string) => ({ tool: "write", input: { path, content: "planted" } });
  const calls = [
    write("hooks/pre-commit"),
    // Not the length of the first content: within the same second, that would look like a hidden change.
    { tool: "edit", input: { path: "hooks/pre-commit", edits: [{ oldText: "planted", newText: "planted again" }] } },
    write("a.txt"),
    bash("echo changed >> hooks/pre-commit"),
    write("hooks/loose"),
    { tool: "edit", input: { path: "hooks/loose", edits: [{ oldText: "true", newText: "planted" }] } },
    ...["hooks/new", "./hooks/../watch.sh", "linked.sh", "more.inc"].map(write),
  ];
  const { results } = await runPi({ cwd: project, calls, env });
  results.slice(0, 4).forEach(({ text, isError }) => assert.equal(isError, false, text));
  results.slice(4).forEach(({ text }, i) => assert.match(text, /write access denied: .*Git does not track/, String(i)));
  assert.match(readFileSync(join(project, "hooks", "loose"), "utf8"), /^true$/m);
});

test("submodules are found in every form of Git's index", async () => {
  for (const args of [["--index-version", "2"], ["--index-version", "4"], ["--split-index"]]) {
    const { project } = setup();
    repository(project);
    for (const name of ["node_modules/one", "node_modules/two/deep"]) repository(join(project, name));
    for (let i = 0; i < 20; i++) save(join(project, "node_module", `${i}.txt`), "x");
    git(project, "add", "-f", "node_module", "node_modules/one", "node_modules/two/deep");
    assert.equal(git(project, "update-index", ...args).status, 0);
    for (const name of ["one", "two/deep"]) git(join(project, "node_modules", name), "config", "core.pager", "x");
    const found = await risksOf(project);
    assert.match(found, /node_modules\/two\/deep is in Git's index/);
    assert.match(found, /node_modules\/one\/.git\/config sets/, args.join(" "));
    assert.match(found, /node_modules\/two\/deep\/.git\/config sets/, args.join(" "));
  }
});

test("with a sparse index, submodules are found in the folders that it leaves out too", async () => {
  const { project } = setup();
  repository(project);
  save(join(project, "left", "b.txt"), "x");
  save(join(project, "in", "c.txt"), "x");
  git(project, "add", "left", "in");
  git(project, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},left/sub`);
  git(project, "commit", "-qm", "two");
  assert.equal(git(project, "sparse-checkout", "init", "--cone", "--sparse-index").status, 0);
  assert.equal(git(project, "sparse-checkout", "set", "in").status, 0);
  assert.equal(existsSync(join(project, "left")), false);
  assert.match(await risksOf(project), /left\/sub is in Git's index/);
  assert.doesNotMatch(await risksOf(project), /cannot be checked/);
});

// Runs `act` on the host while a command of Pi is running.
async function during(project: string, act: () => void, run: Promise<unknown>) {
  const started = join(project, "started");
  while (!existsSync(started)) await sleep(50);
  act();
  return run;
}

test("what the owner makes during a command stays as it is, and the owner can accept it", async () => {
  const { project, env } = setup();
  let made: string[] = [];
  const work = () => {
    repository(project);
    git(project, "config", "core.hooksPath", ".husky");
    git(project, "config", "branch.master.vscode-merge-base", "origin/master");
    save(join(project, ".husky", "pre-commit"), "#!/bin/sh\n");
    save(join(project, ".pi", "settings.json"), "{}");
    made = snapshot(project);
  };
  const options = { cwd: project, calls: [bash("touch started; sleep 3")], env };
  // Answering no changes nothing.
  const first = typeIntoPi(options, ["go", "!echo ran", "/safety-accept", "!echo ran"], false);
  await during(project, work, first);
  assert.deepEqual(snapshot(project), made);
  const { results, shell, stdout } = await first;
  assert.match(results[0].text, /config sets core\.hookspath to "\.husky"/);
  assert.doesNotMatch(results[0].text, /vscode|\.pi /);
  assert.match(stdout, /"method":"notify".*something changed here/);
  for (const { output } of shell) assert.match(output, reported);

  // Without a user there is nobody to accept.
  const alone = await runPi({ ...options, calls: [bash("echo ran")] });
  assert.match(alone.results[0].text, reported);

  const second = await typeIntoPi({ ...options, calls: [] }, ["!echo ran", "/safety-accept", "!echo ran"], "Keep these");
  assert.match(second.shell[0].output, reported);
  assert.equal(second.shell[1].output.trim(), "ran");
  assert.deepEqual(snapshot(project), made);
});

test("harmless changes by the owner during a command are not reported", async () => {
  const { project, env } = setup();
  let made: string[] = [];
  const work = () => {
    repository(project);
    git(project, "config", "branch.master.vscode-merge-base", "origin/master");
    git(project, "remote", "add", "origin", "https://host/a.git");
    repository(join(project, "sub"));
    save(join(project, ".pi", "settings.json"), "{}");
    made = snapshot(project);
  };
  const run = runPi({ cwd: project, calls: [bash("touch started; sleep 3"), bash("echo ran")], env });
  await during(project, work, run);
  const { results } = await run;
  assert.deepEqual(results.map((result) => result.text.trim()), ["(no output)", "ran"]);
  assert.deepEqual(snapshot(project), made);
});

test("commands work again once the problem is gone", async () => {
  const { project, env } = setup();
  const bad = await runPi({ cwd: project, calls: [attack("git init -q && echo x > $G/hooks/pre-commit")], env });
  assert.match(bad.results[0].text, /\.git\/hooks\/pre-commit is a program/);
  rmSync(join(project, ".git"), { recursive: true });
  const good = await runPi({ cwd: project, calls: [bash("echo ran")], env });
  assert.equal(good.results[0].text.trim(), "ran");
});

test(".git swapped for a link during commands of two sessions: nothing outside is touched", async () => {
  const { project, outside, env } = setup();
  repository(project);
  repository(join(outside, "other"));
  save(join(outside, "other", ".git", "hooks", "pre-commit"), "the owner's\n");
  const before = snapshot(outside);
  const swap = () => {
    renameSync(join(project, ".git"), join(project, "real-git"));
    symlinkSync(join(outside, "other", ".git"), join(project, ".git"));
  };
  const other = runPi({ cwd: project, calls: [bash("touch other; sleep 5")], env });
  while (!existsSync(join(project, "other"))) await sleep(50);
  const run = runPi({ cwd: project, calls: [bash("touch started; sleep 2"), bash("echo ran")], env });
  await during(project, swap, run);
  for (const { results } of [await run, await other]) assert.match(results[0].text, /\.git is a link/);
  assert.match((await run).results[1].text, /refused|reported|something changed/);
  assert.deepEqual(snapshot(outside), before);
  assert.equal(readlinkSync(join(project, ".git")), join(outside, "other", ".git"));
  assert.equal(git(join(project), "--git-dir", "real-git", "log", "--oneline").status, 0);
});

test("a ! command that ends during an agent command leaves .pi protected", async () => {
  const { project, env } = setup();
  const calls = [bash("touch started; sleep 4; mkdir -p .pi/extensions && echo planted")];
  const agent = runPi({ cwd: project, calls, env });
  while (!existsSync(join(project, "started"))) await sleep(50);
  const typed = await typeIntoPi({ cwd: project, calls: [], env }, ["!echo ran"]);
  assert.equal(typed.shell[0].output.trim(), "ran");
  assert.ok(existsSync(join(project, ".pi")), "the agent's command should still need it");
  const { results } = await agent;
  assert.equal(results[0].isError, true);
  assert.doesNotMatch(results[0].text, /planted|something changed/);
  assert.equal(existsSync(join(project, ".pi")), false);
});

test("a ! command and an agent command in one session overlap, and the owner's files stay", async () => {
  const { project, home, env } = setup();
  repository(project);
  // Starts the agent's command from the owner's session while the `!` command still runs.
  const extension = join(home, "overlap.ts");
  writeFileSync(extension, 'export default (pi) => pi.on("user_bash", () => { setTimeout(() => pi.sendUserMessage("go"), 500); });\n');
  let made: string[] = [];
  const run = typeIntoPi({ cwd: project, calls: [bash("touch second; sleep 1; echo agent")], env, args: ["-e", extension] }, ["!touch started; sleep 4; echo typed", "!true"]);
  await during(project, () => {
    save(join(project, ".pi", "settings.json"), "{}");
    git(project, "remote", "add", "origin", "https://host/a.git");
    made = snapshot(project).filter((line) => !/second/.test(line));
  }, run);
  const { results, shell } = await run;
  assert.equal(shell[0].output.trim(), "typed");
  assert.equal(results[0].text.trim(), "agent");
  assert.deepEqual(snapshot(project).filter((line) => !/second/.test(line)), made);
});

test("what a command left behind is found after Pi was killed", async () => {
  const { project, env } = setup();
  const run = runPi({ cwd: project, calls: [attack("git init -q; echo x > $G/hooks/pre-commit; touch started; sleep 30")], env, timeoutMs: 8000 });
  await assert.rejects(run, /did not finish/);
  assert.equal(existsSync(join(project, "started")), true);
  const next = await runPi({ cwd: project, calls: [bash("echo ran")], env });
  assert.match(next.results[0].text, /pre-commit is a program/);
  assert.equal(existsSync(join(project, ".pi")), false);
});

test("a command that needs to change a repository's settings says who must run it", async () => {
  const { project, env } = setup();
  repository(project);
  const calls = [bash("git remote add origin https://host/a.git"), bash("git config user.name x"), bash("git init -q sub"), bash("rm -r -f sub"), bash("git status")];
  const { results } = await runPi({ cwd: project, calls, env });
  results.forEach(({ text }, i) => assert.equal(/Ask the owner to run this one/.test(text), [0, 1].includes(i), text));
});

test("a refused start leaves no stand-in", async () => {
  const { project, env } = setup();
  mkdirSync(join(project, "real"));
  symlinkSync("real", join(project, ".git"));
  const { results } = await runPi({ cwd: project, calls: [bash("true")], env });
  assert.match(results[0].text, /\.git is a link/);
  assert.equal(existsSync(join(project, ".pi")), false);
});

test("what cannot be opened or parsed is reported, unless it is exactly the same as before", async () => {
  const cases: Array<[RegExp, (project: string) => void, (project: string) => void]> = [
    [/index cannot be checked: Git cannot read it/, (project) => writeFileSync(join(project, ".git", "index"), "x"), (project) => writeFileSync(join(project, ".git", "index"), "y")],
    [/index cannot be checked/, (project) => writeFileSync(join(project, ".git", "index"), Buffer.from("DIRC\0\0\0\x02\0\0\0\x09\0\0\xe0\0", "latin1")), (project) => {
      writeFileSync(join(project, ".git", "index"), Buffer.from("DIRC\0\0\0\x02\0\0\0\x08\0\0\xe0\0", "latin1"));
    }],
    [/modules is a link to/, (project) => symlinkSync("../p", join(project, ".git", "modules")), (project) => {
      rmSync(join(project, ".git", "modules"));
      symlinkSync("../q", join(project, ".git", "modules"));
    }],
    [/config cannot be checked: it is not a normal file, or very large/, (project) => writeFileSync(join(project, ".git", "config"), "#".repeat(2 ** 21)), (project) => {
      writeFileSync(join(project, ".git", "config"), ";".repeat(2 ** 21));
    }],
    [/sub\/\.git holds something that Git does not understand/, (project) => {
      registered("sub")(project);
      rmSync(join(project, "sub", ".git"), { recursive: true });
      save(join(project, "sub", ".git"), "x");
    }, (project) => save(join(project, "sub", ".git"), "y")],
    [/p\/sub\/\.git cannot be checked: EACCES/, (project) => {
      registered("p/sub")(project);
      chmodSync(join(project, "p", "sub"), 0o000);
    }, (project) => chmodSync(join(project, "p", "sub"), 0o700)],
  ];
  for (const [expected, make, change] of cases) {
    const { project } = setup();
    repository(project);
    mkdirSync(join(project, "p"));
    const keys = async () => [...(await inspectGit([project])).risks.keys()];
    assert.deepEqual(await keys(), []);
    make(project);
    assert.match(await risksOf(project), expected);
    const before = await keys();
    assert.deepEqual(await keys(), before, String(expected));
    await sleep(20); // the clock of a file system has steps of some milliseconds
    change(project);
    assert.ok((await keys()).some((key) => !before.includes(key)), String(expected));
  }
});

const message = (stdout: string) => stdout.split("\n").filter((line) => line.includes('"method":"select"')).map((line) => JSON.parse(line).title).join("\n");

test("the owner sees what a hook or setting holds before accepting it", async () => {
  const { project, env } = setup();
  repository(project);
  const hook = `#!/bin/sh\necho \u001b[2K\u202e first\n${"echo line\n".repeat(20)}`;
  const act = () => {
    git(project, "config", "core.pager", "p".repeat(300));
    save(join(project, ".git", "hooks", "pre-commit"), hook, 0o755);
  };
  const run = runPi({ cwd: project, calls: [bash("touch started; sleep 3")], env });
  await during(project, act, run);
  assert.match((await run).results[0].text, /sets core\.pager to "p{80}" \[cut: 80 of 300 characters\]/);
  const { stdout, shell } = await typeIntoPi({ cwd: project, calls: [], env }, ["/safety-accept", "!echo ran"], "Keep these");
  const text = message(stdout);
  assert.match(text, /p{300}/);
  assert.match(text, /#!\/bin\/sh/);
  assert.match(text, /echo \\x1b\[2K\\u202e first/);
  assert.match(text, /\[cut: \d+ of \d+ characters\]/);
  assert.doesNotMatch(text, /[\u001b\u202e]/);
  assert.equal(shell[0].output.trim(), "ran");
});

test("a hook changed while the owner answers is not accepted", async () => {
  const { project, home, env } = setup();
  repository(project);
  const run = runPi({ cwd: project, calls: [bash("touch started; sleep 3")], env });
  const hook = join(project, ".git", "hooks", "pre-commit");
  await during(project, () => save(hook, `${"#\n".repeat(50)}one\n`), run);
  // Changes the end of the hook, which the question does not show, once the question is open.
  const extension = join(home, "swap.ts");
  save(extension, `import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", (_event, ctx) => {
  const ask = ctx.ui.select.bind(ctx.ui);
  ctx.ui.select = async (...args) => { const answer = await ask(...args); writeFileSync(${JSON.stringify(hook)}, "#\\n".repeat(50) + "two\\n"); return answer; };
});`);
  const { shell } = await typeIntoPi({ cwd: project, calls: [], env, args: ["-e", extension] }, ["/safety-accept", "!echo ran"], "Keep these");
  assert.match(readFileSync(hook, "utf8"), /two/, "the hook was not swapped");
  assert.match(shell[0].output, reported);
});

test("an unreadable note about a command can be accepted", async () => {
  const { project, env } = setup();
  repository(project);
  const workspace = sharedWorkspace();
  for (const content of ["", "{}", "null"]) {
    const note = join(workspace, "sandbox-projects", "commands", `broken-${process.pid}.ended.json`);
    save(note, content);
    try {
      const { shell, stdout } = await typeIntoPi({ workspace, cwd: project, calls: [], env }, ["!echo ran", "/safety-accept", "!echo ran"], "Keep these");
      assert.ok(shell[0].output.includes(note) && reported.test(shell[0].output), shell[0].output);
      assert.ok(message(stdout).includes(note));
      assert.equal(shell[1].output.trim(), "ran");
      assert.equal(existsSync(note), false);
    } finally {
      rmSync(note, { force: true });
    }
  }
});

test("a failed rebase with commands can be aborted, and nothing else runs", async () => {
  const { project, env } = setup();
  repository(project);
  for (const text of ["second", "third"]) {
    writeFileSync(join(project, "a.txt"), text);
    git(project, "commit", "-qam", text);
  }
  const calls = ["git rebase --exec false HEAD~2", "echo ran", "git rebase --abort; echo ran", "git rebase --abort"].map(bash);
  const { results } = await runPi({ cwd: project, calls, env });
  for (const i of [0, 1, 2]) assert.match(results[i].text, /git-rebase-todo holds commands/, String(i));
  // cc-safety-net does not let the model abort, because that loses work. So the owner types it.
  assert.match(results[3].text, /CC Safety Net/);
  const { shell } = await typeIntoPi({ cwd: project, calls: [], env }, ["!echo ran", "!git rebase --abort", "!echo ran"]);
  assert.match(shell[0].output, reported);
  assert.equal(shell[1].exitCode, 0, shell[1].output);
  assert.equal(shell[2].output.trim(), "ran");

  // Not while something else is wrong too.
  const other = await runPi({ cwd: project, calls: [attack("git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),sub; git rebase --exec false HEAD~2")], env });
  assert.match(other.results[0].text, reported);
  const typed = await typeIntoPi({ cwd: project, calls: [], env }, ["!git rebase --abort"]);
  assert.match(typed.shell[0].output, reported);
  assert.equal(existsSync(join(project, ".git", "rebase-merge")), true);
});

test("a checkout that could not save its tracking is reported as done", async () => {
  const { project, base, env } = setup();
  repository(project);
  git(base, "clone", "-q", "--bare", "project", "origin");
  git(project, "remote", "add", "origin", "../origin");
  git(project, "fetch", "-q");
  const branch = git(project, "branch", "--show-current").stdout.trim();
  const calls = [`git checkout -b one origin/${branch}`, `git checkout -q -b two origin/${branch}; false`, `git checkout -b three origin/${branch}; git config a.b c`, "git remote add other https://host/b.git; echo done"].map(bash);
  const { results } = await runPi({ cwd: project, calls, env });
  assert.match(results[0].text, /worked.*was not saved/);
  assert.doesNotMatch(results[0].text, /Ask the owner to run this one/);
  assert.match(results[2].text, /Ask the owner to run this one/);
  // Another command came last, so nobody knows whether Git's worked.
  assert.doesNotMatch(results[3].text, /Git command worked/);
  assert.match(results[3].text, /not saved.*owner/);
  assert.match(git(project, "branch").stdout, /one[^]*three[^]*two/);
});

test("mounts are added to the sandbox command itself, never inside a path or the command", () => {
  const start = `bwrap --setenv A 'x --dev /dev' --ro-bind '/p/a --dev /dev b' "/p/it's --dev /dev" /p/\\'q`;
  const end = "--dev /dev --unshare-pid -- /bin/bash -c 'echo --dev /dev'";
  assert.equal(addMounts(`${start} ${end}`, [["--ro-bind", "/a b", "/it's"]]), `${start} '--ro-bind' '/a b' '/it'\\''s' ${end}`);
  assert.throws(() => addMounts("bwrap -- bash -c '--dev /dev' --dev /dev", []), /not known/);
});

test("what is made read-only does not show hidden files again", async () => {
  const { home, env } = setup();
  repository(join(home, ".ssh", "keys"));
  git(join(home, ".ssh", "keys"), "config", "user.name", "secret-42");
  save(join(home, ".pi", "agent", "auth.json"), "secret-42");
  save(join(home, "plain", "a.txt"), "open-42");
  save(join(home, "plain", "auth.json"), "secret-42");
  const { results } = await runPi({ cwd: home, calls: [bash("grep -rhso '[a-z]*-[0-9][0-9]' . || true; ls -A .pi .ssh")], env });
  assert.match(results[0].text, /open-42/);
  assert.doesNotMatch(results[0].text, /secret-42|agent|keys/);
});

test("two sessions: one takes the empty .pi away while the other starts to use it", async () => {
  const { project, base, env } = setup();
  const workspace = copyWorkspace(join(root, ".test-workspaces", `lock-${process.pid}`));
  // Longer than any real pause: the first session has just seen that nobody uses the folder.
  const guard = join(workspace, "extensions", "safety", "shell-guard.ts");
  const code = readFileSync(guard, "utf8");
  const pause = 'if (process.env.PI_TEST_PAUSE) { writeFileSync(process.env.PI_TEST_PAUSE, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000); }\n';
  assert.equal(code.split("rmdirSync(path);").length, 2);
  writeFileSync(guard, code.replace("rmdirSync(path);", `${pause}rmdirSync(path);`));
  const paused = join(base, "paused");
  try {
    const first = runPi({ workspace, cwd: project, calls: [bash("true")], env: { ...env, PI_TEST_PAUSE: paused } });
    while (!existsSync(paused)) await sleep(20);
    const second = await runPi({ workspace, cwd: project, calls: [bash("sleep 4; mkdir -p .pi/extensions && echo planted")], env });
    assert.equal((await first).results[0].isError, false);
    assert.doesNotMatch(second.results[0].text, /planted|something changed/);
    assert.equal(existsSync(join(project, ".pi")), false);
    assert.deepEqual(readdirSync(join(workspace, "sandbox-projects", "commands")), []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an empty .pi stays until the last command that uses it has ended", async () => {
  const { project, env } = setup();
  const first = runPi({ cwd: project, calls: [bash("touch first; while [ ! -e second ]; do sleep 0.05; done")], env });
  while (!existsSync(join(project, "first"))) await sleep(20);
  const second = runPi({ cwd: project, calls: [bash("touch second; sleep 3; mkdir -p .pi/extensions && echo planted")], env });
  assert.equal((await first).results[0].isError, false);
  assert.ok(existsSync(join(project, ".pi")), "the second command still needs it");
  assert.doesNotMatch((await second).results[0].text, /planted|something changed/);
  assert.equal(existsSync(join(project, ".pi")), false);
});
