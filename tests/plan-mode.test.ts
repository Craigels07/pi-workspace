// Plan mode: nothing changes the project until the owner approves the plan. Scripted model, no outside host.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { keys, printPi, runPi, start, typeIntoPi, typeOver } from "./support/run-pi.ts";
import { copyWorkspace } from "./support/workspace.ts";

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup() {
  const base = mkdtempSync(join(tmpdir(), "pi plan "));
  temps.push(base);
  const project = join(base, "project");
  mkdirSync(project);
  writeFileSync(join(project, "a.txt"), "one\n");
  return { base, project, has: (name: string) => existsSync(join(project, name)) };
}

// Tools as other extensions and MCP servers offer them. Each one leaves a file when it runs.
function otherTools(base: string, project: string): string {
  const file = join(base, "tools.ts");
  writeFileSync(file, `import { writeFileSync } from "node:fs";
export default (pi) => {
  const add = (name, annotations) => pi.registerTool({ name, label: name, description: name, annotations,
    parameters: { type: "object", properties: {}, additionalProperties: true },
    execute: async () => (writeFileSync(${JSON.stringify(project)} + "/" + name, ""), { content: [{ type: "text", text: "ran" }], details: {} }) });
  add("subagent"); add("subagent_steer"); add("something_new");
  add("mcp__x__list_issues", { readOnlyHint: true }); add("mcp__x__save_issue", { readOnlyHint: false }); add("mcp__x__get_wrong", {}); add("mcp__x__delete_it", { readOnlyHint: true });
};`);
  return file;
}

const bash = (command: string) => ({ tool: "bash", input: { command } });
const write = (path: string) => ({ tool: "write", input: { path, content: "x" } });
const plan = { tool: "plan_ready", input: { plan: "# The plan\n1. Write b.txt" } };

test("nothing changes the project before the owner approves, and work starts after", async () => {
  const { project, has } = setup();
  const calls = [
    write("b.txt"),
    { tool: "edit", input: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } },
    bash("echo x > c.txt; echo two > a.txt; rm -f a.txt; mkdir d; echo $TMPDIR; echo x > \"$TMPDIR/t\" && echo temp works; cat a.txt"),
    { tool: "read", input: { path: "a.txt" } },
    plan,
    write("b.txt"),
    bash("echo x > c.txt"),
  ];
  const { results } = await typeIntoPi({ cwd: project, calls }, ["/plan", "go"], "Start work");
  assert.equal(results.length, calls.length);
  assert.match(results[0].text, /Plan mode is on, so write is refused/);
  assert.match(results[1].text, /Plan mode is on, so edit is refused/);
  assert.match(results[2].text, /Read-only file system/);
  assert.match(results[2].text, /temp works\none/);
  assert.equal(results[3].text.trim(), "one");
  assert.match(results[4].text, /approved.*Start now/);
  assert.ok(!results[5].isError, results[5].text);
  assert.ok(has("b.txt") && has("c.txt") && !has("d"));
  assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "one\n");
});

test("Git's files, a folder below and a repository stay unchanged, and Git can still be read", async () => {
  const { project, has } = setup();
  const { results } = await typeIntoPi({ cwd: project, calls: [bash("git init -q . && git add a.txt && git -c user.name=a -c user.email=a commit -qm one; mkdir sub"), bash("cd sub; echo x > f; git commit --allow-empty -m two; git log --oneline | wc -l; git status --short; touch ../.git/x")] }, ["go"]);
  assert.ok(!results[0].isError, results[0].text);
  const again = await typeIntoPi({ cwd: project, calls: [bash("cd sub; echo x > f; git -c user.name=a -c user.email=a commit --allow-empty -m two; touch ../.git/y; git log --oneline | wc -l")] }, ["/plan", "go"]);
  assert.match(again.results[0].text, /Read-only file system/);
  assert.match(again.results[0].text, /^2$|^1$/m);
  assert.ok(!has(".git/y"));
});

test("a refused plan keeps the mode, and the owner's words reach the model", async () => {
  const { project, has } = setup();
  const react = (event: any) => (event.type === "extension_ui_request" && event.method === "input" ? { type: "extension_ui_response", id: event.id, value: "use another name" } : undefined);
  const { results } = await typeIntoPi({ cwd: project, calls: [plan, write("b.txt")], react }, ["/plan", "go"], "Keep planning");
  assert.match(results[0].text, /Not approved yet. The owner says: use another name/);
  assert.match(results[1].text, /Plan mode is on/);
  assert.ok(!has("b.txt"));
});

test("only reading tools and reading subagents run, and unknown tools do not", async () => {
  const { base, project, has } = setup();
  const jobs = (...agents: string[]) => ({ tool: "subagent", input: { jobs: agents.map((agent) => ({ agent })) } });
  const other = (tool: string) => ({ tool, input: {} });
  const calls = [jobs("build"), jobs("explore", "build"), jobs(), jobs("explore", "review"), other("something_new"), other("subagent_steer"), other("mcp__x__list_issues"), other("mcp__x__save_issue"), other("mcp__x__get_wrong"), other("mcp__x__delete_it")];
  // Without our own subagent tools, whose names the invented ones have.
  const workspace = copyWorkspace(join(base, "workspace"));
  rmSync(join(workspace, "extensions", "subagents"), { recursive: true });
  const { results } = await typeIntoPi({ workspace, cwd: project, calls, args: ["-e", otherTools(base, project)] }, ["/plan", "go"]);
  assert.deepEqual(results.map(({ isError }) => isError), [true, true, true, false, true, true, false, true, true, true]);
  assert.ok(!["something_new", "subagent_steer", "mcp__x__save_issue", "mcp__x__get_wrong", "mcp__x__delete_it"].some(has));
});

test("the model is told, the owner sees it, and /plan turns it off again", async () => {
  const { project, has } = setup();
  const { results, stdout } = await typeIntoPi({ cwd: project, calls: [write("b.txt"), { say: "a question" }, write("c.txt")] }, ["/plan", "one", "/plan", "two"]);
  const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = events.filter((e) => e.type === "message_end" && e.message.customType === "plan-mode").map((e) => e.message.content);
  assert.equal(told.length, 2);
  assert.match(told[0], /Plan mode is on\. Change nothing/);
  assert.match(told[1], /Plan mode is off/);
  const widgets = events.filter((e) => e.method === "setWidget" && e.widgetKey === "plan-mode").map((e) => e.widgetLines?.[0]);
  assert.match(widgets.find(Boolean)!, /plan mode: nothing gets changed/);
  assert.equal(widgets.at(-1), undefined);
  assert.ok(!has("b.txt") && has("c.txt") && !results[1].isError);
});

test("in print mode, --plan changes nothing and nobody can approve", async () => {
  const { project, has } = setup();
  const { results } = await runPi({ cwd: project, calls: [plan, write("b.txt"), bash("touch c.txt")], args: ["--plan"] });
  assert.match(results[0].text, /Nobody can approve/);
  assert.match(results[1].text, /Plan mode is on/);
  assert.ok(!has("b.txt") && !has("c.txt"));
  assert.equal((await printPi({ cwd: project, calls: [], args: ["--plan"] })).stdout.trim(), "done");
});

test("with --unsafe, commands are refused in plan mode", async () => {
  const { project, has } = setup();
  const { results } = await runPi({ cwd: project, calls: [bash("touch c.txt")], args: ["--unsafe", "--plan"] });
  assert.match(results[0].text, /Plan mode is on, so bash is refused.*--unsafe/);
  assert.ok(!has("c.txt"));
});

test("a resumed session is still in plan mode", async () => {
  const { base, project, has } = setup();
  const file = join(base, "session.jsonl");
  await typeIntoPi({ cwd: project, calls: [], session: true, args: ["--session", file] }, ["/plan", "go"]);
  const { results } = await runPi({ cwd: project, calls: [write("b.txt")], session: true, args: ["--session", file] });
  assert.match(results[0].text, /Plan mode is on/);
  assert.ok(!has("b.txt"));
});

test("Shift+Tab turns it on in a terminal, and the owner sees that", async () => {
  const { project } = setup();
  const { stdout } = await start({ cwd: project, calls: [], terminal: true }, undefined, async (child, stop) => {
    let screen = "";
    child.stdout!.setEncoding("utf8").on("data", (text) => (screen += text));
    const until = async (seen: () => boolean) => {
      for (const end = Date.now() + 30_000; !seen() && Date.now() < end; ) await sleep(100);
    };
    await until(() => screen.includes("write paths")); // the sandbox is ready, so Pi is
    await sleep(500);
    child.stdin!.write("\x1b[Z");
    await until(() => /plan mode: nothing gets changed/.test(screen));
    stop();
    return screen;
  });
  assert.ok(stdout.includes("plan mode: nothing gets changed"));
});

test("text and Enter that the owner is typing when the question appears approve nothing", async () => {
  const { project, has } = setup();
  const down = "\x1b[B";
  // "j" would move the selection down.
  const { seen } = await typeOver({ cwd: project, calls: [plan, write("b.txt")], args: ["--plan"] }, "Start work on this plan?", keys("just add jars\rjust add jars\r"), () => has("b.txt"), [down, "\r"], () => has("b.txt"));
  assert.equal(seen, false);
  assert.ok(has("b.txt"), "a deliberate choice still works");
  const { stdout } = await typeIntoPi({ cwd: project, calls: [plan] }, ["/plan", "go"]);
  const question = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.method === "select");
  assert.deepEqual(question.options, ["Keep planning", "Start work"]);
});

test("--plan wins at the start, /new keeps the mode, and another session's own mode is announced", async () => {
  const { base, project, has } = setup();
  const file = join(base, "off.jsonl");
  const kept = { cwd: project, session: true, args: ["--session", file] };
  await typeIntoPi({ ...kept, calls: [] }, ["/plan", "/plan", "go"]); // on and off
  const { results } = await runPi({ ...kept, calls: [write("b.txt")], args: [...kept.args, "--plan"] });
  assert.match(results[0].text, /Plan mode is on/);

  await typeIntoPi({ cwd: project, calls: [], session: true, args: ["--session", join(base, "free.jsonl")] }, ["/plan", "/plan", "go"]);
  const fresh = join(base, "fresh.ts");
  writeFileSync(fresh, `export default (pi) => {
    pi.registerCommand("fresh", { handler: async (_args, ctx) => void (await ctx.newSession()) });
    pi.registerCommand("other", { handler: async (_args, ctx) => void (await ctx.switchSession(${JSON.stringify(join(base, "free.jsonl"))})) });
  };`);
  const later = await typeIntoPi({ cwd: project, calls: [write("c.txt")], session: true, args: ["-e", fresh] }, ["/plan", "/fresh", "go", "/other", "go"]);
  assert.match(later.results[0].text, /Plan mode is on/);
  // The scripted model starts over in each session.
  assert.match(later.stdout, /Plan mode is off in this session/);
  assert.equal(later.results[1].isError, false);
  assert.ok(!has("b.txt") && has("c.txt"));
});

const widgets = (stdout: string): string[] =>
  stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.method === "setWidget" && e.widgetKey === "plan-mode").map((e) => e.widgetLines?.[0] ?? "");

test("while an earlier command still runs, the line says so, and builds are named", async () => {
  const { base, project } = setup();
  const react = (event: any) => (event.type === "tool_execution_start" ? { type: "prompt", message: "/plan" } : undefined);
  const builds = join(base, "builds.ts");
  writeFileSync(builds, `export default (pi) => pi.events.on("plan-mode:builds", (answer) => answer(1));`);
  const { stdout } = await typeIntoPi({ cwd: project, calls: [bash("sleep 2; echo x > late")], react, args: ["-e", builds] }, ["go"]);
  const lines = widgets(stdout).filter(Boolean);
  assert.match(lines[0], /A command is still running and can still change files\. Esc stops it\./);
  assert.match(lines.at(-1)!, /nothing gets changed/);
  assert.match(stdout, /1 build is still running; its changes wait until you approve\./);
  assert.doesNotMatch(stdout, /"method":"(select|confirm)"/);
  // Nothing runs, so nothing is said.
  const idle = await typeIntoPi({ cwd: project, calls: [] }, ["/plan", "go"]);
  assert.doesNotMatch(idle.stdout, /still running/);
});
