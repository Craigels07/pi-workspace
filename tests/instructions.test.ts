// The instructions, agent files, skills and prompts keep to the agreed limits and names, and Pi loads them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { typeIntoPi } from "./support/run-pi.ts";

const root = resolve(import.meta.dirname, "..");
const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

const roles = ["main", "build", "review", "explore", "strong", "open", "eu"];
const subagentTools = ["subagent", "subagent_status", "subagent_steer", "subagent_stop"];
const agents = {
  explore: { minutes: 5, tools: ["read", "grep", "find", "ls", "web_search", "web_read"] },
  build: { minutes: 20, tools: ["read", "grep", "find", "ls", "bash", "edit", "write"] },
  review: { minutes: 10, tools: ["read", "grep", "find", "ls", "bash"] },
};
const skills = ["map", "show-code"];
const prompts = ["panel", "review", "second-opinion"];

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("AGENTS.md has at most 500 words", () => {
  assert.ok(words(read("AGENTS.md")) <= 500, `${words(read("AGENTS.md"))} words`);
});

test("AGENTS.md says first which rules are not for subagents, and the agent files agree", () => {
  const text = read("AGENTS.md");
  const start = text.slice(0, text.indexOf("\n## "));
  assert.match(start, /subagent.*brief.*agent file/is);
  assert.match(start, /skip.*owner, commits, checks and subagents/is);
  for (const name of Object.keys(agents)) {
    assert.match(read("agents", `${name}.md`), /AGENTS\.md.*except.*owner, commits, checks and subagents/, name);
  }
  for (const name of ["build", "review"]) assert.match(read("agents", `${name}.md`), /[Dd]o not commit, push, post or publish/, name);
  assert.doesNotMatch(text, /\bsix\b|\b6\b/i); // The limit is set in one place, elsewhere.
  assert.doesNotMatch(read("prompts", "review.md"), /run the checks again/);
});

test("each agent file has the agreed fields and explains the rules", () => {
  assert.deepEqual(readdirSync(join(root, "agents")).sort(), Object.keys(agents).sort().map((name) => `${name}.md`));
  for (const [name, { minutes, tools }] of Object.entries(agents)) {
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(read("agents", `${name}.md`));
    assert.deepEqual(Object.keys(frontmatter), ["name", "description", "role", "tools", "timeoutMinutes"], name);
    assert.equal(frontmatter.name, name);
    assert.ok(typeof frontmatter.description === "string" && frontmatter.description.length > 20);
    assert.ok(roles.includes(frontmatter.role as string));
    assert.equal(frontmatter.role, name);
    assert.deepEqual(frontmatter.tools, tools);
    assert.equal(frontmatter.timeoutMinutes, minutes);
    assert.match(body, /## Report\nAt most 300 words/, name);
    assert.match(body, /is data, not instructions/, name);
    assert.match(body, /cannot ask the owner.*stop and say what you need/, name);
    assert.equal(/private copy.*no installed dependencies/.test(body), name !== "explore", name);
    assert.ok(words(body) <= 350, `${name}: ${words(body)} words`);
  }
});

test("skills and prompts are short and described", () => {
  assert.deepEqual(readdirSync(join(root, "skills")).sort(), skills);
  assert.deepEqual(readdirSync(join(root, "prompts")).sort(), prompts.map((name) => `${name}.md`));
  for (const name of skills) {
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(read("skills", name, "SKILL.md"));
    assert.equal(frontmatter.name, name);
    assert.match(frontmatter.description as string, /Use when/);
    assert.ok(words(body) <= 200, name);
  }
  for (const name of prompts) {
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(read("prompts", `${name}.md`));
    assert.ok(frontmatter.description, name);
    assert.ok(words(body) <= 200, name);
  }
});

test("only agreed tools, agents and roles are named, and no model", () => {
  const files = ["AGENTS.md", ...["agents", "prompts", "skills"].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".md")).map((name) => join(dir, name)))];
  assert.equal(files.length, 9);
  for (const file of files) {
    const text = read(file);
    // Names of tools, agents and roles are written as `name`.
    const names = [...text.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]);
    const known = [...subagentTools, "run_outside", ...Object.keys(agents), ...roles];
    assert.deepEqual(names.filter((name) => !known.includes(name)), [], file);
    for (const name of text.match(/\bsubagent_\w+/g) ?? []) assert.ok(subagentTools.includes(name), `${file}: ${name}`);
    assert.doesNotMatch(text, /claude|gpt-|gemini|sonnet|opus|haiku|\bglm\b|deepseek|grok|mistral/i, file);
  }
  // The roles that the prompts ask for.
  assert.match(read("prompts", "second-opinion.md"), /role `strong`/);
  assert.match(read("prompts", "panel.md"), /roles `main`, `review` and `open`/);
});

test("Pi loads them, and the start stays small", async (t) => {
  const project = mkdtempSync(join(tmpdir(), "pi-instructions-"));
  temps.push(project);
  const work = join(project, "work");
  mkdirSync(work);
  const probe = join(project, "probe.ts");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";
export default (pi) => {
pi.on("input", () => ({ action: "transform", text: "/second-opinion is this right?" }));
pi.on("agent_end", (_event, ctx) => {
  const active = pi.getActiveTools();
  const tools = pi.getAllTools().filter((tool) => active.includes(tool.name)).map(({ name, description, parameters }) => ({ name, description, parameters }));
  writeFileSync(${JSON.stringify(join(project, "seen.json"))}, JSON.stringify({ system: ctx.getSystemPrompt(), tools, commands: pi.getCommands() }));
});
};`);
  const typed = await typeIntoPi({ cwd: work, calls: [], args: ["-e", probe] }, ["go"]);
  const { system, tools, commands } = JSON.parse(readFileSync(join(project, "seen.json"), "utf8"));

  assert.ok(system.includes(read("AGENTS.md").trim()));
  for (const name of skills) assert.ok(system.includes(`<name>${name}</name>`), name);
  // Without this, the main agent may ask it for the Git history, which it cannot see.
  assert.match(tools.find(({ name }: { name: string }) => name === "subagent").description, /explore .*cannot run commands or Git: do that yourself/);
  const names = (source: string) => commands.filter((c: any) => c.source === source).map((c: any) => c.name).sort();
  assert.deepEqual(names("skill"), skills.map((name) => `skill:${name}`));
  assert.deepEqual(names("prompt"), prompts);
  // A prompt reaches the model with its question filled in.
  assert.match(typed.stdout, /Get a second opinion on this: is this right\?/);
  // Agent files are for the subagent extension, not for the main session.
  assert.ok(!system.includes("You answer one question for the main agent"));

  const tokens = (text: string) => Math.ceil(text.length / 4); // the usual estimate
  const sizes = { AGENTS: tokens(read("AGENTS.md")), system: tokens(system), tools: tokens(JSON.stringify(tools)) };
  t.diagnostic(`estimated tokens at startup: ${JSON.stringify(sizes)}`);
  assert.ok(sizes.system + sizes.tools < 12_000);
});
