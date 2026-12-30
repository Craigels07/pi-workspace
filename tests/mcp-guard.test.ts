// MCP: reading is free, and everything else asks the owner. Local fake server only, nothing contacts Linear.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { onlyReads } from "../extensions/mcp-guard/reading.ts";
import { fakeMcp } from "./support/fake-mcp.ts";
import { asSubagent, keys, runPi, typeIntoPi, typeOver } from "./support/run-pi.ts";
import { copyWorkspace } from "./support/workspace.ts";

const root = resolve(import.meta.dirname, "..");
// The example for Linear in the guide.
const guide = readFileSync(join(root, "docs", "guide.md"), "utf8");
const real = JSON.parse(/```json\n(\{\s*"mcpServers"[^]*?)```/.exec(guide)?.[1] ?? "{}");
const server = await fakeMcp();
let base: string;
let workspace: string;
let project: string;

before(() => {
  mkdirSync(join(root, ".test-workspaces"), { recursive: true });
  base = mkdtempSync(join(root, ".test-workspaces", "mcp-"));
  project = mkdtempSync(join(tmpdir(), "pi mcp "));
  workspace = copyWorkspace(join(base, "workspace"));
  // The same settings with another address.
  writeFileSync(join(workspace, "mcp.json"), JSON.stringify({ mcpServers: { linear: { ...real.mcpServers.linear, url: server.url } } }));
});
after(() => {
  server.close();
  for (const dir of [base, project]) rmSync(dir, { recursive: true, force: true });
});

const call = (name: string, input: object = {}) => ({ tool: `mcp__linear__${name}`, input });
const find = { tool: "tool_search", input: { query: "issue of the tracker" } };
const type = (calls: object[], answer: string, more: object = {}, lines = ["go"]) =>
  typeIntoPi({ workspace, cwd: project, calls: calls as any, ...more }, lines, answer);
const questions = (stdout: string) => stdout.split("\n").filter((line) => /"method":"select"/.test(line)).map((line) => JSON.parse(line).title);

test("which MCP tools only read: the server and the name must both say so", () => {
  const tool = (name: string, readOnlyHint?: boolean, destructiveHint?: boolean) => onlyReads(name, [{ name, annotations: { readOnlyHint, destructiveHint } }]);
  assert.ok(tool("mcp__linear__list_issues", true) && tool("mcp__linear__get_issue", true) && tool("mcp__linear__get-issue", true) && tool("mcp__linear__getIssue", true));
  for (const name of ["save_issue", "create_comment", "getaway", "listen", "delete_list", "update_get", "delete__list_x", ""]) assert.ok(!tool(`mcp__linear__${name}`, true), name);
  // Linear's connector uses names of this kind.
  for (const name of ["ListIssues", "SearchEntities", "RetrieveEntities", "GetCurrentUser", "listIssues", "ListProjectUpdates", "get_URL"]) assert.ok(tool(`mcp__linear__${name}`, true), name);
  for (const name of ["ListComments", "list_comments", "get_attachment", "GetAttachment", "list_commits", "ListNotifications", "list_subscribers", "list_locks"]) assert.ok(tool(`mcp__linear__${name}`, true), name);
  for (const verb of ["notify", "comment", "push", "transfer", "make", "clone", "attach", "lock", "toggle", "subscribe", "commit"]) assert.ok(!tool(`mcp__linear__get_and_${verb}`, true), verb);
  for (const name of ["CreateIssue", "UpdateIssue", "GetOrCreateIssue", "ListAndArchive", "search_and_replace", "get_and_delete", "find_and_merge", "RunAutomation", "SendMessage", "READAndSend", "Getaway", "list_\u0455end"]) assert.ok(!tool(`mcp__linear__${name}`, true), name);
  assert.ok(!tool("mcp__linear__ListIssues"));
  assert.ok(!tool("mcp__linear__list_issues"));
  assert.ok(!tool("mcp__linear__list_issues", false));
  assert.ok(!tool("mcp__linear__list_issues", true, true));
  assert.ok(!onlyReads("mcp__linear__list_issues", []));
  assert.ok(onlyReads("read_mcp_resource", []));
});

test("mcp.json is shipped without a server, so that Pi contacts none by itself", () => {
  assert.deepEqual(JSON.parse(readFileSync(join(root, "mcp.json"), "utf8")), { mcpServers: {} });
});

test("the guide's example holds Linear's address and nothing secret", () => {
  assert.deepEqual(Object.keys(real), ["mcpServers"]);
  assert.deepEqual(Object.keys(real.mcpServers), ["linear"]);
  const { url, exposure, description, ...rest } = real.mcpServers.linear;
  assert.equal(url, "https://mcp.linear.app/mcp");
  assert.ok(exposure === "deferred" && description);
  assert.deepEqual(rest, {});
});

test("reading is free, and a write asks with everything it would send", async () => {
  server.calls.length = 0;
  const title = `Fix \u001b[2Jit\nteam: other ${"x".repeat(5_000)}`;
  const { results, stdout } = await type([find, call("list_issues", { query: "a" }), call("save_issue", { title, query: "b" })], "Yes, send it");
  assert.ok(results.every(({ isError }) => !isError), JSON.stringify(results));
  assert.deepEqual(server.names(), ["list_issues", "save_issue"]);
  assert.equal(server.calls[1].arguments.title, title);
  const [question, ...more] = questions(stdout);
  assert.equal(more.length, 0);
  // It fits on a small screen, and says that there is more.
  assert.match(question, /^Send this to Linear\? \(save_issue\)\n  query: b\n  title: Fix \[2Jit\n    team: other\s+x+\n[^]*\n  \.\.\. and \d+ more lines\. All of it is above\.$/);
  assert.ok(question.split("\n").length <= 11);
  const above = stdout.split("\n").filter((line) => /"method":"notify"/.test(line)).map((line) => JSON.parse(line).message);
  assert.ok(above.some((text) => text.includes(`    team: other ${"x".repeat(5_000)}`)));
});

test("a no reaches the model, and nothing is sent. Hints and names alone are not enough", async () => {
  server.calls.length = 0;
  const { results, stdout } = await type([find, call("save_issue"), call("get_unmarked"), call("archive_issue")], "No");
  assert.equal(questions(stdout).length, 3);
  for (const result of results.slice(1)) assert.match(result.text, /The owner said no/);
  assert.deepEqual(server.names(), []);
});

// "j" would move the selection down, to the yes.
const typings: Record<string, Array<string | number>> = {
  "at once": keys("just a jig\rjust a jig\r"),
  "3 seconds later": [3_000, ...keys("the project is the shop one\r")],
  "with a pause": [...keys("the "), 700, ...keys("project\r")],
  "an unmarked paste": [1_000, "just this\r"],
  "an unmarked paste of two lines": [1_000, "j\rj\r\n"],
  "a marked paste": [1_000, "\x1b[200~just this\rjust this\x1b[201~\r"],
};
for (const [name, typed] of Object.entries(typings)) {
  test(`what the owner types into the question sends nothing: ${name}`, async () => {
    server.calls.length = 0;
    const options = { workspace, cwd: project, calls: [find, call("save_issue", { title: "x" })] };
    const { seen, screen } = await typeOver(options, "Send this to Linear?", typed, () => server.names(), ["\x1b[B", "\r"], () => server.calls.length > 0);
    assert.deepEqual(seen, []);
    assert.deepEqual(server.names(), ["save_issue"], "a deliberate choice still works");
    assert.ok(screen.includes("Keys count after a short pause."));
  });
}

test("Escape says no at once, and the first answer is no", async () => {
  server.calls.length = 0;
  const done = join(project, "done");
  const options = { workspace, cwd: project, calls: [find, call("save_issue"), { tool: "write", input: { path: "done", content: "" } }] };
  const { seen } = await typeOver(options, "Send this to Linear?", ["\x1b"], () => existsSync(done), [], () => existsSync(done));
  assert.ok(seen);
  assert.deepEqual(server.names(), []);
  const { stdout } = await type([find, call("save_issue")], "No");
  const question = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.method === "select");
  assert.deepEqual(question.options, ["No", "Yes, send it"]);
});

test("a script asks for each write too", async () => {
  server.calls.length = 0;
  const code = `const out = [];
for (const name of ["list_issues", "save_issue", "save_issue"]) { try { await tools["mcp__linear__" + name]({ title: "t" }); out.push("ran"); } catch (error) { out.push(String(error)); } }
return out;`;
  const { results, stdout } = await type([{ tool: "codemode", input: { code } }], "No", { args: ["--tools", "codemode,tool_search,mcp__*"] });
  assert.equal(questions(stdout).length, 2, JSON.stringify(results));
  assert.deepEqual(server.names(), ["list_issues"]);
});

test("nobody to ask, a subagent, plan mode: writes are refused without a question", async () => {
  server.calls.length = 0;
  const print = await runPi({ workspace, cwd: project, calls: [find, call("save_issue"), call("list_issues")] });
  assert.match(print.results[1].text, /nobody can be asked here/);
  assert.ok(!print.results[2].isError);
  const child = await type([find, call("save_issue"), call("list_issues")], "Yes", { env: asSubagent(base) });
  assert.match(child.results[1].text, /Subagents have no MCP/);
  assert.match(child.results[2].text, /Subagents have no MCP/);
  const planned = await type([find, call("save_issue"), call("list_issues")], "Yes", {}, ["/plan", "go"]);
  assert.match(planned.results[1].text, /[Pp]lan mode is on/);
  assert.ok(!planned.results[2].isError);
  assert.deepEqual([...questions(child.stdout), ...questions(planned.stdout)], []);
  assert.deepEqual(server.names(), ["list_issues", "list_issues"]);
});

test("neither commands nor file tools can read or change the login that Pi stores", async () => {
  const login = join(workspace, "mcp-auth.json");
  writeFileSync(login, '{"invented":"secret-login"}', { mode: 0o600 });
  writeFileSync(join(workspace, "mcp.log"), "secret-login");
  // Also with the workspace itself as the project.
  for (const cwd of [project, workspace]) {
    const calls = [
      { tool: "read", input: { path: login } },
      { tool: "bash", input: { command: `cat '${login}' '${join(workspace, "mcp.log")}'; cat mcp-auth.json; true` } },
      { tool: "grep", input: { pattern: "secret-login", path: cwd } },
      { tool: "write", input: { path: login, content: "x" } },
      { tool: "bash", input: { command: `echo x > '${login}'; true` } },
    ];
    const { results } = await runPi({ workspace, cwd, calls });
    for (const { text } of results) assert.doesNotMatch(text, /"invented"|secret-login$/m);
    assert.ok(results[0].isError && results[3].isError);
  }
  assert.equal(readFileSync(login, "utf8"), '{"invented":"secret-login"}');
});
