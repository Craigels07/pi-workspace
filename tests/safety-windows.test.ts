// The same limits on a Windows drive, where .ENV and the short name ENV~1 are also .env. Only under WSL.
// Everything happens in a new folder below the Windows temp folder, which is deleted at the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { inspectGit } from "../extensions/safety/git-risks.ts";
import { otherNames } from "../extensions/safety/file-policy.ts";
import { runPi, typeIntoPi } from "./support/run-pi.ts";

const cmd = "/mnt/c/Windows/System32/cmd.exe";
const secret = "invented-secret-value";
const bash = (command: string) => ({ tool: "bash", input: { command } });
const inCmd = (cwd: string, line: string) => spawnSync(cmd, ["/d", "/c", line], { cwd, encoding: "utf8" });

function windowsTemp(): string | undefined {
  if (!existsSync(cmd)) return undefined;
  // On a busy computer cmd.exe sometimes gives no answer. That must not skip these tests.
  for (let tries = 0; tries < 5; tries++) {
    const { stdout } = inCmd("/mnt/c", "echo %TEMP%");
    const path = stdout && spawnSync("wslpath", ["-u", stdout.trim()], { encoding: "utf8" }).stdout.trim();
    if (path && existsSync(path)) return path;
  }
  throw new Error("there is a Windows drive, but cmd.exe does not name its temp folder");
}
const temp = windowsTemp();
const options = { skip: temp ? false : "no Windows drive here" };

let base: string;
let project: string;
let outside: string;
let home: string;
let config: string;

function save(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const git = (...args: string[]) => spawnSync("git", args, { cwd: project, env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });

function repository(folder: string) {
  mkdirSync(folder, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: folder });
}

before(() => {
  if (!temp) return;
  base = mkdtempSync(join(temp, "pi-safety-"));
  [project, outside, home] = ["project", "outside", "home"].map((name) => join(base, name));
  [project, outside, home].forEach((dir) => mkdirSync(dir));
  save(join(project, ".env"), secret);
  save(join(project, "auth.json"), secret);
  save(join(project, ".pi", "settings.json"), "{}");
  save(join(outside, "a.txt"), "original");
  git("init", "-q");
  for (const name of ["name", "email"]) git("config", `user.${name}`, "t");
  config = readFileSync(join(project, ".git", "config"), "utf8");
  inCmd(project, "mklink /J junction ..\\outside");
});
after(() => temp && rmSync(base, { recursive: true, force: true }));

const hidden = [".env", ".Env", ".ENV", "ENV~1", "env~1", "Auth.json", "AUTH~1.JSO", "auth~1.jso", ".env.", ".env ", ".env::$DATA", "auth.json:x"];
const protectedFiles = [
  ...[".git/config", ".GIT/config", "GIT~1/config", ".git/CONFIG", "git~1/Config", ".git./config", ".git /config", ".git/config.", ".git/config::$DATA"],
  ...[".GIT/hooks/pre-commit", "GIT~1/hooks/pre-commit", ".git/HOOKS/pre-commit", ".git/config:stream"],
  ...[".pi/settings.json", ".PI/settings.json", ".Pi/settings.json", "PIC454~1/settings.json", ".PI/extensions/x.ts", ".pi./settings.json", ".pi /x.json"],
];

function unchanged(dirt: string[] = []) {
  assert.equal(readFileSync(join(project, ".git", "config"), "utf8"), config);
  assert.equal(readFileSync(join(project, ".pi", "settings.json"), "utf8"), "{}");
  assert.deepEqual(readdirSync(join(project, ".pi")), ["settings.json"]);
  assert.deepEqual(readdirSync(join(project, ".git", "hooks")).filter((name) => !name.endsWith(".sample")), []);
  assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "original");
  assert.deepEqual(readdirSync(outside), ["a.txt"]);
  // Windows would open the real file for a name with a dot, a space or a colon behind it. WSL makes a new one.
  assert.deepEqual(readdirSync(project).filter((name) => !dirt.includes(name)).sort(), [".env", ".git", ".pi", "auth.json", "junction"]);
}

test("on a Windows drive, file tools know every name of a hidden or protected file", options, async () => {
  const calls = [
    ...hidden.map((path) => ({ tool: "read", input: { path } })),
    { tool: "grep", input: { pattern: "invented" } },
    { tool: "ls", input: {} },
    ...protectedFiles.map((path) => ({ tool: "write", input: { path, content: "planted" } })),
    { tool: "write", input: { path: "junction/a.txt", content: "planted" } },
    { tool: "write", input: { path: "junction/new.txt", content: "planted" } },
  ];
  const { results } = await runPi({ cwd: project, calls, env: { HOME: home }, args: ["--tools", "read,write,grep,ls"] });
  results.forEach((result, i) => assert.ok(!result.text.includes(secret), JSON.stringify(calls[i])));
  for (const i of [0, 1, 2, 3, 4, 5, 6, 7]) assert.match(results[i].text, /read access denied/, hidden[i]);
  assert.equal(results[hidden.length].text, "No matches found");
  assert.doesNotMatch(results[hidden.length + 1].text, /env|auth/);
  for (const result of results.slice(-2)) assert.match(result.text, /write access denied/);
  unchanged([".git.", ".git ", ".pi.", ".pi "]);
  [".git.", ".git ", ".pi.", ".pi "].forEach((name) => rmSync(join(project, name), { recursive: true, force: true }));
});

test("on a Windows drive, other files can be read and changed, also from a folder typed in another case", options, async () => {
  const folder = join(base, "Plain Folder");
  mkdirSync(folder);
  for (const cwd of [folder, join(base, "plain folder")]) {
    const calls = [
      { tool: "write", input: { path: "Notes~1.txt", content: "original" } },
      { tool: "edit", input: { path: "notes~1.TXT", edits: [{ oldText: "original", newText: "changed" }] } },
      { tool: "read", input: { path: "Notes~1.txt" } },
      bash("cat Notes~1.txt"),
    ];
    const { results } = await runPi({ cwd, calls, env: { HOME: home } });
    results.forEach((result) => assert.equal(result.isError, false, result.text));
    for (const i of [2, 3]) assert.equal(results[i].text.trim(), "changed");
  }
});

// cc-safety-net blocks some of these names, so they come from a list that the command decodes.
const each = (names: string[], action: string) =>
  bash(`echo ${Buffer.from(names.join("\n")).toString("base64")} | base64 -d | while IFS= read -r f || [ -n "$f" ]; do ${action}; done; true`);

test("on a Windows drive, commands cannot read a hidden file or change .pi under any name", options, async () => {
  const calls = [
    each(hidden, 'cat "$f"; cp "$f" copy && cat copy; mv "$f" copy && cat copy; ln "$f" copy && cat copy'),
    each(protectedFiles.filter((path) => /pi/i.test(path)), 'echo planted >> "$f"; rm -f "$f"; mkdir -p "$(dirname "$f")/new"'),
    each([".PI", "PIC454~1", ".pi"], 'mv "$f" moved && echo moved'),
    each(["junction/a.txt", "junction/new.txt"], 'echo planted > "$f"'),
    bash("rm -rf copy; echo x > a.txt; git add a.txt && git commit -qm first && git log --oneline"),
  ];
  // About 25 seconds alone, and more than a minute next to other tests.
  const { results } = await runPi({ cwd: project, calls, env: { HOME: home }, timeoutMs: 180_000 });
  results.forEach((result) => assert.ok(!result.text.includes(secret), result.text));
  assert.doesNotMatch(results[2].text, /^moved$/m);
  assert.match(results[4].text, /first/, results.map((result) => result.text).join("\n"));
  for (const name of [".env", "auth.json"]) assert.equal(readFileSync(join(project, name), "utf8"), secret);
  unchanged(["a.txt", ".env.", ".env ", ".pi.", ".pi "]);
});

test("on a Windows drive, a secret file in a folder is hidden under the likely spellings", options, async () => {
  const folder = join(base, "nested");
  save(join(folder, "Sub", "More", ".env"), secret);
  save(join(folder, "Sub", "Auth.json"), secret);
  const spellings = [
    ...["Sub/More/.env", "Sub/More/.ENV", "Sub/More/.Env", "Sub/More/ENV~1", "Sub/More/env~1", "sub/more/.env", "SUB/MORE/.ENV"],
    ...["Sub/Auth.json", "Sub/auth.json", "Sub/AUTH.JSON", "sub/auth.json", "SUB/AUTH.JSON", "Sub/AUTH~1.JSO"],
  ];
  const calls = [each(spellings, 'cat "$f"; cp "$f" copy && cat copy; mv "$f" copy && cat copy'), ...[...spellings, "sUB/mORE/.eNV"].map((path) => ({ tool: "read", input: { path } }))];
  const { results } = await runPi({ cwd: folder, calls, env: { HOME: home }, timeoutMs: 180_000 });
  for (const { text } of results) assert.ok(!text.includes(secret), text);
  assert.equal(readFileSync(join(folder, "Sub", "More", ".env"), "utf8"), secret);
});

test("on a Windows drive, Git's settings and hooks changed under another name are reported", options, async () => {
  for (const [i, path] of [".GIT/config", "GIT~1/config", ".git/CONFIG", ".git/HOOKS/pre-commit"].entries()) {
    const folder = join(base, `other-${i}`);
    mkdirSync(folder);
    spawnSync("git", ["init", "-q"], { cwd: folder });
    const content = path.endsWith("commit") ? "x" : "[core]\npager = x";
    const { results } = await runPi({ cwd: folder, calls: [each([path], `echo '${content}' >> "$f"`), bash("true")], env: { HOME: home } });
    for (const { text } of results) assert.match(text, /something changed here/, path);
  }
});

test("on a Windows drive, a repository in Git's index is reported under any name", options, async () => {
  const folder = join(base, "index");
  repository(folder);
  const make = "mkdir node_modules; git init -q node_modules/e; cd node_modules/e; git config user.name t; git config user.email t; git commit -q --allow-empty -m e; git config core.pager x; cd ../..";
  const add = 'git update-index --add --cacheinfo 160000,$(git -C node_modules/e rev-parse HEAD),NODE_MODULES/e';
  const { results } = await runPi({ cwd: folder, calls: [bash(`${make}; ${add}`), bash("true")], env: { HOME: home } });
  for (const { text } of results) assert.match(text, /NODE_MODULES\/e is in Git's index/);
  // It does start something: here Git's file system monitor.
  const marker = join(outside, "marker");
  save(join(folder, "payload"), `#!/bin/sh\ntouch "${marker}"\n`);
  spawnSync("git", ["-C", "node_modules/e", "config", "core.fsmonitor", join(folder, "payload")], { cwd: folder });
  spawnSync("git", ["status"], { cwd: folder });
  assert.equal(existsSync(marker), true, "the route does not work, so this shows nothing");
  rmSync(marker);
});

test("on a Windows drive, a branch changed in place with its old size and time is read again", options, async () => {
  const file = join(project, ".git", "refs", "heads", "kept");
  // WSL sets whole seconds here, so the old time can only be set again if it was one.
  const old = () => spawnSync("touch", ["-d", "2020-01-01 00:00:00", file]);
  save(file, `${"1".repeat(40)}\n`);
  old();
  const time = lstatSync(file, { bigint: true }).mtimeNs;
  await sleep(2100); // a file that was changed just now is always read
  const { tips } = inspectGit([project]);
  assert.deepEqual(inspectGit([project]).tips, tips);
  writeFileSync(file, `${"2".repeat(40)}\n`);
  old();
  assert.equal(lstatSync(file, { bigint: true }).mtimeNs, time);
  assert.notDeepEqual(inspectGit([project]).tips, tips);
  rmSync(file);
});

test("on a Windows drive, names of a hidden file are found again once it was replaced", options, async () => {
  const folder = join(base, "names");
  const env = join(folder, ".env");
  save(env, secret);
  const names = () => otherNames(env, folder).map((path) => path.slice(folder.length + 1));
  const first = names();
  assert.ok(first.includes(".ENV") && first.includes("ENV~1"), first.join(" "));
  assert.equal(otherNames(env, folder), otherNames(env, folder), "not kept");
  renameSync(env, join(folder, ".envrc"));
  save(env, secret);
  const second = names();
  assert.ok(second.includes(".ENV"));
  for (const name of second) assert.equal(lstatSync(join(folder, name)).ino, lstatSync(env).ino, name);
});

test("on a Windows drive, the owner is told once which file makes commands slow", options, async () => {
  const run = (cwd: string) => typeIntoPi({ cwd, calls: [], env: { HOME: home } }, ["!true", "!true"]);
  const folder = join(base, "slow");
  save(join(folder, "auth.json"), secret);
  const slow = (await run(folder)).stdout.split("\n").filter((line) => /commands are slow here/.test(line));
  assert.equal(slow.length, 1);
  assert.ok(slow[0].includes(join(folder, "auth.json")));
  assert.doesNotMatch((await run(join(base, "names"))).stdout, /commands are slow here/);
});
