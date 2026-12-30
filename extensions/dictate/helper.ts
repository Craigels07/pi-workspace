// Records and transcribes while Pi asks for it. A program of its own, so that the model cannot slow down or crash Pi.
// One line of JSON a message, over stdin and stdout. Sound stays in memory; nothing is written to disk or sent anywhere.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { connect, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { limits } from "./limits.ts";
import { microphoneProblem, recorder, sampleRate } from "./microphone.ts";
import { openTranscriber, type Transcriber } from "./transcriber.ts";

export type ToHelper = { do: "load" | "start" | "held" | "stop" | "cancel"; id: number }; // held: the key is still down
export type FromHelper =
  | { id: number; on: boolean } // sound arrives; false: only silence so far
  | { id: number; text: string } // what was said so far
  | { id: number; final: string; note?: string }; // the end. note: for the owner

type Take = { id: number; mic?: ChildProcess; sound: Buffer[]; bytes: number; done: string; heard: boolean; told?: boolean; over: boolean; heldAt: number; turn: Promise<void> };

// Pi's side also takes the two Unicode line separators for the end of a line.
const say = (message: FromHelper) => process.stdout.write(`${JSON.stringify(message).replace(/[\u2028\u2029]/g, " ")}\n`);
const bytesPerSecond = sampleRate * 2;
let take: Take | undefined; // the one that records
let idle: NodeJS.Timeout | undefined;

// At once, without waiting for the model: nothing here needs to be saved.
function quit(): void {
  take?.mic?.kill("SIGKILL");
  process.kill(process.pid, "SIGKILL");
}
process.stdout.on("error", quit);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, quit);

// ---- One user of the microphone at a time ----

// Names that the system frees when their holder ends, however it ends. The owner's home makes them his own.
const name = (kind: string, folder: string) => `\0pi-workspace-${kind}-${createHash("sha256").update(folder).digest("hex").slice(0, 32)}`;
const state = join(homedir(), ".local", "state", "pi-workspace");
const callName = name("voice", join(state, "voice")); // held by the live call; see voice/bridge.ts
const dictationName = name("dictation", state);

function callRuns(): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(callName);
    socket.once("connect", () => (socket.destroy(), done(true))).once("error", () => done(false));
  });
}

let lock: Server | undefined;
async function takeLock(): Promise<boolean> {
  // The last recording of this program may just be giving it back.
  for (let tries = 0; tries < 3; tries++) {
    const server = createServer((socket) => socket.destroy());
    if (await new Promise((done) => server.once("error", () => done(false)).listen(dictationName, () => done(true)))) {
      lock = server;
      return true;
    }
    await sleep(40);
  }
  return false;
}

// ---- Words ----

let transcriber: Promise<Transcriber> | undefined;
let last: Promise<unknown> = Promise.resolve();
// One piece at a time. early: see Transcriber.
function words(raw: Buffer, early = false): Promise<string> {
  const text = last.then(async () => {
    transcriber ??= openTranscriber().catch((error) => {
      transcriber = undefined; // it may be repaired by the next time
      throw error;
    });
    const { transcribe } = await transcriber;
    if (raw.length < bytesPerSecond / 10) return "";
    const samples = new Float32Array(raw.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = raw.readInt16LE(i * 2) / 32768;
    return transcribe(samples, early).finally(() => samples.fill(0));
  });
  last = text.catch(() => {});
  return text;
}
const joined = (...parts: string[]) => parts.filter(Boolean).join(" ");

function wipe(take: Take): void {
  for (const part of take.sound) part.fill(0);
  take.sound = [];
}

// Everything that has not been turned into final words yet, as one piece.
function rest(take: Take): Buffer {
  const all = Buffer.concat(take.sound);
  wipe(take);
  take.sound = [all];
  return all;
}

// Turns the beginning of long speech into final words. Cuts at the quietest moment of the last seconds.
function shorten(take: Take): Promise<void> {
  const done = take.turn.then(() => shortenNow(take));
  take.turn = done.catch(() => {});
  return done;
}
async function shortenNow(take: Take): Promise<void> {
  const most = limits.pieceSeconds * bytesPerSecond;
  while (take.sound.reduce((sum, part) => sum + part.length, 0) >= most) {
    const all = rest(take);
    const step = bytesPerSecond / 5;
    let [cut, least] = [0, Infinity];
    for (let at = most - 6 * bytesPerSecond; at < most - bytesPerSecond; at += step) {
      let loud = 0;
      for (let i = at; i < at + step; i += 2) loud += Math.abs(all.readInt16LE(i));
      if (loud < least) [cut, least] = [at + step / 2, loud];
    }
    cut -= cut % 2;
    const text = await words(all.subarray(0, cut));
    if (take.sound[0] !== all) return; // thrown away meanwhile
    take.done = joined(take.done, text);
    take.sound[0] = Buffer.from(all.subarray(cut));
    all.fill(0);
  }
}

// ---- One recording ----

async function start(id: number): Promise<void> {
  clearTimeout(idle);
  if (take) finish(take, false);
  const mine: Take = (take = { id, sound: [], bytes: 0, done: "", heard: false, over: false, heldAt: performance.now(), turn: Promise.resolve() });
  // Loads the model while the owner speaks.
  words(Buffer.alloc(0)).catch((error) => finish(mine, false, error.message));
  const refuse = (why: string) => finish(mine, false, why);
  const problem = microphoneProblem();
  if (problem) return refuse(problem);
  if (await callRuns()) return refuse("The live call is using the microphone. End it with /live off first.");
  if (mine.over) return;
  if (!(await takeLock())) return refuse("Another Pi session is dictating right now.");
  if (mine.over) return void release();

  const mic = (mine.mic = spawn(recorder[0], recorder.slice(1), { stdio: ["ignore", "pipe", "ignore"] }));
  mic.stdout!.on("data", (data: Buffer) => {
    if (mine.over) return void data.fill(0);
    mine.sound.push(data);
    mine.bytes += data.length;
    mine.heard ||= data.some((byte) => byte !== 0);
    if (mine.heard ? !mine.told : mine.told === undefined && mine.bytes > bytesPerSecond) say({ id, on: (mine.told = mine.heard) });
  });
  const stopped = () => finish(mine, true, mine.bytes ? "The microphone stopped." : "No microphone was found. Check that Windows has one and lets desktop apps use it.");
  mic.on("error", stopped).on("close", stopped);

  void preview(mine);
  void (async () => {
    while (!mine.over) {
      await sleep(limits.callCheckMs);
      // Pi hangs or is stopped, so nobody would notice that the key was let go.
      if (performance.now() - mine.heldAt > limits.heldMs) return void finish(mine, true, "Pi was busy for too long, so dictation stopped.");
      if (!mine.over && (await callRuns())) finish(mine, true, "A live call has started, so dictation stopped.");
    }
  })();
  await sleep(limits.recordingMs, undefined, { ref: false });
  finish(mine, true, "Dictation stopped, because one recording can take two minutes at most.");
}

async function preview(take: Take): Promise<void> {
  let shown = "";
  try {
    while (!take.over) {
      await sleep(limits.previewMs);
      await shorten(take);
      if (take.over || !take.heard) continue;
      const text = joined(take.done, await words(rest(take), true));
      if (!take.over && text !== shown) say({ id: take.id, text: (shown = text) });
    }
  } catch {
    // The model did not load. start() says so.
  }
}

function release(): void {
  lock?.close();
  lock = undefined;
}

// keep: turn the sound into words. Otherwise it is thrown away.
async function finish(mine: Take, keep: boolean, note?: string): Promise<void> {
  if (mine.over) return;
  mine.over = true;
  take = undefined;
  mine.mic?.kill("SIGKILL");
  if (mine.mic) release();
  let final = "";
  if (keep && mine.heard) {
    try {
      await shorten(mine);
      final = joined(mine.done, await words(rest(mine)));
      if (!final) note ??= "No words were heard.";
    } catch (error: any) {
      note = error.message;
    }
  } else if (keep) {
    note ??= "No sound came from the microphone. Check that it is not muted.";
  }
  wipe(mine);
  say({ id: mine.id, final, note });
  leaveLater();
}

function leaveLater(): void {
  clearTimeout(idle);
  if (!take) idle = setTimeout(quit, limits.idleMs);
}

function load(id: number): void {
  words(Buffer.alloc(0)).catch((error) => say({ id, final: "", note: error.message })).finally(leaveLater);
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message: ToHelper = JSON.parse(line);
    if (message.do === "load") load(message.id);
    else if (message.do === "start") void start(message.id);
    else if (message.do === "held") {
      if (take?.id === message.id) take.heldAt = performance.now();
    } else if (take?.id === message.id) void finish(take, message.do === "stop");
  })
  .on("close", quit); // Pi has ended
