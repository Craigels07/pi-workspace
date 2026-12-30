// European mode keeps web access and MCP off, in the main session and in subagents. Local servers only.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fakeMcp } from "./support/fake-mcp.ts";
import { fakeServer } from "./support/fake-server.ts";
import { asSubagent, start, typeIntoPi } from "./support/run-pi.ts";
import { script, type Step } from "./support/subagent-model.ts";
import { copyWorkspace } from "./support/workspace.ts";

const glm = "@cf/zai-org/glm-5.3";
const mcp = await fakeMcp();
const model = await fakeServer();
let base: string;
let workspace: string;
let project: string;

before(() => {
  const folder = resolve(import.meta.dirname, "..", ".test-workspaces");
  mkdirSync(folder, { recursive: true });
  base = mkdtempSync(join(folder, "eu-"));
  project = mkdtempSync(join(tmpdir(), "pi eu "));
  workspace = copyWorkspace(join(base, "workspace"));
  writeFileSync(join(workspace, "mcp.json"), JSON.stringify({ mcpServers: { linear: { url: mcp.url, exposure: "direct" } } }));
  const roles = join(workspace, "roles.json");
  writeFileSync(roles, JSON.stringify({ ...JSON.parse(readFileSync(roles, "utf8")), eu: [`cloudflare-workers-ai/${glm}`] }));
});
after(() => {
  mcp.close();
  model.close();
  for (const dir of [base, project]) rmSync(dir, { recursive: true, force: true });
});

// The names of all tools that the model is told about, and everything else in its first request.
async function firstRequest(args: string[], env: Record<string, string> = {}) {
  model.reset();
  const fakes = ["-e", join(import.meta.dirname, "support", "fake-providers.ts")];
  await typeIntoPi({ workspace, cwd: project, calls: [], model: null, args: [...args, ...fakes], env: { PI_FAKE_SERVER: model.url, CLOUDFLARE_ACCOUNT_ID: "invented", ...env } }, ["Read https://example.com/"]);
  const { body, model: used } = model.requests[0];
  const tools: string[] = (JSON.parse(body).tools ?? []).map((tool: any) => tool.name ?? tool.function.name);
  return { tools, used };
}

test("--eu offers no web and no MCP tools, also to subagents", async () => {
  const normal = await firstRequest([]);
  for (const name of ["web_search", "web_read", "mcp__linear__list_issues"]) assert.ok(normal.tools.includes(name), `${name} in ${normal.tools}`);
  const child = asSubagent(base);
  for (const [args, env] of [[["--eu"], {}], [[], { PI_WORKSPACE_EU: "1" }], [["--eu", "--tools", "read,web_search,web_read,mcp__*"], child]] as const) {
    const european = await firstRequest([...args], env);
    assert.equal(european.used, glm);
    assert.ok(european.tools.includes("read"));
    assert.deepEqual(european.tools.filter((name) => /web|mcp|tool_search/.test(name)), []);
  }
});

test("a subagent that --eu starts has no web and no MCP either, and nothing reaches them", async () => {
  const own = copyWorkspace(join(base, "scripted"));
  copyFileSync(join(import.meta.dirname, "support", "subagent-model.ts"), join(own, "extensions", "subagent-model.ts"));
  writeFileSync(join(own, "mcp.json"), JSON.stringify({ mcpServers: { linear: { url: mcp.url, exposure: "direct" } } }));
  writeFileSync(join(own, "roles.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(own, "roles.json"), "utf8")), eu: ["scripted/claude-a"] }));
  const seen = join(base, "seen");
  const forbidden: Step[] = [{ tool: "web_search", input: { query: "x" } }, { tool: "web_read", input: { url: "https://example.com/" } }, { tool: "mcp__linear__list_issues", input: {} }];
  const brief = script([...forbidden, { tool: "ls", input: {} }, { say: "tried" }]);
  const steps: Step[] = [...forbidden, { tool: "subagent", input: { jobs: [{ agent: "explore", title: "try", brief }] } }, { say: "finished" }];
  mcp.calls.length = 0;
  await start({ workspace: own, cwd: project, calls: [], model: null, args: ["--eu", "-p"], env: { PI_TEST_SEEN: seen, HOME: base } }, script(steps));
  const requests = readFileSync(seen, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const child of [false, true]) {
    const results = requests.findLast((request) => request.child === child).messages.filter((message: any) => message.role === "toolResult");
    assert.equal(results.length, 4);
    for (const { toolName, isError, content } of results.slice(0, 3)) assert.ok(isError && /not found/.test(content[0].text), `${toolName}: ${content[0].text}`);
    assert.ok(!results[3].isError, results[3].content[0].text);
  }
  assert.deepEqual(mcp.calls, []);
});
