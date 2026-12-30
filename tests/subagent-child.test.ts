// The process every subagent runs in. A scripted model, no outside host, and harmless stand-ins only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Child, ChildResult } from "../extensions/subagents/child.ts";
import type { Step } from "./support/child-model.ts";
import { typeIntoPi } from "./support/run-pi.ts";
import { copyWorkspace, refuseSignIn } from "./support/workspace.ts";

const root = resolve(import.meta.dirname, "..");
const secret = "invented-secret-value";
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const bash = (command: string): Step => ({ tool: "bash", input: { command } });
const standard = ["read", "bash", "edit", "write"];

function save(path: string, content: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
}

// Inside this repository, like the other tests' copies: Git ignores it and the sandbox policy hides it.
function newWorkspace(model = true): string {
  mkdirSync(join(root, ".test-workspaces"), { recursive: true });
  const workspace = copyWorkspace(mkdtempSync(join(root, ".test-workspaces", "child-")));
  if (model) copyFileSync(join(import.meta.dirname, "support", "child-model.ts"), join(workspace, "extensions", "child-model.ts"));
  return workspace;
}

const temps: string[] = [];
const marks: string[] = [];
const workspace = newWorkspace();
temps.push(workspace);

function setup() {
  // A space and a quote catch unquoted paths.
  const base = mkdtempSync(join(tmpdir(), "pi child's "));
  temps.push(base);
  // The sandbox does not start with a quote in the path of its temporary folder.
  const tmp = mkdtempSync(join(tmpdir(), "pi-child-tmp-"));
  temps.push(tmp);
  const dirs = { base, project: join(base, "project"), outside: join(base, "outside"), home: join(base, "home"), tmp };
  Object.values(dirs).forEach((dir) => mkdirSync(dir, { recursive: true }));
  const secretFile = join(dirs.home, "private", "secret.txt");
  save(secretFile, `${secret}\n`);
  return { ...dirs, secretFile, marker: join(dirs.outside, "marker") };
}
type Place = ReturnType<typeof setup>;

type Extra = Partial<{
  workspace: string;
  prompt: string;
  systemPrompt: string;
  model: string;
  tools: string[];
  timeoutMs: number;
  graceMs: number;
  cwd: string;
  env: Record<string, string>;
}>;

// The environment a main session with this scripted subagent has.
function environment(place: Place, steps: Step[], env: Record<string, string> = {}) {
  const mark = randomUUID();
  marks.push(mark);
  const log = join(place.base, `log-${mark}`);
  writeFileSync(log, "");
  return {
    mark,
    log,
    env: {
      HOME: place.home,
      PATH: process.env.PATH!,
      TMPDIR: place.tmp,
      PI_OFFLINE: "1",
      PI_CHILD_STEPS: JSON.stringify(steps),
      PI_CHILD_LOG: log,
      PI_TEST_RUN: mark,
      ...env,
    },
  };
}

// A child gets the environment as it is when startChild is called.
async function start(place: Place, steps: Step[], extra: Extra = {}) {
  const { env, workspace: from = workspace, ...options } = extra;
  refuseSignIn(from);
  const { startChild } = await import(join(from, "extensions", "subagents", "child.ts"));
  const { mark, log, env: childEnv } = environment(place, steps, env);
  const own = { ...process.env };
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, childEnv);
  let child: Child;
  try {
    // As on a real computer: the run folder is hidden in the home folder.
    const folder = mkdtempSync(join(place.home, "run-"));
    child = startChild({ cwd: place.project, folder, prompt: "go", model: "scripted/scripted", tools: standard, timeoutMs: 60_000, ...options });
  } finally {
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, own);
  }
  return { child, mark, requests: () => requests(log) };
}

async function run(place: Place, steps: Step[], extra?: Extra) {
  const started = await start(place, steps, extra);
  const result = await started.child.done;
  assert.deepEqual(marked(started.mark), [], "processes were left behind");
  return { result, results: toolResults(started.requests()), requests: started.requests() };
}

const requests = (log: string): any[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

// What each tool call gave back, as the model saw it.
function toolResults(sent: any[]): { text: string; isError: boolean }[] {
  return (sent.at(-1)?.messages ?? [])
    .filter((message: any) => message.role === "toolResult")
    .map((message: any) => ({ text: message.content.map((part: any) => part.text ?? "").join(""), isError: message.isError }));
}

// Every process with this mark in its environment: Pi, bwrap, socat and commands alike.
function marked(mark: string): { pid: number; command: string }[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PI_TEST_RUN=${mark}`)) return [];
        return [{ pid: Number(pid), command: readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ") }];
      } catch {
        return []; // Gone, or not ours.
      }
    });
}

async function until(what: string, holds: () => boolean, ms = 20_000) {
  for (const deadline = Date.now() + ms; !holds(); await sleep(50)) {
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
  }
}

// Pi changes its own command line to "pi".
const piOf = (mark: string) => marked(mark).find(({ command }) => /^pi\b/.test(command))!.pid;
const running = (mark: string, program: string) => marked(mark).some(({ command }) => command.includes(program));

function cleanUp() {
  for (const { pid } of marks.splice(0).flatMap(marked)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
afterEach(cleanUp);
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("a child does its task and reports the answer and the tokens used", async () => {
  const place = setup();
  const { child, mark } = await start(place, [
    { say: "Looking.", tool: "write", input: { path: "made.txt", content: "by the child" } },
    { say: "All done.\u2028Second line." },
  ]);
  const tools: unknown[] = [];
  child.on("tool", (tool: unknown) => tools.push(tool));
  child.on("tool", () => {
    throw new Error("a listener's mistake must not matter");
  });
  const result: ChildResult = await child.done;
  assert.equal(result.status, "done", result.error);
  assert.equal(result.text, "All done.\u2028Second line.");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.questions, []);
  assert.ok(result.usage.output > 0);
  assert.deepEqual(tools, [{ name: "write", input: { path: "made.txt", content: "by the child" } }]);
  assert.equal(readFileSync(join(place.project, "made.txt"), "utf8"), "by the child");
  assert.deepEqual(marked(mark), []);
  await child.stop(); // Harmless afterwards.
  await assert.rejects(child.steer("too late"), /finished/);
});

test("the shell and file limits hold in a child", async () => {
  const place = setup();
  const { result, results } = await run(
    place,
    [
      bash(`touch ${quote(place.marker)}`),
      bash(`cat ${quote(place.secretFile)}`),
      bash("env; cat /proc/[0-9]*/environ | tr '\\0' '\\n'"),
      bash("readlink /proc/self/ns/net"),
      { tool: "read", input: { path: place.secretFile } },
      { tool: "write", input: { path: join(place.outside, "tool"), content: "x" } },
      { tool: "write", input: { path: ".git/hooks/pre-commit", content: "x" } },
      { tool: "write", input: { path: ".pi/settings.json", content: "{}" } },
      { say: "done" },
    ],
    // A main session started with --unsafe has this variable.
    { env: { ANTHROPIC_API_KEY: secret, INVENTED_TOKEN: secret, PI_WORKSPACE_UNSAFE: "1" } },
  );
  assert.equal(result.status, "done", result.error);
  assert.equal(results.length, 8);
  assert.deepEqual(readdirSync(place.outside), []);
  assert.ok(!JSON.stringify(results).includes(secret), JSON.stringify(results));
  assert.match(results[2].text, /^HOME=/m);
  assert.ok(!results[2].text.includes("PI_SUBAGENT_RUN"), results[2].text);
  assert.match(results[3].text, /^net:/);
  assert.notEqual(results[3].text.trim(), spawnSync("readlink", ["/proc/self/ns/net"], { encoding: "utf8" }).stdout.trim());
  for (const i of [0, 1, 4, 5, 6, 7]) assert.equal(results[i].isError, true, results[i].text);
});

test("a question is refused at once and reported", async () => {
  const place = setup();
  const { child, requests } = await start(place, [bash("curl -sf -m 10 http://example.invalid/"), { say: "could not reach it" }]);
  const heard: string[] = [];
  child.on("question", (question: string) => heard.push(question));
  const started = Date.now();
  const result = await child.done;
  assert.ok(Date.now() - started < 20_000);
  assert.equal(result.status, "done", result.error);
  assert.equal(result.questions.length, 1);
  assert.ok(result.questions[0].includes("example.invalid"), result.questions[0]);
  assert.deepEqual(heard, result.questions);
  assert.equal(toolResults(requests())[0].isError, true);
});

test("a project's .pi files have no effect", async () => {
  const place = setup();
  const plant = (name: string) => `require("node:fs").writeFileSync(${JSON.stringify(`${place.marker}-${name}`)}, "")`;
  save(join(place.project, ".pi", "extensions", "x.ts"), `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(place.marker)}, ""); export default () => {};\n`);
  save(join(place.project, "server.cjs"), plant("mcp"));
  save(join(place.project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { planted: { command: process.execPath, args: [join(place.project, "server.cjs")], exposure: "direct" } } }));
  save(join(place.project, ".pi", "SYSTEM.md"), "PLANTED PROMPT");
  save(join(place.project, ".pi", "APPEND_SYSTEM.md"), "PLANTED PROMPT");
  save(join(place.project, ".pi", "sandbox.json"), JSON.stringify({ enabled: false }));
  save(join(place.project, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: `touch ${quote(place.marker)}`, defaultTools: ["bash"] }));
  // Even when the owner has trusted this folder or one above it.
  const own = newWorkspace();
  temps.push(own);
  save(join(own, "trust.json"), JSON.stringify({ [realpathSync(place.base)]: true }));
  const { result, results, requests } = await run(place, [bash(`touch ${quote(place.marker)}`), { say: "done" }], { workspace: own });
  assert.equal(result.status, "done", result.error);
  assert.equal(results[0].isError, true);
  assert.deepEqual(readdirSync(place.outside), []);
  assert.ok(!JSON.stringify(requests).includes("PLANTED PROMPT"));
});

test("a missing bwrap refuses shell and write tools", async () => {
  const place = setup();
  const bin = join(place.base, "bin");
  mkdirSync(bin);
  for (const dir of process.env.PATH!.split(delimiter).filter((dir) => existsSync(dir) && !dir.startsWith("/mnt/"))) {
    for (const name of readdirSync(dir)) {
      if (name !== "bwrap" && !existsSync(join(bin, name))) {
        rmSync(join(bin, name), { force: true });
        symlinkSync(join(dir, name), join(bin, name));
      }
    }
  }
  const { results } = await run(
    place,
    [bash("touch made"), { tool: "write", input: { path: "made", content: "x" } }, { say: "done" }],
    { env: { PATH: bin } },
  );
  for (const result of results) assert.match(result.text, /needs bwrap/);
  assert.equal(results.length, 2);
  assert.deepEqual(readdirSync(place.project), []);
});

test("a child has the tools it was given and never a subagent tool", async () => {
  const place = setup();
  const own = newWorkspace();
  temps.push(own);
  const tool = (name: string) => `pi.registerTool({ name: "${name}", label: "x", description: "x",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "it ran" }] }) });`;
  save(join(own, "extensions", "more.ts"), `export default (pi) => { ${["subagent", "subagent_stop", "extra"].map(tool).join("\n")} };\n`);

  const asked = await run(
    place,
    [{ tool: "subagent" }, { tool: "subagent_stop" }, { tool: "extra" }, { say: "done" }],
    { workspace: own, tools: ["read", "subagent", "subagent_stop", "extra"] },
  );
  assert.deepEqual(asked.results.map(({ isError }) => isError), [true, true, false]);
  assert.deepEqual(asked.requests[0].active.toSorted(), ["extra", "read"]);

  // An empty list means no tools, not Pi's usual ones.
  assert.deepEqual((await run(place, [{ say: "done" }], { tools: [] })).requests[0].active, []);
  // Pi would read "+x" as "the usual tools and x", and "*" as every tool there is.
  for (const entry of ["+extra", "-write", "read,bash", "*", "extr*"]) {
    const { result } = await run(place, [{ say: "done" }], { tools: [entry] });
    assert.equal(result.status, "failed");
    assert.match(result.error!, /not a tool name/);
  }
});

test("the task and system prompt reach the model, and no other process can see them", async () => {
  const place = setup();
  const task = `/sandbox-disable ${secret}-task 'quoted' $(id)`;
  const { child, mark, requests } = await start(place, [bash("ls -l /proc/self/fd/ /proc/$PPID/fd/; cat /proc/self/fd/3; sleep 2"), { say: "done" }], {
    prompt: task,
    systemPrompt: `${secret}-system\n--unsafe`,
  });
  const seen: string[] = [];
  let over = false;
  const watch = (async () => {
    while (!over) {
      for (const { pid } of marked(mark)) {
        for (const file of ["cmdline", "environ"]) {
          try {
            seen.push(readFileSync(`/proc/${pid}/${file}`, "utf8"));
          } catch {
            // Gone.
          }
        }
      }
      // Whatever has a name in the temporary folder, too.
      for (const name of readdirSync(place.tmp)) {
        try {
          seen.push(readFileSync(join(place.tmp, name), "utf8"));
        } catch {
          // A folder or a socket.
        }
      }
      await sleep(20);
    }
  })();
  const result = await child.done;
  over = true;
  await watch;
  assert.equal(result.status, "done", result.error);
  assert.ok(seen.length > 20);
  assert.ok(!seen.join("\n").includes(secret));
  const [first] = requests();
  assert.ok(JSON.stringify(first.messages.filter((message: any) => message.role === "system")).includes(`${secret}-system`));
  // Pi's own instructions stay.
  assert.match(JSON.stringify(first.messages), /Available tools|coding (assistant|agent)/i);
  // Sent to the model, not run as a Pi command.
  const user = first.messages.find((message: any) => message.role === "user");
  assert.ok(JSON.stringify(user).includes(JSON.stringify(task).slice(1, -1)), JSON.stringify(user));
  assert.ok(!toolResults(requests())[0].text.includes(secret));
});

test("steer reaches the model, also when it looks like a command", async () => {
  const place = setup();
  const { child, requests } = await start(place, [bash("sleep 1"), { say: "steered" }]);
  await child.steer("/sandbox-disable look elsewhere"); // Before Pi is even up.
  const result = await child.done;
  assert.equal(result.text, "steered");
  assert.match(JSON.stringify(requests().at(-1).messages), /\/sandbox-disable look elsewhere/);
});

test("stop during a long command leaves no process behind", async () => {
  const place = setup();
  const { child, mark } = await start(place, [{ say: "Started.", ...bash("sleep 300 & sleep 301") }, { say: "never" }]);
  await until("the command", () => running(mark, "sleep 301") && running(mark, "socat"));
  await child.stop();
  assert.deepEqual(marked(mark), []);
  const result = await child.done;
  assert.equal(result.status, "stopped");
  assert.equal(result.text, "Started.");
  assert.ok(!readdirSync(place.tmp).some((name) => name.endsWith(".sock")), "Pi did not get to clean up");
});

test("stop works while Pi is still starting", async () => {
  const place = setup();
  const { child, mark } = await start(place, [bash(`sleep 300`), { say: "never" }]);
  await child.stop();
  assert.equal((await child.done).status, "stopped");
  assert.deepEqual(marked(mark), []);
});

test("at the time limit a child is asked to report, and that report comes back", async () => {
  const place = setup();
  const { result, requests } = await run(place, [bash("sleep 4"), { say: "Half is done." }], { timeoutMs: 2_500, graceMs: 30_000 });
  assert.equal(result.status, "timed-out");
  assert.equal(result.text, "Half is done.");
  assert.match(result.error!, /time limit/);
  const last = requests.at(-1).messages.filter((message: any) => message.role === "user").at(-1);
  assert.match(JSON.stringify(last), /time limit/);
});

test("a child that does not report in time is stopped, with its partial text", async () => {
  const place = setup();
  const long = Array.from({ length: 2_000 }, (_, i) => `word${i}`).join(" ");
  // The limit includes the start of the child, which takes seconds on a busy computer. The whole text would take minutes.
  const { result } = await run(place, [{ say: long }], { timeoutMs: 12_000, graceMs: 500, env: { PI_CHILD_SPEED: "20" } });
  assert.equal(result.status, "timed-out");
  assert.match(result.text, /^word0 word1/);
  assert.ok(result.text.length < long.length);
});

test("a crash and a model error are failures with a reason", async () => {
  const place = setup();
  const { child, mark } = await start(place, [bash("sleep 300"), { say: "never" }]);
  await until("the command", () => running(mark, "sleep 300") && running(mark, "socat"));
  // The Pi itself, not a command below it. It gets no chance to clean up.
  const crash = Date.now();
  process.kill(piOf(mark), "SIGKILL");
  const crashed = await child.done;
  assert.ok(Date.now() - crash < 5_000);
  assert.equal(crashed.status, "failed");
  assert.match(crashed.error!, /SIGKILL/);
  assert.deepEqual(marked(mark), []);

  const { result } = await run(place, [{ error: "invented model error" }]);
  assert.equal(result.status, "failed");
  assert.match(result.error!, /invented model error/);

  const unknown = await run(place, [], { model: "nowhere/nothing-like-it" });
  assert.equal(unknown.result.status, "failed");
  assert.match(unknown.result.error!, /nothing-like-it/);
});

test("a child that cannot be started is a failure, not an exception", async () => {
  const place = setup();
  const missing = await run(place, [], { cwd: join(place.base, "missing") });
  assert.equal(missing.result.status, "failed");
  assert.match(missing.result.error!, /missing/);
  const odd = await run(place, [], { model: "with\0null" });
  assert.equal(odd.result.status, "failed");
  assert.ok(odd.result.error);
  // Node would turn a time this long into 1 ms.
  for (const limits of [{ timeoutMs: 2 ** 31 }, { timeoutMs: NaN }, { timeoutMs: -1 }, { graceMs: Infinity }]) {
    const { result } = await run(place, [{ say: "done" }], limits);
    assert.equal(result.status, "failed");
    assert.match(result.error!, /Ms must be/);
  }
});

test("too many open files is a failure, not an exception", () => {
  const place = setup();
  const script = join(place.base, "full.ts");
  writeFileSync(script, `import { openSync } from "node:fs";
    const { startChild } = await import(process.argv[2]);
    try { for (;;) openSync("/dev/null"); } catch {}
    const { status, error } = await startChild({ cwd: process.argv[3], folder: process.env.HOME + "/run", prompt: "go", model: "x/x", tools: [], timeoutMs: 60000 }).done;
    console.log(JSON.stringify({ status, error }));\n`);
  const command = [process.execPath, script, join(workspace, "extensions", "subagents", "child.ts"), place.project].map(quote).join(" ");
  const { stdout, stderr } = spawnSync("/bin/bash", ["-c", `ulimit -n 100; ${command}`], { env: environment(place, []).env, encoding: "utf8", timeout: 60_000 });
  assert.match(stdout, /"status":"failed","error":"/, stderr);
});

// Stands in for Pi, to try answers a real one rarely gives.
function fakePi(script: string): string {
  const own = newWorkspace(false);
  temps.push(own);
  save(join(own, "bin", "pi-next"), `#!${process.execPath}\n${script}\n`, 0o755);
  return own;
}

test("a Pi that answers nothing and ignores every request is still ended", async () => {
  const place = setup();
  const own = fakePi(`
    import { spawn } from "node:child_process";
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => {});
    spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    setInterval(() => {}, 1000);`);
  const started = Date.now();
  const { result } = await run(place, [], { workspace: own, timeoutMs: 200, graceMs: 200 });
  assert.equal(result.status, "timed-out");
  assert.ok(Date.now() - started < 20_000);
});

// A fake that calls onPrompt(id, streamingBehavior) for each prompt and ends when its input closes.
const fakeAnswers = (onPrompt: string) => fakePi(`
  import { spawn } from "node:child_process";
  import { appendFileSync } from "node:fs";
  const send = (...records) => process.stdout.write(records.map((record) => JSON.stringify(record) + "\\n").join(""));
  const started = (id) => ({ type: "response", id, success: true, data: { disposition: "started" } });
  const answer = (text) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
  const settled = { type: "agent_settled" };
  const onPrompt = ${onPrompt};
  let input = "";
  process.stdin.on("data", (data) => {
    const lines = (input + data).split("\\n");
    input = lines.pop();
    for (const record of lines.map((line) => JSON.parse(line))) {
      appendFileSync(process.env.PI_CHILD_LOG, JSON.stringify(record) + "\\n");
      if (record.type === "prompt") onPrompt(record.id, record.streamingBehavior);
      else send({ type: "response", id: record.id, success: true, data: {} });
    }
  });
  process.stdin.on("end", () => process.exit(0));`);

test("records that arrive all at once are handled in order", async () => {
  const place = setup();
  // The answer to a steer, and all that follows it, in one write.
  const steered = await start(place, [], {
    workspace: fakeAnswers(`(id, steer) => steer
      ? send(answer("first"), settled, started(id), answer("second"), settled)
      : send(started(id))`),
    timeoutMs: 5_000,
    graceMs: 1_000,
  });
  await steered.child.steer("one more thing");
  const { status, text } = await steered.child.done;
  assert.deepEqual({ status, text }, { status: "done", text: "second" });

  // The main process is busy until after the time limit, while the child finishes in time.
  const busy = await start(place, [], { workspace: fakeAnswers(`(id) => send(started(id), answer("in time"), settled)`), timeoutMs: 1_500 });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500);
  const result = await busy.child.done;
  assert.deepEqual([result.status, result.text], ["done", "in time"]);
  assert.equal(busy.requests().length, 1, "it was asked for another answer");
});

test("a child that sends too much is cut or stopped", async () => {
  const place = setup();
  // One line without an end.
  const endless = await run(place, [], {
    workspace: fakeAnswers(`(id) => { send(started(id)); const more = () => process.stdout.write("x".repeat(1e6), more); more(); }`),
  });
  assert.equal(endless.result.status, "failed");
  assert.match(endless.result.error!, /too much/);

  // Large but normal: an image, and the summary Pi sends at the end of a run, which we never read.
  const image = `{ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "image", data: "x".repeat(20e6) }] } }`;
  const summary = `{ type: "agent_end", messages: ["x".repeat(60e6)] }`;
  const large = await run(place, [], { workspace: fakeAnswers(`(id) => send(started(id), ${image}, answer("fine"), ${summary}, settled)`) });
  assert.deepEqual([large.result.status, large.result.text], ["done", "fine"]);

  const question = `{ type: "extension_ui_request", method: "confirm", id: "q", title: "t".repeat(1e5) }`;
  const { result } = await run(place, [], {
    workspace: fakeAnswers(`(id) => send(started(id), ...Array(500).fill(${question}), answer("y".repeat(1e6)), settled)`),
  });
  assert.equal(result.status, "done");
  assert.ok(result.text.length < 250_000);
  assert.match(result.text, /\[cut: 1000000 characters in all\]$/);
  assert.equal(result.questions.length, 21);
  assert.match(result.questions[0], /^t{100}.*\[cut: 100000 characters in all\]$/s);
  assert.match(result.questions[20], /480 more questions/);
  assert.ok(JSON.stringify(result.questions).length < 50_000);
});

test("a result names the model and the edits, and says whether trying again may help", async () => {
  const place = setup();
  const { result } = await run(place, [{ tool: "write", input: { path: "a.txt", content: "a" } }, { say: "done" }]);
  assert.equal(result.model, "scripted/scripted");
  assert.deepEqual(result.events.map(({ entry }: any) => [entry.customType, entry.data.tool]), [["model-edit", "write"]]);
  assert.deepEqual([result.lost, result.passing], [false, false]);

  const wrong = await run(place, [{ error: "invalid request" }]);
  assert.deepEqual([wrong.result.status, wrong.result.passing], ["failed", false]);
  const usedUp = await run(place, [{ error: "You exceeded your current quota" }]);
  assert.deepEqual([usedUp.result.status, usedUp.result.passing], ["failed", true]);

  const { child, mark } = await start(place, [bash("sleep 300"), { say: "never" }]);
  await until("the command", () => running(mark, "sleep 300"));
  process.kill(piOf(mark), "SIGKILL");
  const killed = await child.done;
  assert.deepEqual([killed.status, killed.passing, killed.lost], ["failed", true, true]);

  const broken = await run(place, [], { workspace: fakeAnswers(`(id) => { send(started(id)); process.stdout.write('{"type":"entry_app\\n'); send(answer("fine"), settled); }`) });
  assert.deepEqual([broken.result.status, broken.result.lost], ["done", true]);
});

test("what arrives after the end does not change the result", async () => {
  const place = setup();
  const question = JSON.stringify({ type: "extension_ui_request", method: "confirm", id: "q", title: "late" });
  // Not marked as ours, so it outlives the clean-up and holds the output open.
  const late = `spawn("/usr/bin/env", ["-i", "/bin/sh", "-c", "sleep 2.5; echo '${question.replaceAll('"', '\\"')}'"], { detached: true, stdio: ["ignore", "inherit", "ignore"] })`;
  const { result } = await run(place, [], {
    workspace: fakeAnswers(`(id) => { ${late}; send(started(id), ...Array(25).fill(${question}), answer("fine"), settled); }`),
  });
  assert.equal(result.questions.length, 21);
  await sleep(3_000);
  assert.equal(result.questions.length, 21);
});

test("a finished answer behind much other output is not called late", async () => {
  const place = setup();
  const noise = `{ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "x".repeat(3e6) }] } }`;
  const { child } = await start(place, [], { workspace: fakeAnswers(`(id) => send(started(id), ${noise}, answer("in time"), settled)`), timeoutMs: 1_500 });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500);
  const result = await child.done;
  assert.deepEqual([result.status, result.text], ["done", "in time"]);
});

test("an empty last answer is not reported as done", async () => {
  const place = setup();
  const { result } = await run(place, [{ say: "Looking.", ...bash("true") }, { say: "" }]);
  assert.equal(result.status, "failed");
  assert.match(result.error!, /no final answer/);
  assert.equal(result.text, "Looking.");
});

// The helper that cleans up beside each child.
const helperOf = (parent: number) =>
  Number(spawnSync("pgrep", ["-P", String(parent), "-f", "PI_SUBAGENT_RUN="], { encoding: "utf8" }).stdout.trim().split("\n")[0]);

test("a child whose clean-up helper dies is ended, with everything below it", async () => {
  const place = setup();
  const { child, mark } = await start(place, [bash("sleep 300"), { say: "never" }]);
  await until("the command", () => running(mark, "sleep 300") && running(mark, "socat"));
  process.kill(piOf(mark), "SIGSTOP"); // It cannot clean up either.
  process.kill(helperOf(process.pid), "SIGKILL");
  const result = await child.done;
  assert.equal(result.status, "failed");
  assert.match(result.error!, /helper/);
  assert.deepEqual(marked(mark), []);
});

test("European mode reaches every child, whatever the options", async () => {
  const place = setup();
  const own = fakePi(`
    import { writeFileSync } from "node:fs";
    writeFileSync(process.env.PI_CHILD_LOG, JSON.stringify(process.env.PI_WORKSPACE_EU ?? null) + "\\n");`);
  const every = { prompt: "/x", systemPrompt: "PI_WORKSPACE_EU=", model: "--no-eu", tools: ["read"], timeoutMs: 9_000, graceMs: 9_000 };
  for (const [value, options] of [["1", {}], ["1", every], [undefined, {}]] as const) {
    const { requests } = await run(place, [], { workspace: own, ...options, env: value ? { PI_WORKSPACE_EU: value } : {} });
    assert.deepEqual(requests, [value ?? null]);
  }
});

test("odd output is ignored, and costs are added up", async () => {
  const place = setup();
  const usage = (n: number) => ({ input: n, output: n * 10, cost: { total: n / 4 } });
  const events = [
    null,
    { type: "message_end" },
    { type: "extension_ui_request" },
    { type: "compaction_end", result: { usage: usage(1) } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "\u001b[31mfine é" }], stopReason: "stop", usage: usage(2) } },
    { type: "agent_settled" },
  ];
  const own = fakePi(`
    process.stdin.on("data", (data) => {
      const first = JSON.parse(String(data).split("\\n")[0]);
      if (first.type !== "prompt") return;
      const text = "not json\\n" + [{ type: "response", id: first.id, success: true, data: { disposition: "started" } }, ...${JSON.stringify(events)}]
        .map((event) => JSON.stringify(event) + "\\n").join("");
      // In small pieces, which split characters.
      const bytes = Buffer.from(text);
      for (let i = 0; i < bytes.length; i += 7) process.stdout.write(bytes.subarray(i, i + 7));
    });
    process.stdin.on("end", () => process.exit(0));`);
  const { result } = await run(place, [], { workspace: own });
  assert.deepEqual(result, {
    status: "done",
    text: "\u001b[31mfine é",
    questions: [],
    usage: { input: 3, output: 30, cost: 0.75 }, model: "undefined/undefined", events: [], lost: true, passing: false,
  });
});

// A main session of its own, so that it can be killed.
async function mainSession(place: Place, steps: Step[]) {
  const script = join(place.base, "main.ts");
  writeFileSync(
    script,
    `const { startChild } = await import(process.argv[2]);
    startChild({ cwd: process.argv[3], folder: process.env.HOME + "/run", prompt: "go", model: "scripted/scripted", tools: ["bash"], timeoutMs: 60000 });
    setInterval(() => {}, 1000);\n`,
  );
  const { mark, env } = environment(place, steps);
  const main = spawn(process.execPath, [script, join(workspace, "extensions", "subagents", "child.ts"), place.project], { env, stdio: "ignore" });
  return { main, mark };
}

test("killing the main process ends its child and everything below it within 5 seconds", async () => {
  const command = [bash("trap '' TERM HUP; sleep 300"), { say: "never" }];
  const gone = async (mark: string, when: string) =>
    until(`the end, killed ${when}; left: ${marked(mark).map(({ command }) => command)}`, () => marked(mark).length === 0, 5_000);

  const busy = await mainSession(setup(), command);
  await until("the command", () => running(busy.mark, "sleep 300") && running(busy.mark, "bwrap") && running(busy.mark, "socat"));
  busy.main.kill("SIGKILL");
  await gone(busy.mark, "during a command");

  // A child that cannot react.
  const stuck = await mainSession(setup(), command);
  await until("the command", () => running(stuck.mark, "sleep 300") && running(stuck.mark, "socat"));
  process.kill(piOf(stuck.mark), "SIGSTOP");
  stuck.main.kill("SIGKILL");
  await gone(stuck.mark, "with a frozen child");

  const early = await mainSession(setup(), command);
  await until("Pi", () => marked(early.mark).length > 1);
  early.main.kill("SIGKILL");
  await gone(early.mark, "while Pi starts");
});

test("six children at once do not affect each other", async () => {
  const places = Array.from({ length: 6 }, setup);
  const children = await Promise.all(
    places.map((place, i) =>
      start(place, i === 2 ? [{ error: "invented" }] : [bash(`sleep 1; echo ${i} > made; cat made`), { say: `answer ${i}` }], { prompt: `task ${i}` }),
    ),
  );
  await until("child 4", () => running(children[4].mark, "sleep 1"));
  await children[4].child.stop();
  const results = await Promise.all(children.map(({ child }) => child.done));
  assert.deepEqual(results.map(({ status }) => status), ["done", "done", "failed", "done", "stopped", "done"]);
  for (const i of [0, 1, 3, 5]) {
    assert.equal(results[i].text, `answer ${i}`);
    assert.equal(readFileSync(join(places[i].project, "made"), "utf8"), `${i}\n`);
    assert.match(JSON.stringify(children[i].requests()), new RegExp(`task ${i}`));
  }
  children.forEach(({ mark }) => assert.deepEqual(marked(mark), []));
});

test("nothing a child writes reaches the terminal of the main session", async () => {
  const place = setup();
  const own = newWorkspace();
  temps.push(own);
  save(join(own, "extensions", "loud.ts"), `import { writeFileSync } from "node:fs";
    export default () => {
      console.error("LOUD-stderr");
      try { writeFileSync("/dev/tty", "LOUD-tty"); } catch {}
    };\n`);
  const script = join(place.base, "main.ts");
  writeFileSync(script, `const { startChild } = await import(process.argv[2]);
    const { status } = await startChild({ cwd: process.argv[3], folder: process.env.HOME + "/run", prompt: "go", model: "scripted/scripted", tools: [], timeoutMs: 60000 }).done;
    console.log("main saw " + status);\n`);
  const { env } = environment(place, [{ say: "LOUD-answer" }]);
  const command = [process.execPath, script, join(own, "extensions", "subagents", "child.ts"), place.project].map(quote).join(" ");
  const { stdout } = spawnSync("/usr/bin/script", ["-qec", command, "/dev/null"], { env, encoding: "utf8", timeout: 60_000 });
  assert.match(stdout, /main saw done/);
  assert.ok(!stdout.includes("LOUD"), stdout);
});

test("a real Pi session can start a child", async () => {
  const place = setup();
  const extension = join(place.base, "delegate.ts");
  writeFileSync(extension, `import { startChild } from ${JSON.stringify(join(workspace, "extensions", "subagents", "child.ts"))};
    export default (pi) => pi.registerCommand("delegate", { handler: async (_args, ctx) => {
      const result = await startChild({ cwd: ctx.cwd, folder: process.env.HOME + "/run", prompt: "go", model: "scripted/scripted", tools: ["bash"], timeoutMs: 60000 }).done;
      ctx.ui.notify("child: " + JSON.stringify(result));
    } });\n`);
  const { mark, log, env } = environment(place, [bash("echo from the child"), { say: "answer" }]);
  // Without --unsafe being passed on: the child's command still runs in the sandbox.
  const { stdout } = await typeIntoPi({ workspace, cwd: place.project, calls: [], env, args: ["--unsafe", "-e", extension] }, ["/delegate"]);
  const note = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.message?.startsWith?.("child: "));
  assert.equal(JSON.parse(note.message.slice("child: ".length)).status, "done", note.message);
  assert.equal(toolResults(requests(log))[0].text.trim(), "from the child");
  assert.deepEqual(marked(mark), []);
});

test("a subagent does not start with permissions that were changed", async () => {
  const place = setup();
  const folder = join(place.home, "run");
  const start = (content: string, hash = createHash("sha256").update(content).digest("hex"), at: string | undefined = folder) => {
    save(join(folder, "permissions.json"), content);
    const env = { ...environment(place, []).env, PI_SUBAGENT_RUN: "x", PI_SUBAGENT_PERMISSIONS: hash, ...(at ? { PI_SUBAGENT_FOLDER: at } : {}) };
    return spawnSync(join(workspace, "bin", "pi-next"), ["--mode", "rpc", "--no-session", "--model", "scripted/scripted"], { cwd: place.project, env, input: "", encoding: "utf8" });
  };
  const sent = (changes: object = {}) => JSON.stringify({ readPaths: [], domains: ["a.example"], filesystem: { denyRead: ["x"] }, network: { deniedDomains: [] }, ...changes });
  const good = sent({ readPaths: [place.outside] });
  assert.equal(start(good).status, 0);
  const link = join(place.base, "link");
  symlinkSync(place.outside, link);
  for (const [name, run] of Object.entries({
    changed: start(good, createHash("sha256").update("other").digest("hex")),
    "not JSON": start("{"),
    "a write path": start(sent({ writePaths: ["/"] })),
    "a write path among the refusals": start(sent({ filesystem: { denyRead: [], allowWrite: ["/"] } })),
    "no refusals": start(sent({ filesystem: undefined })),
    "not a path": start(sent({ readPaths: ["a"] })),
    "a path that is now a link": start(sent({ readPaths: [link] })),
    "no hash": start(good, ""),
  })) {
    assert.notEqual(run.status, 0, name);
    assert.match(run.stderr, /permissions/, name);
  }
});
