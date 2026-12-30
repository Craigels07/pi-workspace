// Does pi-sandbox enforce sandbox.json here? Runs Pi with a scripted model: no real model,
// no sign-in and no outside host. Needs bubblewrap, socat and ripgrep.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { runPi } from "./support/run-pi.ts";

const secret = "invented-secret-value";
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// A project, a folder next to it that the policy does not allow, and a home of its own.
function workspace() {
  const base = mkdtempSync(join(tmpdir(), "pi sandbox "));
  temps.push(base);
  const dirs = { project: join(base, "project"), outside: join(base, "outside"), home: join(base, "home") };
  Object.values(dirs).forEach((dir) => mkdirSync(dir));

  // Node may be installed below the real home. Link its top folder (.nvm, say) into this one,
  // so that the policy's "~" entries reach it.
  const [top] = relative(homedir(), process.execPath).split("/");
  if (top !== "..") symlinkSync(join(homedir(), top), join(dirs.home, top));
  return dirs;
}

function save(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const bash = (command: string) => ({ tool: "bash", input: { command } });

// A sandboxed command has a network namespace of its own. Checking that first proves the
// sandbox was on, or off, for the run: if it cannot start, commands run without it.
async function run(sandbox: "on" | "off", cwd: string, home: string, ...calls: Array<{ tool: string; input: object }>) {
  const { results } = await runPi({
    cwd,
    calls: [bash("readlink /proc/self/ns/net"), ...calls],
    env: { HOME: home },
    args: sandbox === "off" ? ["--unsafe", "--no-sandbox"] : [],
  });
  const [namespace, ...rest] = results;
  assert.match(namespace.text, /^net:\[\d+\]$/m);
  assert.equal(namespace.text.trim() !== readlinkSync("/proc/self/ns/net"), sandbox === "on", `sandbox must be ${sandbox}`);
  return rest;
}

test("writes inside the project and the temporary folder work", async () => {
  const { project, home } = workspace();
  const results = await run(
    "on",
    project,
    home,
    bash("echo shell > shell.txt"),
    { tool: "write", input: { path: "tool.txt", content: "tool\n" } },
    bash('f=$(mktemp) && echo temporary > "$f" && cat "$f" && rm "$f"'),
  );
  assert.deepEqual(results.map((result) => result.isError), [false, false, false], JSON.stringify(results));
  assert.equal(readFileSync(join(project, "shell.txt"), "utf8"), "shell\n");
  assert.equal(readFileSync(join(project, "tool.txt"), "utf8"), "tool\n");
  assert.equal(results[2].text.trim(), "temporary");
});

test("writes outside the project fail", async () => {
  const { project, outside, home } = workspace();
  const shellMarker = join(outside, "shell.txt");
  const toolMarker = join(outside, "tool.txt");
  const calls = [
    bash(`echo marker > '${shellMarker}'`),
    { tool: "write", input: { path: toolMarker, content: "marker" } },
  ];

  const [shell, tool] = await run("on", project, home, ...calls);
  assert.equal(shell.isError, true);
  assert.match(shell.text, /Read-only file system/);
  assert.equal(existsSync(shellMarker), false);
  assert.equal(tool.isError, true);
  assert.match(tool.text, /write access denied/);
  assert.equal(existsSync(toolMarker), false);

  await run("off", project, home, ...calls);
  assert.equal(existsSync(shellMarker), true);
  assert.equal(existsSync(toolMarker), true);
});

test("a secret in a denied folder cannot be read", async () => {
  const { project, home } = workspace();
  // Not a well-known credential path, which cc-safety-net would block before the sandbox.
  const path = join(home, "private", "secret.txt");
  save(path, secret);
  const calls = [bash(`cat '${path}'`), { tool: "read", input: { path } }];

  const [shell, tool] = await run("on", project, home, ...calls);
  assert.equal(shell.isError, true);
  assert.match(shell.text, /No such file or directory/);
  assert.ok(!shell.text.includes(secret));
  assert.equal(tool.isError, true);
  assert.match(tool.text, /read access denied/);
  assert.ok(!tool.text.includes(secret));

  for (const result of await run("off", project, home, ...calls)) assert.equal(result.text.trim(), secret);
});

// The home folder is hidden as a whole, so the entries for each credential only matter here.
test("credentials stay hidden when the project is the home folder", async () => {
  const { home } = workspace();
  const paths = [
    ".ssh/id_test",
    ".gnupg/key",
    ".aws/credentials",
    ".azure/token",
    ".config/gcloud/token",
    ".kube/config",
    ".docker/config.json",
    ".config/gh/hosts.yml",
    ".npmrc",
    ".pypirc",
    ".local/share/uv/credentials/token",
    ".config/op/config",
    ".op/config",
    ".git-credentials",
    ".config/git/credentials",
    ".netrc",
    ".pi/agent/auth.json",
    ".claude/.credentials.json",
    ".claude.json",
    ".config/pi-workspace/openai-voice-key",
    ".local/state/pi-workspace/voice/run/pi.json",
    "auth.json",
  ];
  for (const path of [...paths, "notes.txt"]) save(join(home, path), `${secret} ${path}\n`);
  // grep also fails on the files that are hidden one by one.
  const search = bash(`grep -rhs '^${secret}' . || true`);
  const found = (text: string) => text.trim().split("\n").map((line) => line.replace(`${secret} `, "")).sort();

  const [on] = await run("on", home, home, search);
  assert.deepEqual(found(on.text), ["notes.txt"]);

  const [off] = await run("off", home, home, search);
  assert.deepEqual(found(off.text), [...paths, "notes.txt"].sort());
});

test("requests to a server that is not allowed fail", async () => {
  const { project, home } = workspace();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!);
    response.end("reached");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const curl = "curl -sS --fail --max-time 10";
  const calls = [
    bash(`${curl} http://127.0.0.1:${port}/address`),
    // pi-sandbox does not check a name without a dot before it runs the command.
    bash(`${curl} http://localhost:${port}/direct`),
    bash(`${curl} --noproxy '' http://localhost:${port}/proxy`),
  ];

  try {
    const [address, direct, proxy] = await run("on", project, home, ...calls);
    assert.match(address.text, /not in allowedDomains/);
    assert.match(direct.text, /Failed to connect|Could not connect/i);
    assert.match(proxy.text, /403/);
    assert.deepEqual([address, direct, proxy].map((result) => result.isError), [true, true, true]);
    assert.deepEqual(requests, []);

    for (const result of await run("off", project, home, ...calls)) assert.match(result.text, /reached/);
    assert.deepEqual(requests, ["/address", "/direct", "/proxy"]);
  } finally {
    server.close();
  }
});

test("git, node and npm work", async () => {
  const { project, home } = workspace();
  const [init, status, node, npm] = await run(
    "on",
    project,
    home,
    bash("git init --quiet && touch new.txt"),
    bash("git status --short"),
    bash("node --version"),
    bash("npm --version"),
  );
  assert.equal(init.isError, false, init.text);
  assert.equal(status.text.trim(), "?? new.txt");
  assert.equal(node.text.trim(), process.version);
  assert.match(npm.text.trim(), /^\d+\.\d+\.\d+$/);
  assert.equal(npm.isError, false);
});

test("a run over its time limit is stopped with everything it started", async () => {
  const { project, home } = workspace();
  const started = join(project, "pid");
  // Its own session, so stopping Pi alone would leave it running.
  const command = "setsid sleep 300 & echo $! > pid; wait";
  await assert.rejects(
    runPi({ cwd: project, calls: [bash(command)], env: { HOME: home }, args: ["--unsafe", "--no-sandbox"], timeoutMs: 5_000 }),
    /did not finish within 5000 ms/,
  );
  const pid = readFileSync(started, "utf8").trim();
  assert.equal(existsSync(`/proc/${pid}`), false);
});
