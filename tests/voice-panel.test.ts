// The Herdr panel: its logic against a real bridge, its look through Herdr's own check, and its installer.
// Nothing here touches the owner's Herdr.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { listen, view } from "../voice/herdr-panel/state.js";
import { voicePaths } from "../voice/link.ts";
import { setup, sleep, until } from "./support/voice/helpers.ts";

const folder = join(import.meta.dirname, "..", "voice", "herdr-panel");
const temps: string[] = [];
const temp = () => {
  temps.push(mkdtempSync(join(tmpdir(), "voice-panel-")));
  return temps.at(-1)!;
};
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// Stand-ins for what Herdr gives a mod. `count` shows how much the panel does.
function host() {
  const count = { fetch: 0, read: 0, watch: 0, sleep: 0 };
  return {
    count,
    fetch: (...args: Parameters<typeof fetch>) => (count.fetch++, fetch(...args)),
    readTextFile: (path: string) => (count.read++, readFile(path, "utf8").catch(() => null)),
    watchFolder: (dir: string) => {
      count.watch++;
      let cancel = () => {};
      const change = new Promise<string[]>((done, fail) => {
        try {
          const watcher = watch(dir, () => cancel());
          cancel = () => (watcher.close(), done([]));
        } catch (error) {
          fail(error);
        }
      });
      return Object.assign(change, { cancel: () => cancel() });
    },
    sleep: (ms: number) => (count.sleep++, new Promise<void>((done) => setTimeout(done, Math.min(ms, 50)).unref())),
  };
}

test("the panel: nothing when voice is off, everything when it is on, and quiet in between", async () => {
  const home = temp();
  const { run } = voicePaths(home);
  mkdirSync(run, { recursive: true });
  const herdr = host();
  const shown: any[] = [];
  void listen(run, herdr, (state: any) => shown.push(state));
  await sleep(400);
  assert.deepEqual(herdr.count, { fetch: 0, read: 1, watch: 1, sleep: 0 }, "off: one look, then it waits for the folder");
  assert.deepEqual(shown, []);
  // Left over from a crash: nobody answers there.
  writeFileSync(join(run, "panel.json"), JSON.stringify({ port: 9, token: "x" }));
  await until(() => herdr.count.fetch > 0);
  await sleep(400);
  assert.ok(shown.every((state) => state === null));

  const { bridge, call, fake, clean } = await setup({ home, times: { closeWaitMs: 400, retryMs: 30, settleMs: 60, quietMs: 120, wordsMs: 300, holdMs: 100, lingerMs: 50 } });
  try {
    const { pi, page } = await call();
    await until(() => shown.at(-1)?.mode === "listening");
    const before = herdr.count.fetch;
    await sleep(1_000);
    assert.ok(herdr.count.fetch - before <= 2, "no polling while nothing changes");
    page.speaking = true;
    await until(() => shown.at(-1).mode === "speaking");
    page.speaking = false;
    pi.send({ type: "activity", working: true, text: "running a command" });
    await until(() => shown.at(-1).activity === "running a command");
    fake.emit({ type: "session.paused" });
    await until(() => shown.at(-1).mode === "standby");
    void bridge.stop("test");
    await until(() => shown.at(-1) === null);
    const reads = herdr.count.read;
    await sleep(500);
    assert.ok(herdr.count.read - reads <= 3, "off again: it only waits");
  } finally {
    await clean();
  }
});

test("a missing folder is looked for once a minute", async () => {
  const herdr = host();
  const waits: number[] = [];
  void listen(join(temp(), "missing"), { ...herdr, sleep: (ms: number) => (waits.push(ms), new Promise<void>(() => {})) }, () => {});
  await until(() => waits.length === 1);
  assert.deepEqual(waits, [60_000]);
});

test("what the panel shows and what its buttons do", () => {
  const state = {
    on: true, mode: "listening", project: "demo", muted: false, screen: "on", working: true, activity: "running a command",
    result: "All tests pass.", ask: null, callUsd: 0.12, todayUsd: 1.4, limitUsd: 5,
  };
  const labels = (more: object) => view({ ...state, ...more })!.buttons.map(({ label }: any) => label);
  const seen = view(state)!;
  assert.deepEqual(
    [seen.status, seen.project, seen.pi, seen.result, seen.cost],
    ["Listening", "demo", "Pi is running a command", "All tests pass.", "This call $0.12, today $1.40 of $5"],
  );
  assert.deepEqual([1, 2].map((subagents) => view({ ...state, subagents, working: false })!.pi), ["Pi is idle, 1 subagent running", "Pi is idle, 2 subagents running"]);
  assert.deepEqual(seen.buttons.map(({ action }: any) => action), [{ do: "mute", on: true }, { do: "screen", on: false }, { do: "stop" }, { do: "end" }]);
  assert.deepEqual(labels({}), ["Mute", "Pause screen", "Stop the task", "End the call"]);
  assert.deepEqual(labels({ muted: true, screen: "paused", working: false }), ["Unmute", "Resume screen", "End the call"]);
  assert.deepEqual(labels({ screen: "off", working: false }), ["Mute", "End the call"]);
  assert.equal(view({ ...state, mode: "standby" })!.status, "Standby");
  assert.deepEqual(["on", "paused", "off"].map((screen) => view({ ...state, screen, surface: "monitor" })!.screen), ["Your whole screen is shared", "The screen is paused", "The screen is not shared"]);
  assert.equal(view({ ...state, screen: "on", surface: "window" })!.screen, "One window is shared");
  const finished = view({ ...state, mode: "standby", working: false, finished: true })!;
  assert.deepEqual([finished.status, finished.active], ["Pi has finished. Say something to hear it", true]);
  assert.equal(finished.result, "All tests pass.");
  assert.equal(view({ ...state, mode: "waiting" })!.status, "Click Start in the call window");
  const ask = view({ ...state, ask: { id: "a1", text: "git push", kinds: ["may send something out"] } })!.ask;
  assert.equal(ask.title, "Needs your click: this may send something out");
  assert.deepEqual(ask.buttons.map(({ label, action }: any) => [label, action]), [
    ["Do not do it", { do: "answer", id: "a1", choice: "no" }],
    ["Do it", { do: "answer", id: "a1", choice: "yes" }],
  ]);
  // Too long to show in full: here it can only be refused.
  const adding = view({ ...state, ask: { id: "a1", text: "and push it", kinds: ["may send something out"], stops: true } })!.ask;
  assert.equal(adding.title, "Needs your click: this addition to the running task may send something out");
  assert.deepEqual(adding.buttons.map(({ label, action }: any) => [label, action.choice]), [["Do not do it, stop the task", "no"], ["Ignore this, go on", "ignore"], ["Do it", "yes"]]);
  const cut = view({ ...state, ask: { id: "a1", text: "echo", kinds: ["may send something out"], cut: true } })!.ask;
  assert.deepEqual(cut.buttons.map(({ label }: any) => label), ["Do not do it"]);
  assert.match(cut.note, /approve it in Pi/);
  assert.equal(ask.note, undefined);
  assert.equal(view(null), null);
});

const herdrApp = spawnSync("sh", ["-c", "command -v herdr-app"], { encoding: "utf8" }).stdout.trim();
test("Herdr loads and draws the panel, off and on", { skip: !herdrApp && "herdr-app is not installed" }, () => {
  const home = temp();
  const mod = join(home, ".config", "herdr-app", "mods", "pi-voice");
  setupPanel(home, "install", "mine");
  const check = () => {
    const done = spawnSync(herdrApp, ["check", mod], { env: { PATH: process.env.PATH, HOME: home, HERDR_APP_HOME: join(home, ".config", "herdr-app") }, encoding: "utf8" });
    assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
  };
  check();
  // Once more with something to draw: a call that waits for a click.
  const main = readFileSync(join(mod, "main.js"), "utf8");
  const sample = { mode: "speaking", project: "demo", muted: true, screen: "paused", working: true, activity: "thinking", result: "Done.", callUsd: 1, todayUsd: 2, limitUsd: 5, ask: { id: "a", text: "git push", kinds: ["may send something out"] } };
  const filled = main.replace("this.state = null;", `this.state = ${JSON.stringify(sample)};`);
  assert.notEqual(filled, main);
  writeFileSync(join(mod, "main.js"), filled);
  check();
});

function setupPanel(home: string, ...args: string[]) {
  const app = join(home, ".config", "herdr-app");
  mkdirSync(join(app, "layouts"), { recursive: true });
  const layout = join(app, "layouts", "mine.json");
  if (!existsSync(layout)) writeFileSync(layout, '{ "id": "root",   "type": "row", "children": [] }');
  return execFileSync(process.execPath, [join(folder, "setup.ts"), ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test("the installer adds one mod and one entry, and takes back exactly that", () => {
  const home = temp();
  const app = join(home, ".config", "herdr-app");
  const file = join(app, "layouts", "mine.json");
  const mod = join(app, "mods", "pi-voice");
  const original = '{ "id": "root",   "type": "row", "children": [], "floating": [ { "id": "other", "content": { "mod": "clock" }, "edge": "top" } ] }';
  mkdirSync(join(app, "layouts"), { recursive: true });
  writeFileSync(file, original);
  writeFileSync(join(app, "shared.json"), JSON.stringify({ layout: "mine" }));

  assert.match(setupPanel(home, "install"), /layout "mine"/); // the layout on screen
  const entry = () => JSON.parse(readFileSync(file, "utf8")).floating.map(({ id }: any) => id);
  assert.deepEqual(entry(), ["other", "pi-voice"]);
  assert.ok(existsSync(join(mod, "main.js")) && existsSync(join(mod, "state.js")) && existsSync(voicePaths(home).run));
  assert.equal(existsSync(join(mod, "setup.ts")), false);
  setupPanel(home, "install", "mine"); // again, as after an update
  assert.deepEqual(entry(), ["other", "pi-voice"]);
  setupPanel(home, "remove");
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(existsSync(mod), false);

  // Changed by the owner in between: only our entry goes.
  setupPanel(home, "install", "mine");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.floating.push({ id: "later" });
  writeFileSync(file, JSON.stringify(changed));
  setupPanel(home, "remove");
  assert.deepEqual(entry(), ["other", "later"]);

  // Our entry is already gone: the file stays as the owner wrote it.
  setupPanel(home, "install", "mine");
  writeFileSync(file, original);
  setupPanel(home, "remove");
  assert.equal(readFileSync(file, "utf8"), original);
  // The folders that the installer made are gone, the others are not.
  assert.equal(existsSync(join(app, "mods")), false);
  assert.equal(existsSync(join(home, ".local")), false);
  mkdirSync(join(app, "mods", "other"), { recursive: true });
  setupPanel(home, "install", "mine");
  setupPanel(home, "remove");
  assert.ok(existsSync(join(app, "mods", "other")));

  // A layout that is a link stays one.
  const elsewhere = join(home, "dotfiles.json");
  writeFileSync(elsewhere, original);
  symlinkSync(elsewhere, join(app, "layouts", "linked.json"));
  setupPanel(home, "install", "linked");
  assert.match(readFileSync(elsewhere, "utf8"), /pi-voice/);
  setupPanel(home, "remove");
  assert.ok(lstatSync(join(app, "layouts", "linked.json")).isSymbolicLink());
  assert.equal(readFileSync(elsewhere, "utf8"), original);

  // Herdr puts its own layouts back at every start.
  writeFileSync(join(app, "layouts", "main.json"), original);
  assert.throws(() => setupPanel(home, "install", "main"), /layout\.clone/);
  assert.throws(() => setupPanel(home, "install", "../mine"), /No layout/);
  assert.throws(() => setupPanel(home, "remove"), /not installed/);
  // A mod of the same name that is not ours stays.
  mkdirSync(mod, { recursive: true });
  assert.throws(() => setupPanel(home, "install", "mine"), /not made by this installer/);
});
