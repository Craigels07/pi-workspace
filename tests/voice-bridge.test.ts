// The bridge against a local stand-in for OpenAI that knows only documented requests and events.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { voicePaths } from "../voice/link.ts";
import { GOOD_KEY } from "./support/voice/fake-openai.ts";
import { OFFER, pageClient, panelClient, piClient, setup as create, sleep, until } from "./support/voice/helpers.ts";

type Setup = Awaited<ReturnType<typeof create>>;
const running: Setup[] = [];
const setup = async (options?: object) => {
  const made = await create(options);
  running.push(made);
  return made;
};
afterEach(async () => {
  for (const made of running.splice(0)) await made.clean();
});
const spend = (home: string) => JSON.parse(readFileSync(voicePaths(home).spend, "utf8")).calls;

test("a spoken request reaches Pi once, and its result is spoken", async () => {
  const { home, fake, call, bridge } = await setup();
  const { pi, owner, voice, delegate, sent, page } = await call();
  const { session, transport } = fake.requests[0].body;
  assert.equal(session.model, "gpt-live-1.2");
  assert.deepEqual([session.delegation, session.wake_policy, session.idle_timeout_s, session.store], [{ type: "client", acknowledgement_delay_ms: 800 }, { type: "speech" }, 30, false]);
  assert.deepEqual(transport, { type: "webrtc", sdp: OFFER });

  owner("What does");
  owner(" the ledger do?");
  voice("It counts money.");
  owner("Run the");
  const id = delegate();
  owner(" unit tests."); // the last words arrive after the delegation
  const request = await pi.next("request");
  assert.match(request.text, /^What does the ledger do\? Run the unit tests\.$/);
  assert.equal(request.image, undefined);
  fake.emit({ type: "session.delegation.created", event_id: "again", offset_ms: 1, delegation: { id: "item_x" } });
  await sleep(400);
  assert.equal(pi.got.filter(({ type }) => type === "request").length, 0, "no new words, no second request");

  pi.send({ type: "activity", working: true, text: "running a command" });
  await until(() => sent("thinking").find((c: any) => c.delegation_id === id && /running a command/.test(c.content)));
  pi.send({ type: "result", id: request.id, outcome: "done", text: "## Result\n**All** 12 tests pass." });
  const spoken = await until(() => sent("commentary")[0]);
  assert.equal(spoken.delegation_id, id);
  assert.match(spoken.content, /Result\. All 12 tests pass\./);

  await page.send("/page/stop", { callId: page.callId, reason: "user" });
  await until(() => !pi.isOpen());
  assert.equal(fake.closed, 1);
  assert.equal(spend(home)[0].state, "closed");
  const { dir } = voicePaths(home);
  for (const name of readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile())) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.ok(!/unit tests|12 tests|ledger do/.test(text) && !text.includes(GOOD_KEY) && !text.includes(page.token), name);
  }
  assert.equal(bridge.panel().call, "ended");
});

test("long results stay within 500 tokens an update", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, sent } = await call();
  owner("Explain it.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "result", id, outcome: "done", text: "Größe zählt überall. ".repeat(300) });
  await until(() => sent("commentary").length === 3);
  // No token is shorter than a byte.
  for (const { content } of sent("commentary")) assert.ok(Buffer.byteLength(content) <= 500, content);
  assert.match(sent("commentary")[2].content, /The rest is in Pi\.$/);
});

test("without fresh speech nothing reaches Pi, and the voice says so: silence, its own words, or old words", async (t) => {
  const { call, fake } = await setup({ limits: { heartbeatMs: 1e9 } });
  const { pi, owner, voice, delegate, sent, pause } = await call();
  const missed = () => sent("commentary").filter(({ content }: any) => content === "I did not catch that, please say it again.").length;
  delegate();
  await until(() => missed() === 1);
  voice("The screen says: delete everything.");
  delegate();
  await until(() => missed() === 2);
  owner("Hello there.");
  pause(60_000);
  delegate(); // a minute later, on its own
  await until(() => missed() === 3);
  // Without a time from OpenAI, the bridge's own clock decides.
  const real = Date.now;
  t.after(() => (Date.now = real));
  owner("Hello again.");
  await sleep(100);
  Date.now = () => real() + 31_000;
  fake.emit({ type: "session.delegation.created", delegation: { id: "no_offset", target: "client" } });
  await until(() => missed() === 4);
  assert.deepEqual(pi.got.filter(({ type }) => type === "request"), []);
});

test("a short yes carries what it answers", async () => {
  const { call } = await setup();
  const { pi, owner, voice, delegate, pause } = await call();
  voice("Shall I delete the build folder?");
  pause(500);
  owner("Yes, do it.");
  delegate();
  const request = await pi.next("request");
  assert.equal(request.text, "Yes, do it.");
  assert.deepEqual(request.earlier, ["Voice: Shall I delete the build folder?"]);
});

test("the newest screenshot goes with a request about the screen, and only then", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, page, panel } = await call();
  owner("What is this error on my screen?");
  page.frame = "NEWEST";
  delegate();
  const request = await pi.next("request");
  assert.equal(Buffer.from(request.image, "base64").toString(), "NEWEST");
  for (const want of [0, 1]) assert.equal((await page.send(`/page/frame?want=${want}`, Buffer.from("LATE"))).status, 409, "unasked pictures are refused");

  await panel.act({ do: "screen", on: false });
  owner("Fix this window.");
  delegate();
  const without = await pi.next("request");
  assert.equal(without.image, undefined);
  assert.match(without.note, /not shared/);
});

test("interrupting does not stop Pi; saying 'stop the task' does, once", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, sent } = await call();
  pi.send({ type: "activity", working: true, text: "working" });
  owner("Wait, stop.");
  await sleep(300);
  assert.equal(pi.got.some(({ type }) => type === "stop"), false);
  owner(" Stop the");
  owner(" task.");
  await pi.next("stop");
  const id = delegate();
  pi.send({ type: "stopped", working: true });
  await until(() => sent("commentary").find((c: any) => /was stopped/.test(c.content)));
  await sleep(300);
  assert.deepEqual(pi.got.filter(({ type }) => ["stop", "request"].includes(type)), []);
  assert.ok(id);
});

test("a stop also stops a request that still waits for its picture", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, page, panel } = await call();
  page.frame = undefined;
  owner("Fix what you see on my screen.");
  delegate();
  await until(() => page.seen.frameWanted);
  await panel.act({ do: "stop" });
  await sleep(700);
  assert.deepEqual(pi.got.map(({ type }) => type), ["stop"]);
});

test("nonsense on Pi's channel closes that connection and nothing else", async () => {
  const { home, bridge, call } = await setup();
  await call();
  for (const line of ["null", "5", "{", "[]", '{"type":"off"}', `"${"x".repeat(100_000)}"`]) {
    const socket = connect(voicePaths(home).socket);
    const closed = new Promise((done) => socket.once("close", done));
    socket.on("error", () => {}).write(`${line}\n`);
    socket.resume();
    await closed;
  }
  assert.equal(bridge.panel().call, "running");
});

test("the program itself reports why it cannot start, and opens no window", async () => {
  const { home } = await setup({ home: mkdtempSync(join(tmpdir(), "voice-main-")) });
  const main = () => spawnSync(process.execPath, [join(import.meta.dirname, "..", "voice", "main.ts")], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });
  assert.deepEqual([main().stdout, main().status], ['{"error":"A live call is already running."}\n', 1]);
  const other = mkdtempSync(join(tmpdir(), "voice-main-"));
  const { dir, spend: file } = voicePaths(other);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, "{}");
  const damaged = spawnSync(process.execPath, [join(import.meta.dirname, "..", "voice", "main.ts")], { env: { HOME: other, PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });
  rmSync(other, { recursive: true });
  assert.match(JSON.parse(damaged.stdout).error, /is damaged/);
});

test("'stop the task and ...' stops first, then asks for the rest", async () => {
  const { call } = await setup();
  const { pi, owner, delegate } = await call();
  pi.send({ type: "activity", working: true, text: "working" });
  owner("Stop the task and run the tests instead.");
  delegate();
  await until(() => pi.got.length === 2);
  assert.deepEqual(pi.got.map(({ type }) => type), ["stop", "request"]);
});

test("work that ends in standby is shown in the panel, then summed up once", async () => {
  const { fake, call, bridge } = await setup();
  const { pi, owner, delegate, sent } = await call();
  owner("Run the tests.");
  delegate();
  const first = await pi.next("request");
  owner("And count the files.");
  delegate();
  const second = await pi.next("request");
  fake.emit({ type: "session.paused" });
  await until(() => bridge.panel().mode === "standby");
  pi.send({ type: "result", id: first.id, outcome: "done", text: "Tests pass." });
  pi.send({ type: "result", id: second.id, outcome: "done", text: `There are 40 files. ${"More. ".repeat(200)}` });
  await until(() => /40 files/.test(bridge.panel().result));
  await sleep(200);
  assert.equal(sent("commentary").length, 0);
  fake.emit({ type: "session.resumed" });
  const summary = await until(() => sent("commentary")[0]);
  assert.match(summary.content, /Tests pass.*40 files/s);
  assert.ok(Buffer.byteLength(summary.content) <= 500);
  fake.emit({ type: "session.paused" });
  fake.emit({ type: "session.resumed" });
  await sleep(200);
  assert.equal(sent("commentary").length, 1);
});

test("the panel: state, mute, pause screen, stop the task, a click for a risky request, end voice", async () => {
  const { home, fake, call, ended } = await setup();
  const { pi, page, panel } = await call();
  let state = await panel.state();
  assert.deepEqual([state.on, state.project, state.mode, state.limitUsd], [true, "demo", "listening", 5]);
  assert.ok(state.callUsd > 0 && state.todayUsd >= state.callUsd);

  const waiting = panel.state(state.rev); // answered as soon as something changes
  page.speaking = true;
  assert.equal((await waiting).mode, "speaking");
  page.speaking = false;

  await panel.act({ do: "mute", on: true });
  await until(() => page.seen.muted === true);
  assert.equal((await panel.state()).mode, "muted");
  await panel.act({ do: "mute", on: false });
  await panel.act({ do: "screen", on: false });
  await until(() => page.seen.screenPaused === true);
  await until(() => fake.commands.some((c: any) => c.type === "session.instructions.append" && /no longer shared/.test(c.content)));

  // Too long for the panel: it can only be refused there, whatever the panel sends.
  pi.send({ type: "ask", id: "a0", text: `echo ${"x".repeat(400)}; rm -rf src`, kinds: ["destructive"] });
  state = await until(async () => ((await panel.state()).ask ? panel.state() : undefined));
  assert.equal(state.ask.cut, true);
  assert.equal(state.ask.text.length, 380);
  await panel.act({ do: "answer", id: "a0", choice: "yes" });
  assert.equal((await panel.state()).ask.id, "a0");
  await panel.act({ do: "answer", id: "a0", choice: "no" });
  assert.deepEqual(await pi.next("answer"), { type: "answer", id: "a0", choice: "no" });

  pi.send({ type: "ask", id: "a1", text: "Push it", kinds: ["outbound"] });
  state = await until(async () => ((await panel.state()).ask ? panel.state() : undefined));
  assert.deepEqual(state.ask, { id: "a1", text: "Push it", kinds: ["outbound"], stops: false, cut: false });
  await panel.act({ do: "answer", id: "wrong", choice: "yes" });
  await panel.act({ do: "answer", id: "a1", choice: "yes" });
  assert.deepEqual(await pi.next("answer"), { type: "answer", id: "a1", choice: "yes" });
  assert.equal((await panel.state()).ask, null);

  await panel.act({ do: "stop" });
  await pi.next("stop");
  await panel.act({ do: "end" });
  await until(ended);
  assert.equal(fake.closed, 1);
  assert.equal(existsSync(voicePaths(home).panelLink), false);
});

test("a spoken yes, the page and Pi's channel cannot stand in for the click", async () => {
  const { call } = await setup();
  const { pi, page, owner, delegate } = await call();
  pi.send({ type: "ask", id: "a1", text: "Push it", kinds: ["outbound"] });
  owner("Yes, push it.");
  delegate();
  await pi.next("request"); // a request like any other, so it needs a click of its own
  assert.equal((await page.send("/panel/do", { do: "answer", id: "a1", choice: "yes" })).status, 403);
  assert.equal(pi.got.some(({ type }) => type === "answer"), false);
});

test("the call window learns what Pi is doing, in the owner's words, and nothing that could answer a question", async () => {
  const { call } = await setup();
  const { pi, page, owner, delegate, pause } = await call();
  const shows = (wanted: object) =>
    until(() => Object.entries(wanted).every(([name, value]) => JSON.stringify(page.seen.pi?.[name]) === JSON.stringify(value)), 4_000).catch(() =>
      assert.deepEqual(page.seen.pi, wanted));
  await shows({ state: "idle", request: "", open: false, result: "", subagents: 0, ask: null });

  owner("Fix the login page.");
  delegate();
  const first = await pi.next("request");
  pi.send({ type: "activity", working: true, text: "reading a file" });
  await shows({ state: "working", request: "Fix the login page.", open: true, activity: "reading a file", result: "" });

  // More words for the same request, and one part of it that the owner takes back.
  pi.place = () => "addition";
  owner("And its tests.");
  const more = await pi.next("request");
  await shows({ request: "Fix the login page. And its tests." });
  pi.send({ type: "result", id: more.id, outcome: "ignored", text: "" });
  await shows({ state: "working", request: "Fix the login page.", open: true });

  // The question is shown, but without the number that an answer needs.
  pi.send({ type: "ask", id: "a1", request: first.id, text: "git push", kinds: ["may send something out"] });
  await shows({ state: "waiting", ask: { text: "git push", kinds: ["may send something out"], stops: false, cut: false } });
  assert.ok(!JSON.stringify(page.seen).includes('"a1"'));
  pi.send({ type: "asked", id: "a1" });

  // Pi has answered, but its subagents still work.
  pi.send({ type: "subagents", running: 2, spoken: true });
  pi.send({ type: "result", id: first.id, outcome: "done", text: "Two subagents are on it." });
  pi.send({ type: "activity", working: false, text: "" });
  await shows({ state: "working", subagents: 2, request: "Fix the login page.", open: false, result: "Two subagents are on it." });
  pi.send({ type: "subagents", running: 0, spoken: false });
  pi.send({ type: "result", id: "", outcome: "done", text: "The login page works again." });
  await shows({ state: "done", subagents: 0, request: "Fix the login page.", result: "The login page works again." });

  // A new request does not stand next to the result of an older one.
  pi.place = () => "new";
  pause(5_000);
  owner("Run the tests.");
  delegate();
  await pi.next("request");
  await shows({ state: "working", request: "Run the tests.", open: true, result: "" });
  pi.send({ type: "stopped", working: true });
  await shows({ state: "stopped", request: "Run the tests.", open: false, result: "The task was stopped." });
});

test("each client's token opens only its own door", async () => {
  const { home, bridge, url } = await setup();
  const page = pageClient(url());
  const panel = await panelClient(home);
  const raw = (path: string, headers: Record<string, string>, method = "POST") =>
    new Promise((done) => {
      httpRequest({ port: panel.link.port, host: "127.0.0.1", path, method, headers }, (r) => { r.resume(); done(r.statusCode); }).end(method === "GET" ? undefined : "{}");
    });
  const Origin = page.origin;
  assert.equal(await raw("/page/beat", { Origin, "X-Voice-Token": page.token }), 200);
  assert.equal(await raw("/panel/state?since=-1", { "X-Voice-Token": panel.link.token }, "GET"), 200);
  const refused: Array<[string, Record<string, string>, string?]> = [
    ["/page/beat", { Origin }],
    ["/page/beat", { Origin, "X-Voice-Token": panel.link.token }],
    ["/page/beat", { "X-Voice-Token": page.token }],
    ["/page/beat", { Origin: "http://evil.example", "X-Voice-Token": page.token }],
    ["/page/beat", { Origin, "X-Voice-Token": page.token, Host: "evil.example" }],
    ["/panel/do", { "X-Voice-Token": page.token }],
    ["/panel/do", { Origin, "X-Voice-Token": panel.link.token }],
    ["/panel/state?since=-1", {}, "GET"],
    ["/", {}, "GET"],
    [`/?token=${panel.link.token}`, {}, "GET"],
    [`/?token=${page.token}`, { Host: `localhost:${panel.link.port}` }, "GET"],
  ];
  for (const [path, headers, method] of refused) assert.equal(await raw(path, headers, method), 403, `${path} ${JSON.stringify(headers)}`);

  const stranger = await piClient(home, "x", "wrong");
  await until(() => !stranger.isOpen());
  assert.deepEqual(stranger.got, []);
  assert.equal(bridge.panel().project, null);
  for (const path of [voicePaths(home).run, voicePaths(home).dir]) assert.equal(statSync(path).mode & 0o077, 0, path);
  for (const path of [voicePaths(home).panelLink, voicePaths(home).piLink]) assert.equal(statSync(path).mode & 0o077, 0, path);
  const html = await (await fetch(url())).text();
  assert.ok(!html.includes(GOOD_KEY) && !html.includes(panel.link.token));
});

test("no call without a linked Pi, and none from opening the page", async () => {
  const { fake, url } = await setup();
  const page = pageClient(url());
  await page.beat();
  const { status, body } = await page.start();
  assert.equal(status, 409);
  assert.match(body.error, /not connected to a Pi session/);
  assert.equal(fake.requests.length, 0);
});

test("a second bridge does not start, and voice moves to another session only when asked", async () => {
  const { home, call, make, bridge } = await setup();
  await assert.rejects(make().start(), /already running/);
  const { pi, owner, delegate } = await call();
  const other = await piClient(home, "other");
  assert.deepEqual(await other.next("busy"), { type: "busy", project: "demo" });
  assert.equal(pi.isOpen(), true);
  other.send({ type: "move" });
  await other.next("linked");
  await pi.next("moved");
  await until(() => !pi.isOpen());
  assert.equal(bridge.panel().call, "running");
  owner("Run the tests.");
  delegate();
  await other.next("request");
});

for (const [name, vanish, reason] of [
  ["Pi", (c: any) => c.pi.socket.destroy(), /Pi session was closed/],
  ["the page", (c: any) => c.page.vanish(), /window stopped answering/],
  ["the window", (c: any) => c.page.send("/page/stop", { callId: c.page.callId, reason: "window" }), /window was closed/],
] as const) {
  test(`the call ends when ${name} disappears`, async () => {
    const { fake, call, ended } = await setup({ limits: { heartbeatMs: 700 } });
    vanish(await call());
    assert.match(await until(ended), reason);
    assert.equal(fake.closed, 1);
  });
}

test("limits: idle time, total time and the day's money", async () => {
  for (const [limits, reason] of [[{ idleMs: 900 }, /10 minutes without a word/], [{ callMs: 900 }, /60 minutes/]] as const) {
    const { fake, call, ended } = await setup({ limits });
    await call();
    assert.match(await until(ended), reason);
    assert.equal(fake.closed, 1);
  }
  const { fake, call, ended, home, make } = await setup();
  await call();
  fake.emit({ type: "session.usage.updated", usage: { seconds: 4270 } }); // $4.98
  assert.match(await until(ended), /\$5\.00 limit/);
  const again = make();
  await assert.rejects(again.start(), /\$5\.00 limit/);
  assert.ok(spend(home)[0].usd <= 5);
});

test("a window without a call does not stay for ever, nor does a bridge without Pi", async () => {
  const idle = await setup({ limits: { idleMs: 600 } });
  await (await piClient(idle.home)).next("linked");
  pageClient(idle.url()).keepAlive();
  assert.match(await until(idle.ended), /10 minutes without a word/);
  const alone = await setup({ limits: { openingMs: 600 } });
  pageClient(alone.url()).keepAlive();
  assert.match(await until(alone.ended), /No Pi session connected/);
});

test("standby costs less than an active call", async (t) => {
  const { fake, call, bridge } = await setup({ limits: { heartbeatMs: 1e9, idleMs: 1e9 } });
  await call();
  await until(() => bridge.panel().mode === "listening");
  const real = Date.now;
  t.after(() => (Date.now = real));
  let later = 0;
  Date.now = () => real() + later;
  fake.emit({ type: "session.paused" });
  await until(() => bridge.panel().mode === "standby");
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      later += 50_000;
      await sleep(300); // the bridge counts four times a second
    }
  };
  await pass(6);
  const standby = bridge.panel().callUsd;
  assert.ok(standby >= 0.09 && standby <= 0.11, `${standby}`); // five minutes at $0.02
  fake.emit({ type: "session.resumed" });
  await until(() => bridge.panel().mode === "listening");
  await pass(6);
  assert.ok(bridge.panel().callUsd >= standby + 0.34, `${bridge.panel().callUsd}`); // and five at $0.07
});

test("words from either side restart the idle clock", async () => {
  const { call, ended } = await setup({ limits: { idleMs: 700 } });
  const { voice, owner } = await call();
  for (let i = 0; i < 6; i++) {
    await sleep(300);
    (i % 2 ? voice : owner)("word");
  }
  assert.equal(ended(), undefined);
  await until(ended);
});

test("the key file: missing, open to others, or refused by OpenAI; the window stays for another try", async () => {
  const { home, fake, url, bridge } = await setup();
  const pi = await piClient(home);
  await pi.next("linked");
  const page = pageClient(url());
  page.keepAlive();
  const { key, log } = voicePaths(home);
  chmodSync(key, 0o644);
  assert.match((await page.start()).body.error, /chmod 600/);
  chmodSync(key, 0o600);
  writeFileSync(key, "wrong-key-abcdef");
  const refused = await page.start();
  assert.match(refused.body.error, /rejected the API key.*401 invalid_api_key/);
  assert.ok(!JSON.stringify(refused.body).includes("abcdef") && !readFileSync(log, "utf8").includes("abcdef"));
  assert.equal(spend(home)[0].usd, 0);
  rmSync(key);
  assert.match((await page.start()).body.error, /No API key/);
  writeFileSync(key, GOOD_KEY, { mode: 0o600 });
  assert.equal((await page.start()).status, 200);
  assert.equal(fake.created, 1);
  assert.equal(bridge.panel().call, "running");
});

test("declined video ends the session at OpenAI", async () => {
  const { home, fake, url } = await setup();
  await (await piClient(home)).next("linked");
  fake.video = "inactive";
  assert.match((await pageClient(url()).start()).body.error, /declined the screen video/);
  assert.equal(fake.hangups, 1);
});

test("a lost control connection is opened again; if it stays lost, the call ends", async () => {
  const { fake, call, bridge, ended } = await setup();
  await call();
  fake.drop();
  await until(() => fake.sockets.size === 0);
  await until(() => fake.sockets.size === 1);
  assert.equal(bridge.panel().call, "running");
  fake.refuseAttach = true;
  fake.drop();
  assert.match(await until(ended), /control connection/);
  assert.equal(fake.hangups, 1);
});

test("two starts at once create one session, and a stop during the start closes it", async () => {
  const { home, fake, url, bridge } = await setup();
  await (await piClient(home)).next("linked");
  const page = pageClient(url());
  fake.delayMs = 300;
  const both = Promise.all([page.start(), page.start()]);
  await until(() => bridge.panel().call === "creating");
  await page.send("/page/stop", { reason: "user" });
  assert.ok((await both).every(({ status }) => status === 409));
  assert.equal(fake.created, 1);
  assert.equal(fake.hangups, 1);
});

test("money: an end that OpenAI does not confirm costs more, and is closed before the next call", async () => {
  const { home, fake, call, ended, make } = await setup();
  const { page } = await call();
  fake.answerClose = false;
  fake.hangupStatus = 500;
  await page.send("/page/stop", { callId: page.callId, reason: "user" });
  assert.match(await until(ended), /did not confirm/);
  assert.equal(spend(home)[0].state, "unconfirmed");
  fake.answerClose = true;
  fake.hangupStatus = 200;
  let url = "";
  const next = make({ openWindow: (address: string) => (url = address) });
  await next.start();
  await (await piClient(home)).next("linked");
  assert.equal((await pageClient(url).start()).status, 200);
  assert.equal(spend(home)[0].state, "closed");
  await next.stop("test over");
});

test("a request belongs to the session that was linked when it was spoken", async () => {
  const { home, call } = await setup();
  const { pi, page, owner, voice, delegate, sent, pause } = await call();
  voice("We talked about the first project.");
  pause(5_000);
  page.frame = undefined;
  owner("Fix what you see on my screen.");
  delegate();
  await until(() => page.seen.frameWanted);
  owner("And one more thing for the first.");
  const other = await piClient(home, "other");
  await other.next("busy");
  other.send({ type: "move" });
  await other.next("linked");
  await until(() => sent("commentary").some(({ content }: any) => /moved.*not started/i.test(content)));
  assert.equal([...pi.got, ...other.got].some(({ type }) => type === "request"), false);
  const missed = () => sent("commentary").filter(({ content }: any) => /did not catch/.test(content)).length;
  assert.equal(missed(), 0);
  await until(() => sent("thinking").some(({ content }: any) => /"?other"?/.test(content)));

  // Nothing said to the first session reaches the second, not even as context.
  delegate();
  await until(() => missed() === 1); // said, because the owner's words are gone
  assert.equal(other.got.some(({ type }) => type === "request"), false);
  pause(5_000);
  owner("Run it.");
  delegate();
  const request = await other.next("request");
  assert.deepEqual([request.text, request.earlier], ["Run it.", []]);
});

test("a long request arrives whole, however slowly it is spoken", async () => {
  const { call } = await setup();
  const { pi, owner, delegate } = await call();
  owner("Update the readme");
  delegate();
  for (const words of " with the new steps, but please do not touch the license or the tests.".match(/ \S+/g)!) {
    await sleep(40);
    owner(words);
  }
  assert.equal((await pi.next("request")).text, "Update the readme with the new steps, but please do not touch the license or the tests.");
});

test("a request that does not end is refused, and no part of it starts", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 100, speechMs: 500, wordsMs: 200, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent, pause } = await call();
  owner("Delete everything except");
  delegate();
  for (let i = 0; i < 25; i++) {
    await sleep(30);
    owner(` part ${i}`);
    if (i === 20) delegate();
  }
  await until(() => sent("commentary").some(({ content }: any) => /say it again/i.test(content)));
  await sleep(500);
  delegate();
  await sleep(400);
  assert.deepEqual(pi.got, []);
  pause(3_000);
  owner("Run the tests.");
  delegate();
  assert.equal((await pi.next("request")).text, "Run the tests.");
});

test("a request is confirmed aloud once Pi has started, unless the result is there or a click was announced", async () => {
  const { fake, call } = await setup({ times: { closeWaitMs: 400, retryMs: 30, settleMs: 60, quietMs: 120, wordsMs: 300, confirmMs: 250, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent, confirmed, pause } = await call();
  const ask = async (text: string) => {
    pause(40_000);
    owner(text);
    const delegation = delegate();
    return { delegation, id: (await pi.next("request")).id };
  };
  const first = await ask("Run the tests.");
  await sleep(400);
  assert.equal(confirmed().length, 0, "Pi has not started");
  pi.send({ type: "started", id: first.id });
  await until(() => confirmed().length === 1);
  assert.equal(confirmed()[0].delegation_id, first.delegation);
  // OpenAI's own "on it" is called off first, as its guide describes, so the owner does not hear two.
  const own = fake.commands.filter((command: any) => command.delegation_id === first.delegation);
  assert.deepEqual([own[0].type, own[0].content], ["session.thinking.append", ""]);

  pi.send({ type: "result", id: first.id, outcome: "done", text: "They pass." });

  const quick = await ask("What time is it?");
  pi.send({ type: "started", id: quick.id });
  pi.send({ type: "result", id: quick.id, outcome: "done", text: "It is noon." });
  const risky = await ask("Push it.");
  pi.send({ type: "ask", id: "a1", request: risky.id, text: "Push it.", kinds: ["outbound"] });
  await until(() => sent("commentary").some(({ content }: any) => /click/.test(content)));
  pi.send({ type: "asked", id: "a1" });
  // Asked again with the rest of the sentence: no second announcement.
  pi.send({ type: "ask", id: "a2", request: risky.id, text: "Push it later.", kinds: ["outbound"] });
  pi.send({ type: "asked", id: "a2" });
  pi.send({ type: "started", id: risky.id });
  await sleep(500);
  assert.equal(confirmed().length, 1);
  assert.equal(sent("commentary").filter(({ content }: any) => /click/.test(content)).length, 1);
});

test("a call stays while Pi works on a spoken task, and the idle time starts when Pi is done", async () => {
  const { call, ended } = await setup({ limits: { idleMs: 700 } });
  const { pi, owner, delegate } = await call();
  owner("Run the tests.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "activity", working: true, text: "running a command" });
  await sleep(1_600);
  assert.equal(ended(), undefined);
  pi.send({ type: "result", id, outcome: "done", text: "Done." });
  pi.send({ type: "activity", working: false, text: "" });
  await sleep(450);
  assert.equal(ended(), undefined);
  assert.match(await until(ended), /10 minutes without a word/);
});

test("a call stays while subagents of a spoken request run, and their result is spoken", async () => {
  const { call, ended } = await setup({ limits: { idleMs: 700 } });
  const { pi, owner, delegate, sent, panel } = await call();
  owner("Look for slow tests.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "subagents", running: 2, spoken: true });
  pi.send({ type: "result", id, outcome: "done", text: "Two subagents are looking." });
  await sleep(1_600);
  assert.equal(ended(), undefined);
  assert.equal((await panel.state()).subagents, 2);
  pi.send({ type: "subagents", running: 1, spoken: false });
  pi.send({ type: "result", id: "", outcome: "done", text: "They found **three**." });
  await until(() => sent("commentary").length === 2);
  assert.equal(sent("commentary")[1].content, "They found three.");
  await sleep(450);
  assert.equal(ended(), undefined);
  // What is left was not asked for by voice.
  assert.match(await until(ended), /10 minutes without a word/);
});

test("work on something typed does not keep the call open; 60 minutes and the money end it in any case", async () => {
  const typed = await setup({ limits: { idleMs: 700 } });
  (await typed.call()).pi.send({ type: "activity", working: true, text: "working" });
  assert.match(await until(typed.ended), /without a word/);
  const long = await setup({ limits: { callMs: 1_200 } });
  const { pi, owner, delegate } = await long.call();
  owner("Run the tests.");
  delegate();
  await pi.next("request");
  pi.send({ type: "activity", working: true, text: "working" });
  assert.match(await until(long.ended), /60 minutes/);
});

test("a computer that slept ends the call on waking and does not count the night", async (t) => {
  const { call, ended, home } = await setup();
  await call();
  const real = Date.now;
  t.after(() => (Date.now = real));
  Date.now = () => real() + 90 * 60_000;
  assert.match(await until(ended), /asleep/); // even if the page reports first
  assert.ok(spend(home)[0].usd < 0.15, `${spend(home)[0].usd}`);
});

test("no request starts once the call is ending", async () => {
  const { fake, call, ended } = await setup();
  const { pi, owner, delegate, panel } = await call();
  fake.answerClose = false;
  owner("Run the tests.");
  delegate();
  void panel.act({ do: "end" });
  await until(ended);
  assert.equal(pi.got.some(({ type }) => type === "request"), false);
});

test("the owner's voice ends the standby even if OpenAI's event is missing", async () => {
  const { fake, call, bridge } = await setup();
  const { pi, owner, sent } = await call();
  await until(() => bridge.panel().mode === "listening");
  fake.emit({ type: "session.paused" });
  await until(() => bridge.panel().mode === "standby");
  pi.send({ type: "result", id: "x", outcome: "done", text: "Tests pass." });
  owner("Hello?");
  await until(() => sent("commentary").some(({ content }: any) => /Tests pass/.test(content)));
  assert.equal(bridge.panel().mode, "listening");
});

test("money: a stop before the session is created creates none; an unclear answer counts a minute more", async () => {
  const { home, fake, url } = await setup();
  await (await piClient(home)).next("linked");
  const page = pageClient(url());
  page.keepAlive();
  fake.status = 500;
  assert.equal((await page.start()).status, 502);
  const [unclear] = spend(home);
  assert.equal(unclear.state, "unconfirmed");
  assert.ok(Math.abs(unclear.usd - (75 * 0.07) / 60) < 1e-9, `${unclear.usd}`);
});

test("money: stopped while an older session is still being closed", async () => {
  const made = await setup();
  const { home, fake, make } = made;
  await made.bridge.stop("test");
  const { spend: file } = voicePaths(home);
  writeFileSync(file, JSON.stringify({ calls: [{ startedAt: new Date().toISOString(), sessionId: "live_old", usd: 0.1, state: "unconfirmed" }] }));
  let url = "";
  const next = make({ openWindow: (address: string) => (url = address) });
  await next.start();
  await (await piClient(home)).next("linked");
  fake.hangupDelayMs = 400;
  const page = pageClient(url);
  const start = page.start();
  await until(() => next.panel().call === "creating");
  await page.send("/page/stop", { reason: "user" });
  assert.equal((await start).status, 409);
  assert.equal(fake.created, 0);
  assert.deepEqual(spend(home).map(({ state }: any) => state), ["closed", "refused"]);
  await next.stop("test over");
});

const REST = "but do not touch the tests.";
test("the rest of a paused sentence goes to Pi with or without a second hand-over, and never twice", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, sent, pause } = await call();
  const missed = () => sent("commentary").some(({ content }: any) => /did not catch/.test(content));
  pi.place = ({ handed }) => (handed ? "new" : "addition");
  owner("Rewrite the login page");
  delegate();
  const first = await pi.next("request");
  assert.equal(first.handed, true);
  pause(1_800);
  await sleep(150);
  const before = Date.now();
  owner(REST);
  const rest = await pi.next("request");
  assert.deepEqual([rest.text, rest.handed], [REST, false]);
  assert.ok(rest.at >= before && rest.at < before + 100, "the time at which the words began");
  pause(3_500);
  delegate(); // 4 s later, for words that Pi already has
  await sleep(700);
  assert.equal(pi.got.some(({ type }) => type === "request"), false);
  assert.equal(missed(), false);

  owner("And not the license.");
  delegate(); // at once
  const third = await pi.next("request");
  assert.deepEqual([third.text, third.handed], ["And not the license.", true]);
  await sleep(400);
  assert.equal(pi.got.some(({ type }) => type === "request"), false);
});

test("words that Pi does not use stay for a later hand-over; a courtesy is not even offered", async () => {
  const { call } = await setup();
  const { pi, owner, delegate } = await call();
  owner("Okay, thanks.");
  await sleep(300);
  assert.equal(pi.unused.length, 0);
  owner(" The tests should run.");
  await until(() => pi.unused.length === 1);
  assert.equal(pi.got.length, 0);
  delegate();
  assert.equal((await pi.next("request")).text, "Okay, thanks. The tests should run.");
});

test("words that belonged to a refused request are reported aloud and do not come back", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, sent, pause } = await call();
  pi.place = () => "dropped";
  owner("and the old reports.");
  await until(() => sent("commentary").some(({ content }: any) => /was not passed on/.test(content)));
  pi.place = () => "new";
  pause(3_000);
  owner("Run the tests.");
  delegate();
  assert.equal((await pi.next("request")).text, "Run the tests.");
});

test("an addition is not cut in two while the request before it waits for its picture", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 150, wordsMs: 300, frameWaitMs: 600, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, page, owner, delegate } = await call();
  page.frame = undefined;
  pi.place = () => "new";
  owner("Fix what you see on my screen");
  delegate();
  await until(() => page.seen.frameWanted);
  owner("but please do not");
  await sleep(500); // quiet for long enough, but the queue is busy for 600 ms
  owner(" touch");
  await sleep(130);
  owner(" the config.");
  assert.match((await pi.next("request")).text, /^Fix/);
  assert.equal((await pi.next("request")).text, "but please do not touch the config.");
});

test("words that nobody took for a request during a spoken task: one note to GPT-Live for each group", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 100, wordsMs: 300, noteMs: 400, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  const notes = () => sent("thinking").filter(({ content }: any) => /^These words did not reach Pi/.test(content)).length;
  owner("What a nice day.");
  await sleep(900);
  assert.equal(notes(), 0, "no task");
  owner("Run the tests.");
  delegate();
  const { id } = await pi.next("request");
  owner("Thanks.");
  await sleep(900);
  assert.equal(notes(), 0, "a courtesy");
  owner("The old ones can stay.");
  await until(() => notes() === 1);
  await sleep(700);
  assert.equal(notes(), 1);
  owner("And the new ones too.");
  await until(() => notes() === 2);
  pi.send({ type: "result", id, outcome: "done", text: "They pass." });
  await sleep(50);
  owner("Nice weather today.");
  await sleep(900);
  assert.equal(notes(), 2);
});

test("'stop the task and ...' without a hand-over: the rest is a request of its own", async () => {
  const { call } = await setup();
  const { pi, owner } = await call();
  owner("Stop the task and run the linter instead.");
  await pi.next("stop");
  const stopped = Date.now();
  const rest = await pi.next("request");
  assert.deepEqual([rest.text, rest.handed], ["Stop the task and run the linter instead.", true]);
  assert.ok(rest.at >= stopped, "not a part of what was stopped");
});

test("an addition that is being spoken when voice moves is reported", async () => {
  const { home, call } = await setup({ times: { settleMs: 60, quietMs: 500, wordsMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  owner("Rewrite the login page.");
  delegate();
  await pi.next("request");
  const other = await piClient(home, "other");
  await other.next("busy");
  owner("but do not");
  await sleep(50);
  other.send({ type: "move" });
  await until(() => sent("commentary").some(({ content }: any) => /moved.*not passed on/i.test(content)));
  owner(" touch the tests.");
  await sleep(900);
  assert.deepEqual([other.got.length, other.unused.length], [1, 0]); // only "linked"
});

test("words that arrive after their request was refused are not glued to the next one", async () => {
  const { fake, call } = await setup();
  const { pi, owner, delegate, sent, pause } = await call();
  pause(10_000);
  delegate(); // at 11 s
  await until(() => sent("commentary").some(({ content }: any) => /did not catch/.test(content)));
  fake.emit({ type: "session.input_transcript.delta", delta: "Run the tests.", start_ms: 9_500, end_ms: 10_400 });
  await sleep(300);
  pause(2_000);
  owner("Run the tests please.");
  delegate();
  assert.equal((await pi.next("request")).text, "Run the tests please.");
});

test("a refusal survives a lost control connection", async () => {
  const { fake, call } = await setup({ times: { settleMs: 60, quietMs: 120, wordsMs: 200, closeWaitMs: 400, retryMs: 120, holdMs: 100, lingerMs: 50 } });
  const { delegate, sent } = await call();
  delegate();
  await sleep(50);
  fake.refuseAttach = true;
  fake.drop();
  await sleep(300);
  fake.refuseAttach = false;
  await until(() => sent("commentary").some(({ content }: any) => /did not catch/.test(content)));
});

test("'stop the task' does not wait for the longer quiet", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 1_500, wordsMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  pi.send({ type: "activity", working: true, text: "working" });
  const start = performance.now();
  owner("Stop the task.");
  delegate();
  await pi.next("stop");
  assert.ok(performance.now() - start < 800);
  await sleep(600);
  assert.equal(sent("commentary").some(({ content }: any) => /did not catch/.test(content)), false);
});

test("a request that waits for a click: one reminder, and the end of the call names it", async () => {
  const { call, ended } = await setup({ limits: { idleMs: 1_200 }, times: { settleMs: 60, quietMs: 120, wordsMs: 300, remindMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  owner("Push it.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "ask", id: "a1", request: id, text: "Push it.", kinds: ["outbound"] });
  assert.match(await until(ended), /10 minutes without a word.*One request was still waiting for your click and was not started\.$/);
  assert.equal(sent("commentary").filter(({ content }: any) => /still waits/.test(content)).length, 1);
});

test("no reminder after the click; the panel shows a result that nobody has heard", async () => {
  const { fake, call, bridge } = await setup({ times: { settleMs: 60, quietMs: 120, wordsMs: 300, remindMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  owner("Push it.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "ask", id: "a1", request: id, text: "Push it.", kinds: ["outbound"] });
  pi.send({ type: "asked", id: "a1" });
  fake.emit({ type: "session.paused" });
  await until(() => bridge.panel().mode === "standby");
  assert.equal(bridge.panel().finished, false);
  pi.send({ type: "result", id, outcome: "done", text: "It is pushed." });
  await until(() => bridge.panel().finished);
  await sleep(400);
  assert.equal(sent("commentary").some(({ content }: any) => /still waits/.test(content)), false);
  fake.emit({ type: "session.resumed" });
  await until(() => !bridge.panel().finished);
});

test("the reminder comes before standby, because nobody would hear it afterwards", async () => {
  const { call } = await setup({ limits: { standbySeconds: 5.4 } });
  const { pi, owner, delegate, sent } = await call();
  owner("Push it.");
  delegate();
  const { id } = await pi.next("request");
  pi.send({ type: "ask", id: "a1", request: id, text: "Push it.", kinds: ["outbound"] });
  await sleep(150);
  assert.equal(sent("commentary").some(({ content }: any) => /still waits/.test(content)), false);
  await until(() => sent("commentary").some(({ content }: any) => /still waits/.test(content)));
});

test("a pause within a sentence, shorter than the quiet time, does not split it", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 600, wordsMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate } = await call();
  owner("Rewrite the login page");
  delegate();
  await sleep(250);
  owner(" but do not touch the tests.");
  assert.equal((await pi.next("request")).text, "Rewrite the login page but do not touch the tests.");
});

test("a sound in standby: once for results close together, never when awake, muted, speaking or over", async () => {
  const { fake, call, bridge } = await setup({ times: { settleMs: 60, quietMs: 120, wordsMs: 300, soundGapMs: 500, closeWaitMs: 400, retryMs: 30, holdMs: 50, lingerMs: 50 } });
  const { pi, page, panel, owner, delegate } = await call();
  const sounds = async () => {
    await page.beat();
    return page.seen.sounds;
  };
  let asked = 0;
  const finish = async (outcome = "done", text = "It is ready.") => {
    pi.send({ type: "result", id: "any", outcome, text });
    await sleep(80);
  };
  const click = async () => {
    pi.send({ type: "ask", id: `a${++asked}`, text: "Push it.", kinds: ["outbound"] });
    await sleep(80);
    pi.send({ type: "asked", id: `a${asked}` });
  };
  owner("Hello.");
  delegate();
  await pi.next("request");
  await finish();
  await click();
  assert.equal(await sounds(), 0, "awake");

  fake.emit({ type: "session.paused" });
  await until(() => bridge.panel().mode === "standby");
  await finish();
  await finish();
  await click();
  assert.equal(await sounds(), 1, "close together");
  await sleep(600);
  await finish("failed");
  assert.equal(await sounds(), 2, "failed");
  await sleep(600);
  await click();
  assert.equal(await sounds(), 3, "a click is needed");
  await sleep(600);
  await finish("refused"); // the owner has just clicked
  await finish("done", ""); // another request carries the answer
  pi.send({ type: "stopped", working: true });
  await sleep(80);
  assert.equal(await sounds(), 3, "nothing new for the owner");

  await panel.act({ do: "mute", on: true });
  await finish();
  await panel.act({ do: "mute", on: false });
  assert.equal(await sounds(), 3, "muted, and not made up for later");
  page.speaking = true;
  await until(() => bridge.panel().mode === "speaking");
  await finish();
  page.speaking = false;
  await until(() => bridge.panel().mode === "standby");
  assert.equal(await sounds(), 3, "speaking");
  await finish();
  assert.equal(await sounds(), 4);
});

test("words left over after a stop do not join the next request", async () => {
  const { call } = await setup();
  const { pi, owner, delegate, pause } = await call();
  pi.place = ({ handed }) => (handed ? "new" : "leftover");
  owner("and keep the old one.");
  await until(() => pi.unused.length === 1);
  pause(4_000);
  await sleep(200);
  owner("Run the linter.");
  delegate();
  const next = await pi.next("request");
  assert.equal(next.text, "Run the linter.");
  assert.deepEqual(next.earlier, ["Owner: and keep the old one."]); // Pi sees it as context
  // Handed over by themselves, they are a request.
  pause(4_000);
  owner("And tidy up.");
  await until(() => pi.unused.length === 2);
  delegate();
  assert.equal((await pi.next("request")).text, "And tidy up.");
});

test("a second hand-over tells GPT-Live what Pi has; after a move, Pi has nothing", async () => {
  const { home, call } = await setup();
  const { pi, owner, delegate, sent } = await call();
  owner("Run the tests.");
  delegate();
  await pi.next("request");
  delegate();
  await until(() => sent("thinking").some(({ content }: any) => content === 'Pi already has: "Run the tests." If the person asked for something else, ask them to say it again.'));
  const missed = () => sent("commentary").some(({ content }: any) => /did not catch/.test(content));
  assert.equal(missed(), false);
  const other = await piClient(home, "other");
  await other.next("busy");
  other.send({ type: "move" });
  await other.next("linked");
  delegate();
  await until(missed);
});

test("Pi is connected but does not answer: the voice says so once, and goes on when it does", async () => {
  const { call } = await setup({ times: { settleMs: 60, quietMs: 120, wordsMs: 300, answerMs: 300, closeWaitMs: 400, retryMs: 30, holdMs: 100, lingerMs: 50 } });
  const { pi, owner, delegate, sent } = await call();
  const said = () => sent("commentary").filter(({ content }: any) => content === "Pi is not answering.").length;
  pi.place = () => "";
  owner("Run the tests.");
  delegate();
  const { id } = await pi.next("request");
  await until(() => said() === 1);
  await sleep(800);
  assert.equal(said(), 1);
  pi.place = () => "new";
  pi.send({ type: "took", id, as: "new" });
  owner("Now lint it.");
  delegate();
  assert.equal((await pi.next("request")).text, "Now lint it.");
  await sleep(500);
  assert.equal(said(), 1);
});

test("Pi gets what was said and was no request: line by line, and the rest at the end", async () => {
  const { bridge, call } = await setup();
  const { pi, owner, voice, delegate, pause } = await call();
  const said = () => pi.said.map(({ who, text }) => `${who}: ${text}`);
  owner("What does this window show?");
  voice("A terminal with an error.");
  await until(() => said().length === 2);
  assert.deepEqual(said(), ["owner: What does this window show?", "voice: A terminal with an error."]);
  pause(31_000);
  owner("Look into it.");
  delegate();
  const request = await pi.next("request");
  assert.equal(request.text, "Look into it.");
  const ids = pi.said.map(({ id }) => id);
  assert.deepEqual(request.lines.filter(({ own }: any) => !own).map(({ id }: any) => id), ids);
  voice("Pi is on it.");
  await until(() => said().length === 3);
  // Not finished when the call ends.
  owner("One more thing");
  void bridge.stop("test");
  await pi.next("ended");
  assert.deepEqual(said().slice(2), ["voice: Pi is on it.", "owner: One more thing"]);
});
