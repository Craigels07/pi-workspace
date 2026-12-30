// What the first request holds with everything loaded, recorded by a local fake provider. MCP tools must not be
// in it. A token is taken as four characters.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fakeMcp } from "./support/fake-mcp.ts";
import { fakeServer } from "./support/fake-server.ts";
import { typeIntoPi } from "./support/run-pi.ts";
import { copyWorkspace } from "./support/workspace.ts";

const folder = resolve(import.meta.dirname, "..", ".test-workspaces");
mkdirSync(folder, { recursive: true });
const base = mkdtempSync(join(folder, "size-"));
const project = mkdtempSync(join(tmpdir(), "pi size "));
const model = await fakeServer();
// As many tools as a large server has.
const mcp = await fakeMcp(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`list_things_${i}`, { readOnlyHint: true }])));
after(() => {
  mcp.close();
  model.close();
  for (const dir of [base, project]) rmSync(dir, { recursive: true, force: true });
});

test("the first request stays small, and MCP tools wait until they are searched for", async (t) => {
  const workspace = copyWorkspace(join(base, "workspace"));
  const linear = { url: mcp.url, exposure: "deferred", description: "Linear issues, projects and documents" };
  writeFileSync(join(workspace, "mcp.json"), JSON.stringify({ mcpServers: { linear } }));
  const args = ["-e", join(import.meta.dirname, "support", "fake-providers.ts")];
  await typeIntoPi({ workspace, cwd: project, calls: [], model: null, args, env: { PI_FAKE_SERVER: model.url } }, ["hello"]);
  const { system, tools, messages } = JSON.parse(model.requests[0].body);
  const names = tools.map(({ name }: { name: string }) => name);
  for (const name of ["read", "bash", "edit", "write", "web_search", "web_read", "subagent", "tool_search"]) assert.ok(names.includes(name), name);
  assert.ok(!names.some((name: string) => name.startsWith("mcp__")), names.join());
  assert.match(JSON.stringify(system), /mcp__linear/);
  const tokens = Math.round(JSON.stringify({ system, tools, messages }).length / 4);
  t.diagnostic(`about ${tokens} tokens in the first request`);
  // The goal for the whole start is 12,000. A project's own AGENTS.md comes on top.
  assert.ok(tokens < 6_000, String(tokens));
});
