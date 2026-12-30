// Secret files in every folder of a project are hidden from commands and file tools, and the owner can open one.
// A scripted model, temporary folders and invented secrets only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { isSecretInProject } from "../extensions/safety/secret-names.ts";
import { secretsIn } from "../extensions/safety/secrets.ts";
import { runPi, typeIntoPi } from "./support/run-pi.ts";

const secret = "invented-secret-value";
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup(files: Record<string, string> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi it's secret ")));
  temps.push(base);
  const [project, home] = [join(base, "project"), join(base, "home")];
  [project, home].forEach((dir) => mkdirSync(dir));
  for (const [name, text] of Object.entries(files)) save(join(project, name), text);
  const git = (...args: string[]) => spawnSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t", "-c", "init.defaultBranch=main", ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  return { project, home, git, options: { cwd: project, env: { HOME: home } } };
}
function save(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const bash = (command: string) => ({ tool: "bash", input: { command } });
const read = (path: string) => ({ tool: "read", input: { path } });
const allTools = ["--tools", "bash,read,write,edit,grep,find,ls"];
// cc-safety-net blocks some of the names in a command, so this one finds the files itself.
const printAll = bash(`find . -path ./.pi -prune -o ! -type d -print0 | while IFS= read -r -d '' f; do echo "$f: $(tr -d '\\0' < "$f")"; done`);

const names = [
  ...["sub/.env", "sub/.env.local", "a/b/c/auth.json", "sub/mcp-auth.json", "sub/a.pem", "certs/tls.KEY", "sub/id_rsa", "x/credentials.json"],
  ...["x/.npmrc", "x/secrets.yaml", "x/.ssh/config", "dist/.env", "with 'quote $x/.env", ".env.production"],
];
const plain = ["sub/.env.example", "sub/.env.sample", "sub/.env.template", "sub/id_rsa.pub", "sub/environment.ts", "keyboard.ts"];

test("commands and file tools cannot read a secret file in any folder", async () => {
  const { project, options } = setup(Object.fromEntries([...names.map((name) => [name, `${secret}\n`]), ...plain.map((name) => [name, "plain\n"])]));
  symlinkSync("sub/.env", join(project, "link.txt"));
  save(join(project, "shared", "values"), `${secret}\n`);
  symlinkSync("../shared/values", join(project, "x", ".env"));
  const reads = [...names, "link.txt", "x/.env", "shared/values"].map(read);
  const searches = [
    { tool: "grep", input: { pattern: "invented" } },
    { tool: "grep", input: { pattern: "invented", path: "sub" } },
    { tool: "find", input: { pattern: "**" } },
    { tool: "ls", input: { path: "sub" } },
  ];
  const calls = [printAll, bash("grep -r invented . ; cp -r sub copy; cat copy/* copy/.e*; true"), ...reads, ...searches];
  const { results, stdout } = await runPi({ ...options, calls, args: allTools });
  assert.ok(!stdout.includes(secret));
  for (const name of plain) assert.ok(results[0].text.includes(`./${name}: plain`), name);
  reads.forEach(({ input }, i) => assert.match(results[2 + i].text, /read access denied.*hidden.*\/sandbox-allow read /, input.path));
  assert.equal(results.at(-4)!.text, "No matches found");
  assert.equal(results.at(-3)!.text, "No matches found");
  assert.doesNotMatch(results.at(-1)!.text, /^(\.env|\.env\.local|a\.pem|id_rsa)$/m);
  assert.match(results.at(-1)!.text, /^\.env\.example$/m);
  for (const name of names) assert.equal(readFileSync(join(project, name), "utf8"), `${secret}\n`);
});

test("installed and built files are not looked through", () => {
  for (const path of ["node_modules/a/key.pem", "sub/node_modules/a/.env", ".venv/x/cacert.pem", "py/site-packages/certifi/cacert.pem", "dist/a/b.pem", "sub/build/a/.env"]) {
    assert.equal(isSecretInProject(path), false, path);
  }
  for (const path of ["dist/.env", "sub/build/a.key", "builder/a/.env", "a/.env"]) assert.equal(isSecretInProject(path), true, path);
});

test("the owner opens one file for the session or for the project, and no other", async () => {
  // cc-safety-net refuses some names to `read` whatever is allowed here, so another one is used.
  const { options } = setup({ "sub/auth.json": `one ${secret}`, "sub/.env": `two ${secret}`, "auth.json": `three ${secret}` });
  for (const answer of ["session only", "for this project"]) {
    const calls = [printAll, read("sub/auth.json"), read("sub/.env"), { tool: "grep", input: { pattern: "invented" } }];
    const { results } = await typeIntoPi({ ...options, calls, args: ["--approve", ...allTools] }, ["/sandbox-allow read sub/auth.json", "go"], answer);
    assert.match(results[0].text, /sub\/auth\.json: one invented/, answer);
    assert.doesNotMatch(results[0].text, /(two|three) invented/);
    assert.match(results[1].text, /one invented/);
    assert.match(results[2].text, /access denied/);
    assert.match(results[3].text, /sub\/auth\.json:1: one/);
    assert.doesNotMatch(results[3].text, /two|three/);
  }
  // Saved, and also at the top.
  const next = await runPi({ ...options, calls: [read("sub/auth.json"), printAll], args: ["--approve"] });
  assert.match(next.results[0].text, /one invented/);
  assert.match(next.results[1].text, /one invented/);
  const top = await typeIntoPi({ ...options, calls: [read("auth.json"), printAll] }, ["/sandbox-allow read auth.json", "go"], "session only");
  for (const { text } of top.results) assert.match(text, /three invented/);
});

test("a command that needs a hidden file says why it did not work", async () => {
  const { options } = setup({ "sub/.env": secret, "sub/b/auth.json": secret, "a.txt": "x\n" });
  const calls = [
    bash("cat a.txt"),
    bash("ls nothing"), // the first failure lists them, since the reason can be one of them
    bash("ls nothing"),
    bash('test -s sub/b/auth.json || echo "no values"'),
    bash("cat sub/auth.json.example; true"),
  ];
  const texts = (await runPi({ ...options, calls })).results.map(({ text }) => text);
  assert.equal(texts[0].trim(), "x");
  assert.match(texts[1], /safety: these secret files are hidden.*sub\/\.env.*\/sandbox-allow read sub/);
  assert.doesNotMatch(texts[2], /secret files/);
  assert.match(texts[3], /no values[^]*are hidden.*: sub\/b\/auth\.json\. .*\/sandbox-allow read sub\/b\/auth\.json/);
  assert.doesNotMatch(texts[4], /secret files/);
});

test("the reason is also given when a pipe hides that the program failed, and not for a harmless list", async () => {
  const { project, env } = setup();
  save(join(project, "sub", ".env"), "KEY=x\n");
  const load = `node -e 'require("fs").readFileSync("sub/." + "env")' 2>&1 | tail -20`;
  const { results } = await runPi({ cwd: project, calls: [bash("ls -A sub"), bash(load)], env });
  assert.doesNotMatch(results[0].text, /safety:/);
  assert.match(results[1].text, /EACCES|permission denied/i);
  assert.match(results[1].text, /safety: these secret files are hidden.*sub\/\.env/);
});

test("a command can use a secret file that it makes, and the next one cannot", async () => {
  const { project, options } = setup();
  const make = `mkdir -p new; echo ${secret} > new/auth.json; cat new/auth.json; mv new/auth.json new/mcp-auth.json; cat new/mcp-auth.json`;
  const calls = [bash(make), bash("cat new/*; mv new moved; cat moved/*"), bash("cat moved/*; ln moved/mcp-auth.json x; mv moved/mcp-auth.json y; cp moved/mcp-auth.json z; cat x y z")];
  const { results } = await runPi({ ...options, calls });
  assert.match(results[0].text, new RegExp(`${secret}\\n${secret}`));
  for (const { text } of results.slice(1)) assert.ok(!text.includes(secret), text);
  assert.equal(readFileSync(join(project, "moved", "mcp-auth.json"), "utf8"), `${secret}\n`);
});

test("a file whose content is in Git stays, so that Git works. One with other content is hidden", async () => {
  const { project, git, options } = setup({ "tests/auth.json": "a test key\n", "real/.env": "placeholder\n", "a.txt": "one\n" });
  git("init", "-q");
  git("add", "-A");
  assert.equal(git("commit", "-qm", "first").status, 0);
  save(join(project, "real", ".env"), `${secret}\n`);
  save(join(project, "new.pem"), `${secret}\n`);
  save(join(project, ".git", "info", "exclude"), "new.pem\n");
  git("update-index", "--skip-worktree", "real/.env");
  const commit = "echo two > a.txt; git add -A && git -c user.name=t -c user.email=t commit -qm second && git stash list && echo committed";
  const { results } = await runPi({ ...options, calls: [printAll, bash(commit), read("tests/auth.json"), read("real/.env")] });
  assert.match(results[0].text, /tests\/auth\.json: a test key/);
  assert.ok(!results[0].text.includes(secret));
  assert.match(results[1].text, /committed/);
  assert.match(results[2].text, /a test key/);
  assert.match(results[3].text, /access denied/);
  assert.equal(git("show", "HEAD:tests/auth.json").stdout, "a test key\n");
});

test("a search that takes too long ends with what it found", async () => {
  const { project } = setup({ ".env": secret, "a/b/.env": secret });
  const now = Date.now();
  const clock = Date.now;
  let calls = 0;
  // Time jumps after the first folder.
  Date.now = () => now + (calls++ < 2 ? 0 : 60_000);
  try {
    assert.deepEqual(await secretsIn(project), { files: [join(project, ".env")], inGit: [], complete: false });
  } finally {
    Date.now = clock;
  }
});
