// Roles and fallback against a local server that answers and fails like the real providers.
// Pi's own provider code runs, with invented keys. No outside host is contacted.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, beforeEach, test } from "node:test";
import { getBuiltinModel, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { subagentEditFamilies } from "../extensions/model-roles/edits.ts";
import { failureKind } from "../extensions/model-roles/errors.ts";
import { family, reviewModelFor } from "../extensions/model-roles/roles.ts";
import { rest, resting } from "../extensions/model-roles/state.ts";
import { fakeServer, type Reply } from "./support/fake-server.ts";
import { printPi, typeIntoPi } from "./support/run-pi.ts";
import { copyWorkspace } from "./support/workspace.ts";

const root = resolve(import.meta.dirname, "..");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const shipped: Record<string, string[]> = readJson(join(root, "roles.json"));
// The tests' own table, so that they do not depend on the owner's choices.
const roles = {
  main: ["anthropic/claude-opus-5-6", "openai-codex/gpt-6.2-sol"],
  build: ["anthropic/claude-sonnet-5-6", "openai-codex/gpt-6.2-sol"],
  review: ["openai-codex/gpt-6.2-sol", "google/gemini-4-carbon", "anthropic/claude-opus-5-6"],
  explore: ["openai-codex/gpt-6-luna", "anthropic/claude-haiku-5-5"],
  strong: ["openai-codex/gpt-6.3-astra", "anthropic/claude-fable-5-2"],
  open: ["cloudflare-workers-ai/@cf/zai-org/glm-5.3"],
  eu: [] as string[],
};

const opus = "claude-opus-5-6";
const sol = "gpt-6.2-sol";
const gemini = "gemini-4-carbon";
const glm = "@cf/zai-org/glm-5.3";

// What each service really sends. The text of the account parts is invented.
const account = "account-1234-invented";
const anthropicError = (status: number, type: string, message: string): Reply => ({ status, body: { type: "error", error: { type, message } } });
const overloaded = anthropicError(529, "overloaded_error", "Overloaded");
const rateLimited = anthropicError(429, "rate_limit_error", `This request would exceed the rate limit of ${account}. Please try again later.`);
const noCredit = anthropicError(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.");
const accountsUsedUp: Reply = {
  status: 429,
  body: { error: { type: "rate_limit_error", message: "All accounts are over their rate-limit windows. Try again in 7200s." } },
};
const signedOut = anthropicError(401, "authentication_error", "invalid x-api-key");
const badRequest = anthropicError(400, "invalid_request_error", "messages.0: unexpected field");
const planUsedUp: Reply = { status: 429, body: { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: Math.floor(Date.now() / 1000) + 7200 } } };
const googleUsedUp: Reply = {
  status: 429,
  body: { error: { code: 429, message: "You exceeded your current quota, please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" } },
};

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi roles "));
  temps.push(dir);
  return dir;
}

// A workspace with short waits and, for European mode, a stand-in list.
mkdirSync(join(root, ".test-workspaces"), { recursive: true });
const base = mkdtempSync(join(root, ".test-workspaces", "roles-"));
temps.push(base);
function workspaceWith(name: string, change: (roles: any) => void = () => {}): string {
  const workspace = copyWorkspace(join(base, name));
  const settings = readJson(join(workspace, "settings.json"));
  Object.assign(settings, { retry: { baseDelayMs: 10 }, compaction: { keepRecentTokens: 1 } });
  writeFileSync(join(workspace, "settings.json"), JSON.stringify(settings));
  const changed = structuredClone(roles);
  change(changed);
  writeFileSync(join(workspace, "roles.json"), JSON.stringify(changed));
  return workspace;
}
const workspace = workspaceWith("normal");
const europe = workspaceWith("europe", (roles) => (roles.eu = [`cloudflare-workers-ai/${glm}`]));
const stateFile = join(workspace, "resting-models.jsonl");

const server = await fakeServer();
after(() => {
  server.close();
  temps.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
beforeEach(() => {
  server.reset();
  rmSync(stateFile, { force: true });
  rmSync(join(europe, "resting-models.jsonl"), { force: true });
});

type Options = { react?: (event: any) => object | undefined; model?: string | null; args?: string[]; env?: Record<string, string>; cwd?: string; session?: boolean; workspace?: string };
const setup = (options: Options) => ({
  workspace,
  cwd: tempDir(),
  calls: [],
  model: null,
  ...options,
  args: [...(options.args ?? []), "-e", join(import.meta.dirname, "support", "fake-providers.ts")],
  env: { PI_FAKE_SERVER: server.url, CLOUDFLARE_ACCOUNT_ID: "invented", ...options.env },
});

async function talk(lines: string[], options: Options = {}) {
  const { stdout, stderr, results } = await typeIntoPi(setup(options), lines);
  const events: any[] = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const notices: string[] = events.filter((event) => event.method === "notify").map((event) => event.message);
  const answers: any[] = events.filter((event) => event.type === "message_end" && event.message.role === "assistant").map((event) => event.message);
  const said = answers.at(-1)?.content.map((part: any) => part.text ?? "").join("");
  const editEntries = events.filter((event) => event.type === "entry_appended" && event.entry.customType === "model-edit").map((event) => event.entry);
  return { events, stderr, results, notices, answers, said, last: answers.at(-1), editEntries };
}

test("roles.json is complete, and the settings start with the roles", () => {
  assert.deepEqual(Object.keys(shipped), Object.keys(roles));
  const settings = readJson(join(root, "settings.json"));
  assert.equal(`${settings.defaultProvider}/${settings.defaultModel}`, "role/main");
  // Only roles in the Ctrl+P list: Pi warns at every start about each model there that has no login.
  const listed: string[] = settings.enabledModels;
  assert.deepEqual(listed.filter((model) => !model.startsWith("role/")), []);
  for (const model of listed) assert.ok(shipped[model.slice(5)]?.length, model);
  // Providers from models.json are not known here.
  const builtin: string[] = getBuiltinProviders();
  for (const model of Object.values(shipped).flat()) {
    const [provider, ...id] = model.split("/");
    assert.ok(id.length > 0, model);
    if (builtin.includes(provider)) assert.ok(getBuiltinModel(provider as any, id.join("/") as never), model);
  }
});

test("only a used-up plan or a passing fault is a reason to switch", () => {
  const anthropic = (status: number, type: string, message: string) => `${status} ${JSON.stringify({ type: "error", error: { type, message } })}`;
  const kinds: Record<string, string[]> = {
    limit: [
      anthropic(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API."),
      anthropic(400, "invalid_request_error", "You have reached your specified API usage limits. You will regain access on 2027-01-01."),
      anthropic(402, "billing_error", "Payment required"),
      "429 All accounts are over their rate-limit windows. Try again in 60s.",
      anthropic(429, "rate_limit_error", 'key "x" is over its daily budget of 5 tokens per day'),
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~401 min.",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~404 min.",
      "Codex error: The usage limit has been reached",
      "429 [plan] Your quota is used up",
      "Summarization failed: You have hit your ChatGPT usage limit (plus plan).",
      '429: {"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}',
      '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}',
      '429: {"message":"you have used up your daily free allocation of 10,000 neurons","code":4006}',
      // A list, cut short, or with more text behind it.
      '400: [{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access"}}]',
      '[{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}]',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to acc',
      `${anthropic(400, "invalid_request_error", "Your credit balance is too low to access")} (request 1)`,
      // As sent by the providers.
      'Mistral API error (402): {"object":"error","message":"You need a subscription to access this API.","code":"2314","raw_status_code":402}',
      '{"object":"error","message":"You need a subscription to access this API.","code":"2314","raw_status_code":402}',
      '402: {"message":"Add usage credits or subscribe and save up to 66%: https://ollama.com/plans","type":"api_error","param":null,"code":null}',
      "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
      "429 You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
    ],
    busy: [
      '503: {"message":"The model is being loaded","type":"server_error","code":"model_not_found"}',
      anthropic(529, "overloaded_error", "Overloaded"),
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      anthropic(429, "rate_limit_error", "proxy queue full"),
      "fetch failed: connect ECONNREFUSED 127.0.0.1:8080",
      "terminated: other side closed",
      "Codex SSE response headers timed out after 300000ms",
      "Summarization failed: 503 Service Unavailable",
    ],
    missing: [
      '410: {"errors":[{"message":"AiError: Model has been deprecated: x was deprecated on 2026-11-20. See the model catalog for alternatives"}]}',
      "410 status code (no body)",
      `404: {"message":"The model 'X' does not exist or is not available.","type":"invalid_request_error","param":"model","code":"model_not_found"}`,
      anthropic(404, "not_found_error", "model: claude-x"),
    ],
    undefined: [
      anthropic(401, "authentication_error", "invalid x-api-key"),
      anthropic(503, "authentication_error", "Codex account cannot refresh its token"),
      anthropic(403, "permission_error", "Your account has no access: see billing"),
      '401: {"message":"xAI token refresh failed (HTTP 400): {\\"error\\":\\"invalid_grant\\"}","type":"proxy_error","code":"upstream_auth_missing"}',
      '{"error":{"code":403,"message":"service unavailable for this project","status":"PERMISSION_DENIED"}}',
      '{"error":{"code":403,"message":"service unavailable for this project"}}',
      "No API key for provider: openai-codex",
      "Provider is not configured: google",
      anthropic(400, "invalid_request_error", "tools.3.custom.name: 'check_usage_limit' does not match the pattern"),
      anthropic(400, "invalid_request_error", "messages.0: the text 'quota exceeded' is not allowed here"),
      anthropic(400, "invalid_request_error", "messages.0: 'Your credit balance is too low' is not allowed here"),
      anthropic(404, "not_found_error", "no page about credit balance"),
      '{"error":{"code":400,"message":"fix the timeout and rate limit in your tool","status":"INVALID_ARGUMENT"}}',
      '{"type":"error","error":{"type":"invalid_request_error","message":"timeout must be a number"}}',
      "422: rate limit must be a number",
      '400 {"input":{"type":"billing_error"},"error":{"type":"invalid_request_error"',
      '{"input":{"code":"insufficient_quota"},"error":{"type":"invalid_request_error","message":"no such fie',
      '[{"error":{"code":400,"message":"fix the rate limit","status":"INVALID_ARGUMENT"}}]',
      '{"type":"error","error":{"type":"invalid_request_error","message":"rate limit is not a num',
      `${anthropic(400, "invalid_request_error", 'not allowed: {"message":"Your credit balance is too low"}')} (request 1)`,
      "Codex error: Invalid value: 'rate limit'",
      anthropic(400, "invalid_request_error", "tools.0: timeout must be a number"),
      anthropic(400, "invalid_request_error", "prompt is too long: 250000 tokens > 200000 maximum"),
      "Something nobody has seen before",
      "",
    ],
  };
  for (const [kind, texts] of Object.entries(kinds)) {
    for (const text of texts) assert.equal(String(failureKind(text)), kind, text);
  }
  // The ChatGPT backend's errors reach us without their status, which Pi tells separately.
  assert.equal(failureKind("Tool 'a': rate limit is not a property"), "busy");
  assert.equal(failureKind("Tool 'a': rate limit is not a property", 400), undefined);
});

test("six processes can record resting models at once", async () => {
  const file = join(tempDir(), "state.jsonl");
  const code = `const { rest } = await import(process.argv[1]);
    for (let i = 0; i < 300; i++) rest(process.argv[2], "provider/model-" + process.argv[3]);`;
  const state = join(root, "extensions", "model-roles", "state.ts");
  const writers = Array.from({ length: 6 }, (_, i) => spawn(process.execPath, ["--input-type=module", "-e", code, state, file, String(i)], { stdio: "inherit" }));
  for (const [code] of await Promise.all(writers.map((writer) => once(writer, "exit")))) assert.equal(code, 0);
  assert.deepEqual([...resting(file).keys()].sort(), Array.from({ length: 6 }, (_, i) => `provider/model-${i}`));
  assert.ok(readFileSync(file).length < 100_000, "the file stays small");
});

test("a damaged state file or one from the future does no harm", () => {
  const file = join(tempDir(), "state.jsonl");
  assert.equal(resting(file).size, 0);
  writeFileSync(file, `{"model":"a/b","un`);
  rest(file, "c/d");
  assert.deepEqual([...resting(file).keys()], ["c/d"]);
  assert.equal(resting(file, Date.now() + 10 * 60_000 + 1).size, 0);
  writeFileSync(file, `null\n{"model":"a/b","until":${Date.now() + 1e10}}\n`);
  assert.equal(resting(file).size, 0);
});

test("a review goes to another model family if one is available", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "roles.json"), JSON.stringify(roles));
  process.env.PI_CODING_AGENT_DIR = dir;
  const [codex, google, claude] = roles.review;
  assert.equal(family(claude), "anthropic");
  assert.equal(family(`cloudflare-workers-ai/${glm}`), "glm");
  assert.equal(family("github-copilot/claude-opus-5-6"), "anthropic");
  assert.deepEqual(reviewModelFor(["anthropic"]), { model: codex, family: "different" });
  assert.deepEqual(reviewModelFor(["openai"]), { model: google, family: "different" });
  assert.deepEqual(reviewModelFor(["anthropic", "openai"]), { model: google, family: "different" });
  assert.deepEqual(reviewModelFor(["openai", "google"]), { model: claude, family: "different" });
  for (const unknown of [[], [""], ["", "anthropic"]]) {
    assert.deepEqual(reviewModelFor(unknown), { model: codex, family: "unknown" });
  }
  rest(join(dir, "resting-models.jsonl"), codex);
  assert.deepEqual(reviewModelFor(["anthropic"]), { model: google, family: "different" });
  rest(join(dir, "resting-models.jsonl"), google);
  assert.deepEqual(reviewModelFor(["anthropic"]), { model: claude, family: "same" });
  assert.deepEqual(reviewModelFor(["openai", "google", "anthropic"]), { model: claude, family: "same" });
  delete process.env.PI_CODING_AGENT_DIR;
});

test("Pi starts on the first model of role/main", async () => {
  const { said, last, notices } = await talk(["hello"]);
  assert.equal(said, `answer from ${opus}`);
  assert.equal(`${last.provider}/${last.model}`, roles.main[0]);
  assert.deepEqual(notices, []);
});

test("one passing fault is retried on the same model", async () => {
  server.reply(opus, overloaded, { text: "fine again" });
  const { said, notices } = await talk(["hello"]);
  assert.equal(said, "fine again");
  assert.deepEqual(server.models(), [opus, opus]);
  assert.deepEqual(notices, []);
});

for (const [name, failure] of Object.entries({
  overloaded,
  "rate limited": rateLimited,
  "a lost connection": { text: "half an ans", breaks: "drop" } as Reply,
  "an error in the middle": { text: "half an ans", breaks: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } } as Reply,
})) {
  test(`a second fault moves on, once and visibly: ${name}`, async () => {
    server.reply(opus, failure);
    const { said, notices } = await talk(["hello"]);
    assert.equal(said, `answer from ${sol}`);
    assert.deepEqual(server.models(), [opus, opus, sol]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /^role\/main: anthropic\/claude-opus-5-6 is not answering, now openai-codex\/gpt-6\.2-sol$/);
    assert.ok(!server.requests[2].body.includes("half an ans"), "the failed attempt is not sent on");
  });
}

for (const [name, failure] of Object.entries({ noCredit, accountsUsedUp })) {
  test(`a used-up account moves on at once: ${name}`, async () => {
    server.reply(opus, failure);
    const { said, notices } = await talk(["hello"]);
    assert.equal(said, `answer from ${sol}`);
    assert.deepEqual(server.models(), [opus, sol]);
    assert.deepEqual(notices, ["role/main: anthropic/claude-opus-5-6 has reached its limit, now openai-codex/gpt-6.2-sol"]);
  });
}

test("print mode continues too, and says so on stderr", async () => {
  server.reply(opus, accountsUsedUp);
  const { stdout, stderr, code } = await printPi(setup({}));
  assert.equal(code, 0, stderr);
  assert.equal(stdout.trim(), `answer from ${sol}`);
  assert.match(stderr, /^role\/main: .* has reached its limit, now /m);
});

test("the list is followed to its end, and then the error is shown", async () => {
  server.reply(sol, planUsedUp);
  server.reply(gemini, googleUsedUp);
  const first = await talk(["hello"], { model: "role/review" });
  assert.equal(first.said, `answer from ${opus}`);
  assert.deepEqual(server.models(), [sol, gemini, opus]);
  assert.equal(first.notices.length, 2);

  server.reset();
  rmSync(stateFile);
  server.reply(sol, planUsedUp);
  server.reply(gemini, googleUsedUp);
  server.reply(opus, accountsUsedUp);
  const second = await talk(["hello"], { model: "role/review" });
  assert.equal(second.last.stopReason, "error");
  // Pi itself tries the last one a few more times.
  assert.deepEqual([...new Set(server.models())], [sol, gemini, opus]);
  assert.ok(server.requests.length <= 6);
  assert.match(second.notices.at(-1)!, /^role\/review: no model left\. openai-codex\/gpt-6\.2-sol rests until \d\d:\d\d, a new message tries again now$/);
});

test("a retired model is named, and nothing takes its place silently", async () => {
  server.reply(opus, { status: 410, body: { errors: [{ message: "AiError: Model has been deprecated" }] } });
  const { last, notices } = await talk(["hello"]);
  assert.equal(last.stopReason, "error");
  assert.deepEqual(server.models(), [opus]);
  assert.deepEqual(notices, ["role/main: anthropic/claude-opus-5-6 does not exist or was retired. Change it in roles.json"]);
});

test("an invalid request that mentions limits does not switch or rest a model", async () => {
  server.reply(sol, { status: 400, body: { error: { message: "Tool 'check': rate limit exceeded is not a valid name", type: "invalid_request_error" } } });
  const { last } = await talk(["hello"], { model: "role/review" });
  assert.equal(last.stopReason, "error");
  assert.deepEqual([...new Set(server.models())], [sol]);
  assert.ok(!existsSync(stateFile));
});

// A project with a long wait before each retry, so that a test can act in it.
function slowRetries(): string {
  const cwd = tempDir();
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ retry: { baseDelayMs: 20_000 } }));
  return cwd;
}

for (const type of ["abort_retry", "abort"]) {
  test(`stopping during the wait before a retry stops everything: ${type}`, async () => {
    server.reply(opus, overloaded);
    const react = (event: any) => (event.type === "auto_retry_start" ? { type } : undefined);
    const { notices } = await talk(["hello"], { cwd: slowRetries(), args: ["--approve"], react });
    assert.deepEqual(server.models(), [opus]);
    assert.deepEqual(notices, []);
    assert.ok(!existsSync(stateFile));
  });
}

test("a side call to another role leaves the running turn alone", async () => {
  server.reply(opus, accountsUsedUp);
  server.reply(sol, planUsedUp);
  const env = { PI_FAKE_SIDE_ASK: "role/explore" };
  const { last } = await talk(["hello"], { env });
  assert.equal(last.stopReason, "error");
  const main = server.models().filter((model) => model !== "gpt-6-luna");
  assert.ok(main.length < server.models().length, "the side calls were made");
  assert.ok(main.length <= 8, `${main.length} requests`);

  server.reset();
  rmSync(stateFile);
  server.reply(opus, overloaded);
  server.reply(sol, { tool: { name: "write", input: { path: "a.txt", content: "x" } } }, { text: "done" });
  assert.equal((await talk(["hello"], { env })).said, "done");
  assert.deepEqual(server.models().filter((model) => model !== "gpt-6-luna"), [opus, opus, sol, sol]);
});

test("switching ends, even if something keeps changing the role", async () => {
  for (const model of [opus, "gpt-6-luna", sol, "claude-haiku-5-5"]) {
    server.reply(model, model.startsWith("gpt") ? planUsedUp : noCredit);
  }
  const { last, notices } = await talk(["hello"], { env: { PI_FAKE_ALTERNATE: "main,explore" } });
  assert.equal(last.stopReason, "error");
  assert.ok(server.requests.length <= 10, `${server.requests.length} requests`);
  assert.match(notices.at(-1)!, /^role\/(main|explore): stopped after 5 switches without an answer, a new message tries again$/);
});

test("nothing answers: Pi stops after a few attempts", async () => {
  for (const model of [sol, opus]) server.reply(model, { status: 503, body: { error: { type: "server_error", message: "Service unavailable" } } });
  const { last } = await talk(["hello"]);
  assert.equal(last.stopReason, "error");
  assert.ok(server.requests.length <= 5, `${server.requests.length} requests`);
});

for (const [name, failure] of Object.entries({
  "signed out": signedOut,
  "invalid request": badRequest,
  unknown: { status: 418, body: { error: { message: "Something new" } } } as Reply,
})) {
  test(`no switch, the error is shown: ${name}`, async () => {
    server.reply(opus, failure);
    const { last, notices } = await talk(["hello"]);
    assert.equal(last.stopReason, "error");
    assert.deepEqual(server.models(), [opus]);
    assert.deepEqual(notices, []);
    assert.ok(!existsSync(stateFile));
  });
}

test("a first choice without a login is an error, a later one is skipped", async () => {
  const first = await talk(["hello"], { env: { PI_FAKE_SIGNED_OUT: "anthropic" } });
  assert.match(first.last.errorMessage, /role\/main: no login for anthropic/);
  // It says what to do, because this is the first thing that a new user meets.
  assert.match(first.last.errorMessage, /Sign in with \/login, or put a model you have first in "main" in .*\/roles\.json, then \/reload\.$/);
  assert.deepEqual(server.models(), []);

  server.reply(sol, planUsedUp);
  const later = await talk(["hello"], { model: "role/review", env: { PI_FAKE_SIGNED_OUT: "google" } });
  assert.equal(later.said, `answer from ${opus}`);
  assert.deepEqual(server.models(), [sol, opus]);
});

test("a slow answer is waited for", async () => {
  server.reply(opus, { text: "slow but fine", waitMs: 4_000 });
  const { said } = await talk(["hello"]);
  assert.equal(said, "slow but fine");
  assert.deepEqual(server.models(), [opus]);
});

test("a tool call from a failed answer never runs, and the next model's runs once", async () => {
  const cwd = tempDir();
  const write = (name: string) => ({ name: "write", input: { path: name, content: "x" } });
  server.reply(opus, { tool: write("failed.txt"), breaks: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } });
  server.reply(sol, { tool: write("good.txt") }, { text: "done" });
  const { results, said } = await talk(["hello"], { cwd });
  assert.equal(said, "done");
  assert.ok(!existsSync(join(cwd, "failed.txt")));
  assert.ok(existsSync(join(cwd, "good.txt")));
  assert.equal(results.length, 1);
  // The turn stays on the fallback.
  assert.deepEqual(server.models(), [opus, opus, sol, sol]);
  assert.ok(!server.requests[3].body.includes("failed.txt"));
});

test("a failure after tool calls keeps their results and does not repeat them", async () => {
  const cwd = tempDir();
  server.reply(opus, { tool: { name: "write", input: { path: "one.txt", content: "x" } } }, accountsUsedUp);
  const { results, said } = await talk(["hello"], { cwd });
  assert.equal(said, `answer from ${sol}`);
  assert.equal(results.length, 1);
  assert.deepEqual(server.models(), [opus, opus, sol]);
  assert.match(server.requests[2].body, /one\.txt/);
  assert.match(server.requests[2].body, /function_call_output/);
});

test("other processes skip a resting model, and it returns after the rest", async () => {
  server.reply(opus, accountsUsedUp, { text: "back" });
  await talk(["hello"]);
  server.requests.length = 0;
  const second = await talk(["hello"]);
  assert.deepEqual(server.models(), [sol]);
  assert.deepEqual(second.notices, ["role/main: anthropic/claude-opus-5-6 is resting after a failure, now openai-codex/gpt-6.2-sol"]);

  server.requests.length = 0;
  writeFileSync(stateFile, `${JSON.stringify({ model: roles.main[0], until: Date.now() - 1 })}\n`);
  assert.equal((await talk(["hello"])).said, "back");
  assert.deepEqual(server.models(), [opus]);
});

test("the state and the notices hold no part of the error", async () => {
  server.reply(opus, rateLimited);
  const { notices } = await talk(["hello"]);
  assert.ok(!notices.join().includes(account));
  assert.ok(!readFileSync(stateFile, "utf8").includes(account));
});

test("a model chosen by hand is never rerouted", async () => {
  server.reply(opus, accountsUsedUp);
  const byFlag = await talk(["hello"], { model: roles.main[0] });
  assert.equal(byFlag.last.stopReason, "error");
  assert.deepEqual([...new Set(server.models())], [opus]);
  assert.deepEqual(byFlag.notices, []);

  server.reset();
  const later = await talk([`/choose ${roles.main[0]}`, "hello"]);
  assert.equal(later.said, `answer from ${opus}`, "although it is resting");
  assert.deepEqual(server.models(), [opus]);
});

test("another role chosen in the middle of a turn takes over at once", async () => {
  server.reply(opus, { tool: { name: "write", input: { path: "a.txt", content: "x" } } });
  const { said } = await talk(["hello"], { env: { PI_FAKE_CHOOSE_LATER: "role/explore" } });
  assert.equal(said, "answer from gpt-6-luna");
  assert.deepEqual(server.models(), [opus, "gpt-6-luna"]);
});

test("shortening the session falls back too", async () => {
  server.reply(opus, { text: "one" }, accountsUsedUp);
  const { notices } = await talk(["hello", "/shorten"]);
  assert.deepEqual(server.models(), [opus, opus, sol]);
  assert.equal(notices[0], "role/main: anthropic/claude-opus-5-6 has reached its limit, now openai-codex/gpt-6.2-sol");
  assert.match(notices[1], /^summary: [^]*answer from gpt-6\.2-sol$/);
});

test("a passing fault while shortening is retried first", async () => {
  server.reply(opus, { text: "one" }, overloaded, { text: "two" });
  const { notices } = await talk(["hello", "/shorten"]);
  assert.deepEqual(server.models(), [opus, opus, opus]);
  assert.match(notices[0], /^summary: [^]*two$/);

  server.reset();
  server.reply(opus, { text: "one" }, badRequest);
  const failed = await talk(["hello", "/shorten"]);
  assert.match(failed.notices.join(), /^no summary: /);
  assert.ok(!server.models().includes(sol));
});

test("every model that ran a tool which can change files is a possible author", async () => {
  const cwd = tempDir();
  const call = (name: string, input: object): Reply => ({ tool: { name, input } });
  server.reply(
    opus,
    call("write", { path: "a.txt", content: "x" }),
    call("read", { path: "a.txt" }),
    call("ls", {}),
    call("other", {}),
    accountsUsedUp,
  );
  // This command changes nothing. Nobody can tell from outside, so it counts.
  server.reply(sol, call("bash", { command: "true" }), { text: "done" });
  const { editEntries, results, events } = await talk(["hello"], { cwd, env: { PI_FAKE_TOOLS: "other" } });
  assert.equal(results.length, 5, JSON.stringify(results));
  const edits = editEntries.map((entry) => entry.data);
  assert.deepEqual(edits.map(({ model, family, tool }) => [model, family, tool]), [
    [roles.main[0], "anthropic", "write"],
    [roles.main[0], "anthropic", "other"],
    [roles.main[1], "openai", "bash"],
  ]);
  assert.match(edits[0].path, /a\.txt$/);
  // The events are all that a parent process sees of a subagent.
  assert.deepEqual(subagentEditFamilies(events), ["anthropic", "openai"]);
});

test("a tool is taken for read-only only if it is Pi's own or the safety extension's", async () => {
  const names = ["read", "grep", "find", "ls"];
  const authors = async (options: Options) => {
    server.reset();
    server.reply(opus, ...names.map((name): Reply => ({ tool: { name, input: { path: ".", pattern: "x" } } })), { text: "done" });
    const { editEntries, results } = await talk(["hello"], options);
    assert.deepEqual(results.map(({ tool }) => tool), names);
    return editEntries.map((entry) => entry.data.tool);
  };
  assert.deepEqual(await authors({}), []);
  assert.deepEqual(await authors({ env: { PI_FAKE_TOOLS: "ls,grep" } }), ["grep", "ls"]);

  // The safety extension may replace Pi's file tools with its own.
  const replaced = workspaceWith("replaced-tools");
  const file = join(replaced, "extensions", "safety", "index.ts");
  const start = "export default function (pi: ExtensionAPI) {\n";
  const code = readFileSync(file, "utf8");
  assert.ok(code.includes(start));
  const own = `pi.registerTool({ name: "ls", label: "ls", description: "ls", parameters: { type: "object", properties: {} } as any, execute: async () => ({ content: [{ type: "text", text: "own" }], details: {} }) });\n`;
  writeFileSync(file, code.replace(start, start + own));
  assert.deepEqual(await authors({ workspace: replaced }), []);
});

test("changes that a fork or /tree leaves behind still count for the review", async () => {
  const write = (path: string): Reply => ({ tool: { name: "write", input: { path, content: "x" } } });
  const work = ["one", `/choose ${roles.main[1]}`, "two"];
  const run = async (lines: string[], options: Options) => {
    server.reset();
    server.reply(opus, write("a.txt"), { text: "done" });
    server.reply(sol, write("b.txt"), { text: "done" });
    const { notices } = await talk([...lines, "/reviewer"], options);
    return JSON.parse(notices.at(-1)!);
  };
  const [codex, google] = roles.review;
  const unknown = { families: ["anthropic", ""], model: codex, family: "unknown" };

  assert.deepEqual(await run([...work, "/go-back"], {}), { families: ["anthropic", "openai"], model: google, family: "different" });

  const cwd = tempDir();
  assert.deepEqual(await run([...work, "/branch-off"], { cwd, session: true }), unknown);
  assert.deepEqual(["a.txt", "b.txt"].map((name) => existsSync(join(cwd, name))), [true, true]);
  // By name: --continue goes by file time, which can be the same for the fork and its origin.
  const files = readdirSync(join(workspace, "sessions")).map((name) => join(workspace, "sessions", name));
  const headers = files.map((file) => ({ file, ...JSON.parse(readFileSync(file, "utf8").split("\n")[0]) }));
  const fork = headers.find((header) => header.cwd === realpathSync(cwd) && header.parentSession);
  assert.deepEqual(await run([], { cwd, session: true, args: ["--session", fork.file] }), unknown);

  // Without a session file, Pi does not say in the session that it is a fork.
  assert.deepEqual(await run([...work, "/branch-off"], {}), unknown);
});

test("a project cannot change the roles", async () => {
  const cwd = tempDir();
  const other = JSON.stringify({ ...roles, main: [`cloudflare-workers-ai/${glm}`] });
  mkdirSync(join(cwd, ".pi"));
  for (const path of ["roles.json", ".pi/roles.json"]) writeFileSync(join(cwd, path), other);
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ roles: JSON.parse(other), retry: { enabled: false } }));
  server.reply(opus, accountsUsedUp);
  await talk(["hello"], { cwd, args: ["--approve"] });
  assert.deepEqual(server.models(), [opus, sol]);
});

// European mode. The stand-in list holds one model on the local server.

const eu = (lines: string[], options: Options = {}) => talk(lines, { workspace: europe, args: ["--eu"], ...options });

test("--eu stops while no European model is configured", () => {
  for (const [args, env] of [[["--eu"], {}], [[], { PI_WORKSPACE_EU: "1" }]] as const) {
    const { status, stderr } = spawnSync(join(workspace, "bin", "pi-next"), [...args, "-p", "hello"], {
      cwd: tempDir(),
      env: { HOME: tempDir(), PATH: process.env.PATH, PI_OFFLINE: "1", ...env },
      encoding: "utf8",
    });
    assert.equal(status, 1);
    assert.match(stderr, /^pi-next: European mode needs a model, but the "eu" list in .*roles\.json is empty\.$/m);
  }
});

test("--eu needs the reviewed version of Pi", () => {
  const code = `const { onlyEuropean } = await import(process.argv[1]);
    onlyEuropean({ on() {} }, ["a/b"]); console.log("started");`;
  const start = (version: string) => {
    const dir = tempDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    const file = join(root, "extensions", "model-roles", "europe.ts");
    return spawnSync(process.execPath, ["--input-type=module", "-e", code, file], { env: { ...process.env, PI_PACKAGE_DIR: dir }, encoding: "utf8" });
  };
  assert.equal(start("1.12.0").stdout.trim(), "started");
  const other = start("1.12.1");
  assert.equal(other.status, 1);
  assert.match(other.stderr, /European mode was checked with Pi 1\.12\.0 only, and this is 1\.12\.1/);
});

test("--eu sends every role to the European list, and never beyond it", async () => {
  for (const role of ["role/main", "role/strong", "role/eu"]) {
    server.reset();
    const { said } = await eu(["hello"], { model: role });
    assert.equal(said, `answer from ${glm}`);
  }
  server.reset();
  server.reply(glm, { status: 429, body: { errors: [{ code: 4006, message: "you have used up your daily free allocation of 10,000 neurons" }] } });
  const { last } = await eu(["hello"]);
  assert.equal(last.stopReason, "error");
  assert.deepEqual([...new Set(server.models())], [glm]);
});

test("--eu refuses another model by flag, by hand and from an extension", async () => {
  const refused = "European mode: anthropic/claude-opus-5-6 is refused, now role/eu";
  assert.ok((await eu(["hello"], { model: roles.main[0] })).notices.includes(refused));
  assert.ok((await eu([`/choose ${roles.main[0]}`, "hello"])).notices.includes(refused));
  const direct = await eu([`/ask ${roles.main[0]}`]);
  assert.match(direct.notices.join("\n"), /direct: error European mode: anthropic\/claude-opus-5-6 is not on the "eu" list/);
  assert.deepEqual(server.models(), [glm, glm]);
});

test("--eu holds without the other extensions", async () => {
  const { said } = await eu(["hello"], { model: roles.main[0], args: ["--unsafe", "--eu", "--no-extensions"] });
  assert.equal(said, `answer from ${glm}`);
  assert.deepEqual(server.models(), [glm]);
});

test("--eu starts no MCP servers", async () => {
  const marker = join(tempDir(), "marker");
  const config = join(europe, "mcp.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { invented: { command: "touch", args: [marker] } } }));
  await eu(["hello"]);
  assert.ok(!existsSync(marker));
  await talk(["hello"], { workspace: europe });
  assert.ok(existsSync(marker), "without --eu it does start");
  rmSync(config);
});

test("--eu covers a resumed session and its shortening", async () => {
  const cwd = tempDir();
  await talk(["hello"], { workspace: europe, cwd, session: true, model: roles.main[0] });
  assert.deepEqual(server.models(), [opus]);
  server.requests.length = 0;
  await eu(["again", "/shorten"], { cwd, session: true, args: ["--eu", "--continue"] });
  assert.deepEqual([...new Set(server.models())], [glm]);
  assert.ok(server.requests.length >= 2);
});

test("subagents inherit --eu, and a project cannot turn it off", async () => {
  const cwd = tempDir();
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: opus, enabledModels: [roles.main[0]] }));
  await talk(["hello"], { workspace: europe, cwd, args: ["--approve"], env: { PI_WORKSPACE_EU: "1" } });
  assert.deepEqual(server.models(), [glm]);
});

test("--eu gives shell commands no network, even to domains allowed otherwise", async () => {
  const local = createServer((_request, response) => response.end("reached"));
  await new Promise<void>((done) => local.listen(0, "127.0.0.1", done));
  after(() => local.close());
  const sandbox = join(europe, "sandbox.json");
  const policy = readJson(sandbox);
  policy.network.allowedDomains.push("localhost", "127.0.0.1");
  writeFileSync(sandbox, JSON.stringify(policy));
  const { port } = local.address() as AddressInfo;
  const command = `curl --noproxy '' -s -m 5 http://localhost:${port}/ || echo no answer`;
  const call: Reply[] = [{ tool: { name: "bash", input: { command } } }, { text: "done" }];

  server.reply(opus, ...call);
  const normal = await talk(["hello"], { workspace: europe });
  assert.match(normal.results[0].text, /reached/);

  // This provider's stand-in sends no tool calls, so the command is typed instead.
  const { shell } = await typeIntoPi(setup({ workspace: europe, args: ["--eu"] }), [`!${command}`]);
  assert.ok(!shell[0].output.includes("reached"), shell[0].output);
});
