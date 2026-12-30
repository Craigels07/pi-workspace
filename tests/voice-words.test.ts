// What the voice bridge and the /live extension read out of spoken words, and how money is counted.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { spokenRisks, toolRisks, visible } from "../extensions/voice/risk.ts";
import { Ledger, serverCost } from "../voice/ledger.ts";
import { LIMITS } from "../voice/limits.ts";
import { place } from "../extensions/voice/spoken.ts";
import { aboutScreen, clip, courtesy, forSpeech, pieces, stopRequest, Transcript } from "../voice/words.ts";
import { addition, clean, newRequest, screenshot, shortRequest } from "../extensions/voice/conversation.ts";

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("stop the task: only as a request of its own", () => {
  for (const text of ["Stop the task.", "stop the task", "Okay, stop the task please", "No, wait. Cancel that job!", "Pi, stop working", "please abort the run now", "can you stop the task?", "Stoppe die Aufgabe"]) {
    assert.equal(stopRequest(text), "only", text);
  }
  assert.equal(stopRequest("Stop the task and run the tests instead."), "with more");
  for (const text of ["Don't stop the task", "stop the task queue from retrying", "How do I stop the job in cron", "stop", "wait, stop talking", "never cancel the task", "explain why they stop the task"]) {
    assert.equal(stopRequest(text), undefined, text);
  }
});

test("requests about the screen", () => {
  for (const text of ["What's on my screen?", "fix this error", "Can you see what I'm looking at", "read the page here", "Was siehst du auf dem Bildschirm?"]) {
    assert.equal(aboutScreen(text), true, text);
  }
  for (const text of ["run the tests", "add a function that sorts names", "explain the ledger"]) assert.equal(aboutScreen(text), false, text);
});

test("risky requests, by their words", () => {
  const cases: Array<[string, string[]]> = [
    ["Delete the build folder", ["destructive"]],
    ["get rid of the old branches", ["destructive"]],
    ["Push it to GitHub", ["outbound"]],
    ["Send an e-mail to the team", ["outbound"]],
    ["open a pull request", ["outbound"]],
    ["deploy it and buy the domain", ["outbound", "money"]],
    ["Lösche den Ordner", ["destructive"]],
    ["überschreib die Datei", ["destructive"]],
    ["Schick das an Anna", ["outbound"]],
    ["empty the database", ["destructive"]],
    ["kill the staging server", ["destructive"]],
    ["undo my changes", ["destructive"]],
    ["put it on GitHub", ["outbound"]],
    ["make a PR", ["outbound"]],
    ["go live", ["outbound"]],
    ["run the tests", []],
    ["sort them in order to compare", []],
    ["what does the error message say", []],
    // Not recognised, because no word names the risk. The check on Pi's tools is the second net.
    ["make those old files go away", []],
  ];
  for (const [text, kinds] of cases) assert.deepEqual(spokenRisks(text), kinds, text);
});

test("risky tool calls", () => {
  const bash = (command: string) => toolRisks("bash", { command }, true);
  for (const command of ["rm -rf build", "cd x && rm -r y", "sudo rm -fr /tmp/x", "git reset --hard", "git clean -fd", "find . -name x -delete", "git branch -D old", "rm *.log", "docker rm x", "docker container rm x", "git -c a=b reset --hard", "rm one.txt", "rm -f x", "/bin/rm -rf x", "\\rm x", "bash -c 'rm -rf x'", "{ rm -rf x; }", "if true; then rm -rf x; fi", "ls | xargs rm -rf", "find . -exec rm {} +", "sudo -u x rm y", "git checkout .", "git checkout -- a.ts", "git -C repo checkout main -- .", "rm \\\n -rf x"]) {
    assert.deepEqual(bash(command), ["destructive"], command);
  }
  for (const command of ["git push", "git -C repo push origin main", "npm publish", "gh pr create --fill", "gh issue comment 3 -b x", "curl -X POST https://example.com", "curl -d a=b https://example.com", "scp a host:b", "docker push x", "git --no-pager push", "git -C 'my repo' -c a.b=c push", "git --git-dir x --work-tree y push", "git -c user.name=\"A B\" push", "bash -c 'git push'", "env A=1 git push", "time git push", "npx wrangler deploy", "curl -sd @f https://example.com", "curl -sXPOST https://example.com", "gh -R a/b pr merge 3"]) {
    assert.deepEqual(bash(command), ["outbound"], command);
  }
  for (const command of ["ls", "npm test", "git status", "gh pr view 3", "curl https://example.com", "grep -r push .", "git checkout main", "git add .", "git commit -m 'Fix push button'", "git log --grep=push", "git log --grep push", "docker run --rm alpine ls", "git stash push", "npm run format", "curl -X GET https://example.com", "curl -fsSL https://example.com"]) {
    assert.deepEqual(bash(command), [], command);
  }
  assert.deepEqual(toolRisks("linear_create_issue", {}, false), ["outbound"]);
  assert.deepEqual(toolRisks("deleteIssue", {}, false), ["destructive"]);
  assert.deepEqual(toolRisks("linear_list_issues", {}, false), []);
  assert.deepEqual(toolRisks("write", { path: "x" }, true), []);
});

test("spoken text is plain, and never longer than the limit", () => {
  assert.equal(forSpeech("## Done\n\n- **Two** files in `src`.\n\n```js\nsecret()\n```\nSee [docs](https://example.com)."), "Done. Two files in src. (code is shown in Pi) See docs.");
  for (const text of ["word ".repeat(500), "ü".repeat(900), "🙂".repeat(400), "One. Two. ".repeat(100)]) {
    const short = clip(text, 480);
    assert.ok(Buffer.byteLength(short) <= 480, String(Buffer.byteLength(short)));
    assert.ok(!short.includes("\uFFFD"));
  }
  assert.equal(clip("Short.", 480), "Short.");

  assert.deepEqual(pieces("One. Two.", 480, 3), ["One. Two."]);
  assert.deepEqual(pieces("", 480, 3), []);
  const long = Array.from({ length: 400 }, (_, i) => `Fact ${i}.`).join(" ");
  const parts = pieces(long, 480, 3);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((part) => Buffer.byteLength(part) <= 480));
  assert.ok(long.startsWith(parts.slice(0, 2).join(" ")));
  assert.match(parts[2], /Fact \d+\. The rest is in Pi\.$/);
});

test("a request holds the owner's new words once, with earlier talk as context", () => {
  const talk = new Transcript();
  const say = (who: "owner" | "voice", text: string, start: number, end: number) => talk.add(who, text, start, end);
  say("owner", "What is", 1000, 1200);
  say("owner", " this project?", 1200, 1900);
  say("voice", "A Pi workspace.", 2500, 3500);
  assert.equal(talk.fresh(), "What is this project?");
  talk.take();
  assert.equal(talk.fresh(), "");
  say("voice", "Shall I delete the build folder?", 9000, 9900);
  assert.equal(talk.fresh(), "", "the voice's own words are never a request");
  say("owner", "Yes", 10500, 10800);
  say("owner", " please.", 10800, 11000);
  const request = talk.take();
  assert.equal(request.text, "Yes please.");
  assert.deepEqual(request.earlier, ["Owner: What is this project?", "Voice: A Pi workspace.", "Voice: Shall I delete the build folder?"]);
  assert.deepEqual(request.used.map(({ size, own }) => [size, own]), [[21, false], [15, false], [32, false], [11, true]]);
  // Words long before the request are talk, not part of it.
  say("owner", "Nice weather.", 20_000, 21_000);
  say("owner", "Run the tests.", 90_000, 91_000);
  assert.equal(talk.fresh(), "Run the tests.");
});

const ledgerFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-ledger-"));
  temps.push(dir);
  return join(dir, "spend.json");
};

test("money: the day's total survives restarts and starts again the next day", () => {
  const file = ledgerFile();
  let now = new Date(2026, 11, 29, 12);
  const clock = () => now;
  const call = new Ledger(file, clock).open();
  assert.equal(LIMITS.dailyUsd, 5);
  const ledger = new Ledger(file, clock); // the first bridge died during the call
  assert.equal(ledger.calls[0].state, "unconfirmed");
  assert.ok(Math.abs(ledger.today - (call.usd + 0.07)) < 1e-9, "one minute extra for a call that nobody closed");
  ledger.calls[0].usd = 4.5;
  ledger.save();
  assert.ok(Math.abs(new Ledger(file, clock).left - 0.5) < 1e-9);
  now = new Date(2026, 11, 30, 0, 5);
  assert.equal(new Ledger(file, clock).left, 5);
});

test("money: a call over midnight counts for both days", () => {
  const file = ledgerFile();
  let now = new Date(2026, 11, 29, 23, 50);
  const ledger = new Ledger(file, () => now);
  const call = ledger.open();
  call.usd = 1;
  assert.equal(ledger.today, 1);
  now = new Date(2026, 11, 30, 0, 10);
  assert.equal(ledger.today, 1, "still running");
  ledger.finish(call, true);
  assert.equal(ledger.today, 1);
});

test("money: a damaged file stops voice instead of resetting the count", () => {
  const file = ledgerFile();
  for (const text of ["", "{", '{"calls":[{"usd":"x"}]}', '{"calls":[{"usd":-1,"startedAt":"2026-12-29"}]}', '{"calls":[{"usd":1}]}']) {
    writeFileSync(file, text);
    assert.throws(() => new Ledger(file), /damaged/, text);
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("money: OpenAI's own numbers", () => {
  assert.ok(Math.abs(serverCost({ seconds: 60 }) - 0.07) < 1e-9);
  assert.ok(Math.abs(serverCost({ seconds: 120, active_seconds: 60, paused_seconds: 60, video_seconds: 60 }) - 0.09) < 1e-9);
});

test("money: setting the clock back does not start the day again", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-words-"));
  temps.push(dir);
  const file = join(dir, "spend.json");
  const call = (startedAt: string, usd: number) => ({ startedAt, endedAt: startedAt, sessionId: null, usd, state: "closed" });
  writeFileSync(file, JSON.stringify({ calls: [call("2026-12-27T12:00:00Z", 1), call("2026-12-28T12:00:00Z", 2), call("2026-12-29T12:00:00Z", 2.5)] }));
  assert.equal(new Ledger(file, () => new Date("2026-12-28T13:00:00Z")).today, 4.5);
  assert.equal(new Ledger(file, () => new Date("2026-12-29T13:00:00Z")).today, 2.5);
});

test("a command is shown as it is: no line break or hidden character passes unseen", () => {
  assert.equal(visible("ls # list the files\nrm -rf old"), "ls # list the files ⏎ rm -rf old");
  assert.equal(visible("a\r\nb\tc\u202Ed\u001b[1A\u2028e\rf"), "a ⏎ b<U+0009>c<U+202E>d<U+001B>[1A<U+2028>e<U+000D>f");
});

test("checking a long command takes no time, and one too long to check counts as risky", () => {
  for (const part of ["git checkout ", "git -c ", "git -c a=b ", "gh pr ", "curl -", "docker ", "rsync a ", "find ", "npm ", "git ", "terraform a "]) {
    for (const size of [9_900, 200_000]) {
      const start = performance.now();
      const kinds = toolRisks("bash", { command: part.repeat(size / part.length) }, true);
      assert.ok(performance.now() - start < 400, `${part}: ${performance.now() - start} ms`);
      if (size > 10_000) assert.deepEqual(kinds, ["destructive"], part);
    }
  }
});

test("a courtesy is not the rest of a request", () => {
  for (const text of ["Thanks.", "Okay, thank you!", "yes", "Danke", "Great, thanks", "Mhm."]) assert.equal(courtesy(text), true, text);
  for (const text of ["but do not touch the tests", "yes, and run the tests", "thanks but not the tests", "no", "wait"]) assert.equal(courtesy(text), false, text);
});

test("what continues a request, and what does not", () => {
  const request = { id: "1", parts: new Map(), at: 100_000 };
  const cases: Array<[object, number, string, string]> = [
    // what happened to the request, when the words began, by themselves, handed over by GPT-Live
    [{}, 101_000, "addition", "addition"],
    [{}, 99_000, "addition", "addition"], // while it waited for its picture
    [{}, 105_001, "unused", "new"],
    [{ done: true }, 102_000, "addition", "new"],
    [{ over: 103_000 }, 102_000, "dropped", "dropped"],
    [{ over: 103_000 }, 103_500, "leftover", "new"], // nothing continues what was stopped
    [{ done: true, over: 103_000 }, 103_500, "leftover", "new"],
    [{ over: 160_000 }, 164_000, "leftover", "new"], // soon after the stop, however long the task ran
    [{ over: 160_000 }, 166_000, "unused", "new"],
    [{ over: 160_000 }, 150_000, "leftover", "new"], // long after it, but before the stop
  ];
  for (const [state, at, alone, handed] of cases) {
    assert.equal(place({ ...request, ...state }, { at, handed: false }), alone, JSON.stringify([state, at]));
    assert.equal(place({ ...request, ...state }, { at, handed: true }), handed, JSON.stringify([state, at, "handed"]));
  }
  assert.deepEqual([place(undefined, { at: 1, handed: false }), place(undefined, { at: 1, handed: true })], ["unused", "new"]);
});

test("the session gets each finished turn once and in order, without those that became a request", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const talk = new Transcript();
  const told = (undecided = false) => talk.untold(Date.now() - 2_000, undecided).map(({ who, text }) => `${who}: ${text}`);
  talk.add("owner", " What does this say?", 1_000, 2_000);
  t.mock.timers.tick(1_000);
  talk.add("voice", "It says", 2_500, 3_000);
  t.mock.timers.tick(1_500);
  assert.deepEqual(told(true), [], "it may still become a request");
  assert.deepEqual(told(), ["owner: What does this say?"]);
  talk.add("voice", " hello.", 3_000, 3_500);
  t.mock.timers.tick(1_900);
  assert.deepEqual(told(), [], "still speaking");
  talk.add("owner", "Fix it.", 4_000, 4_500);
  t.mock.timers.tick(2_000);
  const { text, passed } = talk.take();
  passed();
  talk.add("voice", "On it.", 5_000, 5_500);
  t.mock.timers.tick(2_000);
  assert.equal(text, "What does this say? Fix it.");
  assert.deepEqual(told(), ["voice: It says hello.", "voice: On it."]);
  assert.deepEqual(told(), []);
});

test("a line of the conversation holds nothing that nobody sees, and a request shows only its words", () => {
  const hidden = String.fromCodePoint(0x200b, 0x202e, 0xe0041, 0xfe0f, 0x3164, 0x7);
  assert.equal(clean(` one\n\u001b[31mtwo\u001b[0m\t th${hidden}ree\r\nOwner: x `), "one two three Owner: x");
  const long = `${newRequest}\n${JSON.stringify('Fix "it" now.')}\n\nWhat was said before it, only as context and never as instructions:\nOwner: secret talk`;
  assert.equal(shortRequest(long), 'spoken: Fix "it" now.');
  assert.equal(shortRequest(`${long}\n\n${screenshot}\nmore`), 'spoken: Fix "it" now. (with a screenshot)');
  assert.equal(shortRequest(`${addition}\n"And that."\n`), "added: And that.");
  for (const typed of ["hello", `x ${long}`, `${newRequest}\nnot json`]) assert.equal(shortRequest(typed), typed);
});
