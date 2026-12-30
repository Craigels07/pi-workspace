// The program that records and transcribes, with a tone or a file in place of the microphone.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { dictationWorkspace, newHome, running, sleep, until } from "./support/dictation.ts";

const root = join(import.meta.dirname, "..");
const quick = dictationWorkspace({ limits: { recordingMs: 1500, idleMs: 700, previewMs: 100, callCheckMs: 50, pieceSeconds: 20 } });
const usual = dictationWorkspace({ limits: { previewMs: 100 } });
const tone = (seconds: number) => ["-f", "lavfi", "-i", `sine=440:d=${seconds}`];

function helper(t: TestContext, workspace: string, home = newHome(), beat = true) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(workspace, "extensions", "dictate", "helper.ts")], {
    cwd: "/", env: { HOME: home, PATH: process.env.PATH, PULSE_SERVER: process.env.PULSE_SERVER }, stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const got: any[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => got.push({ at: performance.now(), ...JSON.parse(line) }));
  const tell = (what: string, id: number) => {
    clearInterval(held);
    child.stdin.write(`${JSON.stringify({ do: what, id })}\n`);
    // As Pi does while the key is down.
    if (what === "start" && beat) held = setInterval(() => child.stdin.writable && child.stdin.write(`${JSON.stringify({ do: "held", id })}\n`), 40);
  };
  let held: NodeJS.Timeout | undefined;
  child.stdin.on("error", () => {});
  t.after(() => clearInterval(held));
  return {
    child, home, got, tell,
    // Sound arrives, and enough of it for a word.
    on: (id: number) => until(() => got.find((message) => message.id === id && message.on), "listening").then((message) => sleep(200).then(() => message)),
    end: (id: number) => until(() => got.find((message) => message.id === id && "final" in message), "the end"),
    recorders: () => running(home).filter((line) => line.includes("ffmpeg")),
  };
}

test("records from start to stop, shows the words so far, and leaves no recorder", async (t) => {
  const { tell, on, end, got, home, recorders } = helper(t, usual);
  tell("start", 1);
  await on(1);
  assert.equal(recorders().length, 1);
  await sleep(700);
  tell("stop", 1);
  const { final, note } = await end(1);
  assert.match(final, /^said [01]\.\d s$/);
  assert.equal(note, undefined);
  assert.ok(got.some(({ text }) => /^said/.test(text)));
  await until(() => recorders().length === 0, "the recorder's end", 1000);
  // No file but the notes of the stand-ins.
  assert.deepEqual(readdirSync(home).filter((name) => !name.startsWith(".")), ["loads", "pieces"]);
});

test("cancelled: the sound is thrown away and never transcribed as a whole", async (t) => {
  const { tell, on, end, recorders } = helper(t, usual);
  tell("start", 1);
  await on(1);
  tell("cancel", 1);
  assert.equal((await end(1)).final, "");
  await until(() => recorders().length === 0, "the recorder's end", 1000);
});

test("a recording that is cancelled before the microphone opens never opens it", async (t) => {
  const { tell, end, got } = helper(t, usual);
  tell("start", 1);
  tell("cancel", 1);
  await end(1);
  await sleep(300);
  assert.ok(!got.some(({ on }) => on));
});

test("quickly one after the other: both arrive, in order", async (t) => {
  const { tell, on, got, end } = helper(t, usual, newHome({ slow: "200" }));
  for (const id of [1, 2, 3]) {
    tell("start", id);
    await on(id);
    tell("stop", id);
  }
  await end(3);
  assert.deepEqual(got.filter((message) => "final" in message).map(({ id, final, note }) => [id, final !== "", note]), [[1, true, undefined], [2, true, undefined], [3, true, undefined]]);
});

test("ends by itself at the time limit and keeps the words", async (t) => {
  const { tell, on, end, recorders } = helper(t, quick);
  tell("start", 1);
  const { at } = await on(1);
  const last = await end(1);
  assert.ok(last.at - at < 2500);
  assert.match(last.final, /^said 1\.\d s$/);
  assert.match(last.note, /two minutes at most/);
  assert.equal(recorders().length, 0);
});

test("the time limit is two minutes, and the model stays for five", () => {
  const text = readFileSync(join(root, "extensions", "dictate", "limits.ts"), "utf8");
  assert.match(text, /recordingMs: 2 \* 60_000/);
  assert.match(text, /idleMs: 5 \* 60_000/);
});

test("ends after a while without dictation, but not during one, so the model leaves memory", async (t) => {
  const { tell, on, end, child } = helper(t, quick);
  tell("start", 1);
  await on(1);
  await sleep(1000);
  assert.equal(child.signalCode, null);
  tell("stop", 1);
  await end(1);
  await sleep(300);
  tell("start", 2);
  await on(2);
  await sleep(800);
  assert.equal(child.signalCode, null);
  tell("stop", 2);
  await end(2);
  await until(() => child.signalCode, "the helper's end", 2000);
});

for (const [name, stop] of [
  ["Pi ends", (child) => child.stdin.end()],
  ["it is told to end", (child) => child.kill("SIGTERM")],
  ["the terminal closes", (child) => child.kill("SIGHUP")],
  ["it is killed", (child) => child.kill("SIGKILL")],
] as Array<[string, (child: ReturnType<typeof spawn>) => void]>) {
  test(`nothing keeps running when ${name}, even with a microphone that gives nothing`, async (t) => {
    // A server that sends nothing: ffmpeg waits for it for ever.
    const server = createServer().listen(0, "127.0.0.1");
    t.after(() => server.close());
    await until(() => server.listening, "the server's start");
    const mic = ["-f", "s16le", "-ar", "16000", "-i", `tcp://127.0.0.1:${(server.address() as any).port}`];
    const { tell, child, home, recorders } = helper(t, usual, newHome({ mic: JSON.stringify(mic) }));
    tell("start", 1);
    await until(() => recorders().length === 1, "the recorder");
    stop(child);
    await until(() => running(home).length === 0, "the end of everything", 1000);
  });
}

test("only silence: listening is never said, and the end explains it", async (t) => {
  const { tell, end, got } = helper(t, usual, newHome({ mic: JSON.stringify(["-re", "-f", "lavfi", "-i", "anullsrc"]) }));
  tell("start", 1);
  await until(() => got.some(({ on }) => on === false), "the hint");
  tell("stop", 1);
  assert.deepEqual([(await end(1)).final, (await end(1)).note], ["", "No sound came from the microphone. Check that it is not muted."]);
  assert.ok(!got.some(({ on }) => on));
});

test("sound without words", async (t) => {
  const { tell, on, end } = helper(t, usual, newHome({ words: '""' }));
  tell("start", 1);
  await on(1);
  tell("stop", 1);
  assert.equal((await end(1)).note, "No words were heard.");
});

test("no microphone, and one that stops: a sentence each, and what was said is kept", async (t) => {
  const { tell, end, home } = helper(t, usual, newHome({ mic: JSON.stringify(["-f", "pulse", "-i", "no-such-microphone"]) }));
  tell("start", 1);
  assert.match((await end(1)).note, /^No microphone was found\./);
  const other = helper(t, usual, newHome({ mic: JSON.stringify(["-re", ...tone(1)]) }));
  other.tell("start", 1);
  const last = await other.end(1);
  assert.equal(last.note, "The microphone stopped.");
  assert.equal(last.final, "said 1.0 s");
});

test("missing ffmpeg", async (t) => {
  const { tell, end } = helper(t, usual, newHome({ "no-ffmpeg": "" }));
  tell("start", 1);
  assert.match((await end(1)).note, /needs ffmpeg/);
});

test("a model that does not load ends the recording at once, and the next try loads it again", async (t) => {
  const { tell, on, end, home, recorders } = helper(t, usual, newHome({ broken: "" }));
  tell("start", 1);
  assert.match((await end(1)).note, /model is broken\. To repair it, run bin\/setup-voice in a terminal, outside Pi\./);
  await sleep(200);
  assert.equal(recorders().length, 0);
  rmSync(join(home, "broken"));
  tell("start", 2);
  await on(2);
  tell("stop", 2);
  assert.match((await end(2)).final, /^said/);
});

test("two sessions: the second one is refused, and works when the first is done", async (t) => {
  const home = newHome();
  const [one, two] = [helper(t, usual, home), helper(t, usual, home)];
  one.tell("start", 1);
  await one.on(1);
  two.tell("start", 1);
  assert.equal((await two.end(1)).note, "Another Pi session is dictating right now.");
  assert.equal(one.recorders().length, 1);
  one.tell("stop", 1);
  await one.end(1);
  two.tell("start", 2);
  await two.on(2);
});

test("when Pi hangs, the recording ends after about 2 s and keeps what was said", async (t) => {
  const { tell, on, end, recorders } = helper(t, usual, newHome(), false);
  tell("start", 1);
  // The microphone may open late, so Pi hangs only after sound has arrived.
  let open = false;
  void on(1).then(() => (open = true));
  while (!open) (tell("held", 1), await sleep(40));
  const hangs = performance.now();
  tell("held", 1);
  await sleep(1500);
  assert.equal(recorders().length, 1);
  await until(() => recorders().length === 0, "the recorder's end", 2000);
  const last = await end(1);
  assert.ok(last.at - hangs > 1900 && last.at - hangs < 3500, `${last.at - hangs} ms`);
  assert.ok(Number(/^said ([\d.]+) s$/.exec(last.final)![1]) > 1.5, last.final);
  assert.equal(last.note, "Pi was busy for too long, so dictation stopped.");
  tell("start", 2);
  for (let i = 0; i < 35; i++) (tell("held", 2), await sleep(100));
  tell("stop", 2);
  assert.equal((await end(2)).note, undefined);
});

test("the model can be loaded ahead, without the microphone, and leaves again", async (t) => {
  const { tell, child, home, recorders } = helper(t, quick);
  tell("load", 0);
  await until(() => readdirSync(home).includes("loads"), "the load");
  assert.equal(recorders().length, 0);
  await until(() => child.signalCode, "the helper's end", 2000);
  const broken = helper(t, quick, newHome({ broken: "" }));
  broken.tell("load", 0);
  assert.match((await broken.end(0)).note, /model is broken/);
});

// The name that the live call's bridge holds; see voice/bridge.ts.
function call(home: string) {
  const folder = join(home, ".local", "state", "pi-workspace", "voice");
  return createServer((socket) => socket.destroy()).listen(`\0pi-workspace-voice-${createHash("sha256").update(folder).digest("hex").slice(0, 32)}`);
}

test("a live call in any session: dictation does not start, and ends when one starts", async (t) => {
  const { tell, on, end, home, recorders } = helper(t, quick);
  const running = call(home);
  await until(() => running.listening, "the call");
  tell("start", 1);
  assert.match((await end(1)).note, /^The live call is using the microphone\./);
  await new Promise((done) => running.close(done));
  tell("start", 2);
  await on(2);
  const next = call(home);
  t.after(() => next.close());
  const last = await end(2);
  assert.equal(last.note, "A live call has started, so dictation stopped.");
  assert.match(last.final, /^said/);
  await until(() => recorders().length === 0, "the recorder's end", 1000);
});

test("long speech is transcribed in pieces, at a quiet moment, without losing any", async (t) => {
  // 70 s at once: a tone with a pause of 0.4 s at 17 s of every 20.
  const { tell, on, end, home } = helper(t, usual, newHome({
    mic: JSON.stringify(["-f", "lavfi", "-i", "aevalsrc='if(between(mod(t,20),17,17.4),0,0.5*sin(2764*t))':s=16000:d=70"]), slow: "30",
  }));
  tell("start", 1);
  const { final, note } = await end(1);
  assert.equal(note, "The microphone stopped.");
  const pieces = final.match(/[\d.]+(?= s)/g)!.map(Number);
  assert.ok(pieces.length >= 4, final);
  assert.ok(pieces.every((seconds: number) => seconds < 20), final);
  assert.ok(Math.abs(pieces.reduce((sum: number, seconds: number) => sum + seconds, 0) - 70) < 0.3, final);
  assert.ok(Math.abs(pieces[0] - 17.2) <= 0.2, final);
});
