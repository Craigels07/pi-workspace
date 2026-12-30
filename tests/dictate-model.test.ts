// bin/setup-voice, against a small server on this computer, and the real speech model if it is installed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { openTranscriber } from "../extensions/dictate/transcriber.ts";
import { fuller, unheard } from "../extensions/dictate/unheard.ts";
import { dictationWorkspace, newHome, until } from "./support/dictation.ts";

const root = join(import.meta.dirname, "..");
const sum = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const files = { "small.txt": Buffer.from("small"), "big.onnx": Buffer.alloc(3_000_000, "model ") };

// A copy of the script that downloads two small files from here. cut: the server hangs up after so many bytes.
async function setup(t: TestContext) {
  const place = mkdtempSync(join(tmpdir(), "setup-voice-"));
  t.after(() => rmSync(place, { recursive: true, force: true }));
  const served: { cut?: number; content: Record<string, Buffer>; asked: string[] } = { content: { ...files }, asked: [] };
  const server = createServer((request, response) => {
    const name = request.url!.slice(1);
    const data = served.content[name];
    const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1] ?? 0);
    served.asked.push(`${name} ${from}`);
    if (from > 0 && from >= data.length) return void response.writeHead(416).end();
    response.writeHead(from ? 206 : 200, { "content-length": data.length - from, ...(from && { "content-range": `bytes ${from}-${data.length - 1}/${data.length}` }) });
    if (!served.cut || data.length < served.cut) return void response.end(data.subarray(from));
    response.write(data.subarray(from, from + served.cut), () => setTimeout(() => response.destroy(), 50));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await until(() => server.listening, "the server's start");
  mkdirSync(join(place, "bin"));
  mkdirSync(join(place, "extensions", "dictate"), { recursive: true });
  const script = readFileSync(join(root, "bin", "setup-voice"), "utf8");
  assert.match(script, /^address="https:\/\/huggingface\.co\/[^"]+\/resolve\/[0-9a-f]{40}"$/m);
  writeFileSync(join(place, "bin", "setup-voice"), script.replace(/^address=.*$/m, `address="http://127.0.0.1:${(server.address() as any).port}"`), { mode: 0o755 });
  writeFileSync(join(place, "extensions", "dictate", "model.sha256"), Object.entries(files).map(([name, data]) => `${sum(data)}  ${name}\n`).join(""));
  const at = (name: string) => join(place, "dictation", "model", name);
  return {
    served, at,
    async run() {
      served.asked = [];
      const child = spawn(join(place, "bin", "setup-voice"), { stdio: ["ignore", "pipe", "pipe"] });
      const [out, errors, code] = await Promise.all([text(child.stdout), text(child.stderr), new Promise((done) => child.once("exit", done))]);
      return { code, out, errors };
    },
    complete: () => Object.entries(files).every(([name, data]) => existsSync(at(name)) && readFileSync(at(name)).equals(data) && !existsSync(at(`${name}.part`))),
  };
}

test("setup-voice downloads the files once", async (t) => {
  const { run, served, complete } = await setup(t);
  const { code, out } = await run();
  assert.equal(code, 0);
  assert.match(out, /The speech model is ready\. Type \/voice in Pi\./);
  assert.ok(complete());
  assert.equal((await run()).code, 0);
  assert.deepEqual(served.asked, []);
});

test("setup-voice goes on where an interrupted download stopped", async (t) => {
  const { run, served, complete, at } = await setup(t);
  served.cut = 1_000_000;
  const { code, errors } = await run();
  assert.notEqual(code, 0);
  assert.match(errors, /the download of big\.onnx stopped\. Run bin\/setup-voice again to go on\./);
  assert.ok(existsSync(at("big.onnx.part")) && !existsSync(at("big.onnx")));
  served.cut = undefined;
  assert.equal((await run()).code, 0);
  assert.ok(served.asked.every((line) => /^big\.onnx [1-9]/.test(line)), served.asked.join());
  assert.ok(complete());
});

test("setup-voice refuses other files, and repairs broken and half-done ones", async (t) => {
  const { run, served, complete, at } = await setup(t);
  served.content["big.onnx"] = Buffer.alloc(3_000_000, "other ");
  const { code, errors } = await run();
  assert.notEqual(code, 0);
  assert.match(errors, /big\.onnx is not the expected file/);
  assert.ok(!existsSync(at("big.onnx")) && !existsSync(at("big.onnx.part")));
  served.content = { ...files };
  assert.equal((await run()).code, 0);

  writeFileSync(at("small.txt"), "broken");
  assert.equal((await run()).code, 0);
  assert.ok(complete());
  // Stopped just before the last step.
  rmSync(at("big.onnx"));
  writeFileSync(at("big.onnx.part"), files["big.onnx"]);
  assert.equal((await run()).code, 0);
  assert.deepEqual(served.asked, []);
  assert.ok(complete());
  // More than there is: starts over at the next run.
  rmSync(at("big.onnx"));
  writeFileSync(at("big.onnx.part"), Buffer.alloc(4_000_000));
  assert.notEqual((await run()).code, 0);
  assert.equal((await run()).code, 0);
  assert.ok(complete());
});

function helper(t: TestContext, workspace: string, mic: string[]) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(workspace, "extensions", "dictate", "helper.ts")], {
    cwd: "/", env: { HOME: newHome({ mic: JSON.stringify(mic) }), PATH: process.env.PATH }, stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const got: any[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => got.push(JSON.parse(line)));
  child.stdin.write('{"do":"start","id":1}\n');
  const held = setInterval(() => child.stdin.write('{"do":"held","id":1}\n'), 200);
  t.after(() => clearInterval(held));
  return { got, end: () => until(() => got.find((message) => "final" in message), "the end", 30_000) };
}

test("a broken model file is noticed before it is used", async (t) => {
  const workspace = dictationWorkspace({ model: "none" });
  mkdirSync(join(workspace, "dictation", "model"), { recursive: true });
  for (const line of readFileSync(join(root, "extensions", "dictate", "model.sha256"), "utf8").trim().split("\n")) {
    writeFileSync(join(workspace, "dictation", "model", line.split(/\s+/)[1]), "not a model");
  }
  assert.equal((await helper(t, workspace, ["-re", "-f", "lavfi", "-i", "sine"]).end()).note, `The speech model is broken. To repair it, run ${join(workspace, "bin", "setup-voice")} in a terminal, outside Pi.`);
});

const skip = existsSync(join(root, "dictation", "model", "encoder.int8.onnx")) ? false : "the speech model is not installed; bin/setup-voice downloads it";

// The sample is from a speech that is in the public domain, John F. Kennedy's inaugural address.
test("the real model writes down a recording, and nothing for silence and noise", { skip }, async (t) => {
  const workspace = dictationWorkspace({ model: "real" });
  const speech = join(workspace, "speech.ogg");
  cpSync(join(root, "tests", "support", "speech.ogg"), speech);
  const { final } = await helper(t, workspace, ["-re", "-i", speech]).end();
  assert.match(final, /^Ask what you can do for your country\.?$/i);
  const noise = await helper(t, workspace, ["-f", "lavfi", "-i", "anoisesrc=a=0.003:d=3"]).end();
  assert.equal(noise.final, "");
});

// From LibriVox recordings, which are in the public domain: "The Gettysburg Address", readers LB and RK, and "One and
// Two" by Carleton, reader JN. The word list's way of searching writes nothing, or not all, for these.
test("words that the first attempt loses are found by the second", { skip }, async () => {
  const { transcribe } = await openTranscriber();
  // Nobody speaks: no second attempt, which would take 1 GB more.
  const quiet = Float32Array.from({ length: 48_000 }, () => (Math.random() - 0.5) * 0.004);
  await transcribe(quiet, true);
  const memory = process.memoryUsage().rss;
  for (const sound of [new Float32Array(48_000), quiet]) assert.equal(await transcribe(sound), "");
  assert.ok(process.memoryUsage().rss - memory < 3e8, "the second recognizer was loaded");
  for (const [file, first, words] of [
    ["lost-1.flac", /^$/, /^By Abraham Lincoln, read for/i],
    ["lost-2.ogg", /^$/, /^Read for/i],
    ["lost-3.flac", /^For Libri\w+\W*$/i, /^For Libri\w+ dot org by \w+/i],
  ] as const) {
    const raw = execFileSync("ffmpeg", ["-nostdin", "-loglevel", "quiet", "-i", join(root, "tests", "support", file), "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"]);
    const sound = Float32Array.from({ length: raw.length >> 1 }, (_, i) => raw.readInt16LE(i * 2) / 32768);
    assert.match(await transcribe(sound, true), first, `${file}, while speaking`);
    assert.match(await transcribe(sound), words, file);
  }
});

test("the second text is used only if it has words that the first one lacks", () => {
  assert.equal(fuller("Use async await here.", "Use a sink await here."), "Use async await here.");
  assert.equal(fuller("Demas", "De Mas"), "Demas");
  assert.equal(fuller("For Librivox.", "For Librivox dot org"), "For Librivox dot org");
  assert.equal(fuller("", "Stop."), "Stop.");
  assert.equal(fuller("Yes.", ""), "Yes.");
});

test("loud sound without a word is noticed, and pauses, quiet noise and single clicks are not", () => {
  const sound = (...parts: [seconds: number, loud: number][]) =>
    Float32Array.from(parts.flatMap(([seconds, loud]) => Array.from({ length: seconds * 16_000 }, (_, i) => loud * Math.sin(i / 5))));
  const steady = (from: number, to: number) => Array.from({ length: Math.round((to - from) * 4) }, (_, i) => from + i / 4);
  assert.equal(unheard(sound([3, 0.2]), steady(0, 3)), false);
  assert.equal(unheard(sound([3, 0.2]), steady(0, 1)), true, "the end is missing");
  assert.equal(unheard(sound([3, 0.2]), steady(2, 3)), true, "the beginning is missing");
  assert.equal(unheard(sound([6, 0.2]), [...steady(0, 2), ...steady(4, 6)]), true, "the middle is missing");
  assert.equal(unheard(sound([2, 0.2], [2, 0.01], [2, 0.2]), [...steady(0, 2), ...steady(4, 6)]), false, "a pause with noise");
  assert.equal(unheard(sound([2, 0.2], [1, 0], [0.2, 0.2], [1, 0]), steady(0, 2)), false, "a click");
  assert.equal(unheard(sound([3, 0]), []), false, "silence");
});
