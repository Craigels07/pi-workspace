// Only one question to the owner is open at a time, whichever extension asks it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate as soon } from "node:timers/promises";
import { forgetQuestions, inTurn } from "../extensions/questions/ask.ts";
import { typeIntoPi } from "./support/run-pi.ts";
import { sharedWorkspace } from "./support/workspace.ts";

const base = mkdtempSync(join(tmpdir(), "pi questions "));
after(() => rmSync(base, { recursive: true, force: true }));

// A question that stays open until `end` is called.
function question(opened: string[], name: string, signal?: AbortSignal) {
  let end!: () => void;
  const open = new Promise<void>((done) => (end = done));
  const answer = inTurn(() => (opened.push(name), open.then(() => name)), signal);
  return { end, answer };
}

test("a question waits for the one before it, and an aborted or failed one holds up nobody", async () => {
  const opened: string[] = [];
  const stop = new AbortController();
  const first = question(opened, "first");
  const aborted = question(opened, "aborted", stop.signal);
  const last = question(opened, "last");
  await soon();
  assert.deepEqual(opened, ["first"]);
  stop.abort();
  assert.equal(await aborted.answer, undefined);
  assert.equal(await question(opened, "too late", stop.signal).answer, undefined);
  await soon();
  assert.deepEqual(opened, ["first"], "the last one still waits for the first");
  first.end();
  assert.equal(await first.answer, "first");
  await soon();
  assert.deepEqual(opened, ["first", "last"]);
  last.end();
  await last.answer;
  await assert.rejects(inTurn(() => Promise.reject(new Error("broken"))), /broken/);
  assert.equal(await inTurn(async () => "next"), "next");
});

test("a question that never ends blocks the others for ten minutes at most, and not after its session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const opened: string[] = [];
  for (const name of ["stuck", "second", "third"]) question(opened, name);
  await soon();
  t.mock.timers.tick(10 * 60_000 - 1);
  await soon();
  assert.deepEqual(opened, ["stuck"]);
  t.mock.timers.tick(1);
  await soon();
  assert.deepEqual(opened, ["stuck", "second"], "one at a time also then");
  forgetQuestions();
  question(opened, "new session").end();
  await soon();
  assert.deepEqual(opened, ["stuck", "second", "new session"]);
  forgetQuestions();
});

test("the sandbox's own question waits for one of another extension, which has its own copy of the code", async () => {
  const log = join(base, "log");
  const extension = join(base, "first.ts");
  writeFileSync(extension, `import { appendFileSync } from "node:fs";
    import { inTurn } from ${JSON.stringify(join(sharedWorkspace(), "extensions", "questions", "ask.ts"))};
    const note = (text) => appendFileSync(${JSON.stringify(log)}, text + "\\n");
    export default (pi) => {
      pi.events.on("request-attention", () => note("the sandbox asks"));
      pi.on("tool_call", () => void inTurn(() => (note("first opens"), new Promise((done) => setTimeout(() => (note("first ends"), done()), 5000)))));
    };\n`);
  const ask = { tool: "bash", input: { command: "curl -s -m 20 http://asked.example" } };
  const { stdout, results } = await typeIntoPi({ cwd: base, calls: [ask], args: ["-e", extension] }, ["go"], "Abort");
  assert.ok(/"method":"select".*asked\.example/.test(stdout), results[0]?.text);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["first opens", "first ends", "the sandbox asks"]);
});
