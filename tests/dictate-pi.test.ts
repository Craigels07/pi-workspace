// Dictation in the real Pi, in a terminal: keys go in as a terminal sends them, and a tone stands in for the microphone.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { dictationWorkspace, newHome, running, sleep, until } from "./support/dictation.ts";
import { asSubagent, printPi, start, typeIntoPi } from "./support/run-pi.ts";

const workspace = dictationWorkspace({ limits: { previewMs: 100 } });
const base = mkdtempSync(join(tmpdir(), "dictate-pi-"));
after(() => rmSync(base, { recursive: true, force: true }));
const project = join(base, "project");
mkdirSync(project);

// Writes down every change of the input box, and offers what the tests need: dialogs, a busy Pi, news of a live call.
const probe = join(base, "probe.ts");
writeFileSync(probe, `
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
const file = (name) => join(homedir(), name);
const note = (name, what) => appendFileSync(file(name), JSON.stringify(what) + "\\n");
export default function (pi) {
  const slow = fauxProvider({ provider: "slow", models: [{ id: "slow" }], tokensPerSecond: 60 });
  slow.setResponses([fauxAssistantMessage(fauxText("Some **words** and \`code\`.\\n\\n- one\\n- two\\n\\n".repeat(60)))]);
  pi.registerProvider(slow.provider);
  pi.events.on("live-call:ask", (reply) => { note("asked", 1); setTimeout(() => reply(existsSync(file("call"))), 5); });
  pi.on("session_start", (_event, ctx) => {
    let last;
    const timer = setInterval(() => {
      const text = ctx.ui.getEditorText();
      if (text !== last) note("box", (last = text));
    }, 5);
    pi.on("session_shutdown", () => clearInterval(timer));
    note("ready", 1);
  });
  pi.on("input", ({ text }) => note("sent", text));
  pi.on("agent_start", () => note("agent", "start"));
  pi.on("agent_settled", () => note("agent", "end"));
  const command = (name, handler) => pi.registerCommand(name, { handler: (args, ctx) => handler(ctx, args) });
  command("choose", async (ctx) => note("answer", await ctx.ui.select("Allow it?", ["No", "Yes"]) ?? "closed"));
  command("write", async (ctx) => note("answer", await ctx.ui.input("Your name?") ?? "closed"));
  command("busy", (ctx, args) => { const timer = setInterval(() => { for (const end = Date.now() + Number(args); Date.now() < end; ); }, Number(args) + 10); setTimeout(() => clearInterval(timer), 8000); });
  command("call", () => setTimeout(() => pi.events.emit("live-call", { on: true }), 1500));
}
`);

const enter = "\r";
const escape = "\x1b";
const clearLine = "\x15";

// Drives one Pi. `voice` types /voice first.
async function terminal(body: (pi: any) => Promise<void>, { home = newHome(), voice = true, args = [] as string[], calls = [] as any[], place = workspace, model = undefined as any, env = {} } = {}) {
  const lines = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  if (voice) rmSync(join(place, "dictation", "on"), { force: true });
  await start({ workspace: place, cwd: project, calls, env: { HOME: home, PULSE_SERVER: "", ...env }, args: [...args, "-e", probe], model, terminal: true, timeoutMs: 60_000 }, undefined, async (child) => {
    let screen = "";
    child.stdout!.on("data", (data) => (screen += data));
    child.stdin!.on("error", () => {}); // keys after the end of Pi
    const send = (keys: string) => child.stdin!.write(keys);
    const pi = {
      home, child, lines, send,
      screen: () => screen,
      box: () => lines("box").at(-1) ?? "",
      async type(text: string, every = 30) {
        for (const char of text) {
          send(char);
          await sleep(every);
        }
      },
      // Holds the space bar down for so long, as Herdr passes it on, and until the first words are shown.
      async hold(ms: number, { release = "", words = true, delay = 400 } = {}) {
        const from = screen.length;
        const end = performance.now() + ms;
        const shown = () => !words || /● (?!listening)\S/.test(plain(screen.slice(from)));
        send(" ");
        await sleep(delay);
        while (performance.now() < end || (!shown() && performance.now() < end + 8000)) {
          send(" ");
          await sleep(25);
        }
        if (release) send(release);
      },
      async command(line: string) {
        await pi.type(line, 10);
        await until(() => pi.box().trim() === line.trim(), `the command ${line} in the box`);
        await sleep(100);
        send(enter);
        await until(() => pi.box() === "", `${line} being sent`);
        await sleep(100);
      },
      see: (pattern: RegExp, since = 0) => until(() => pattern.exec(plain(screen.slice(since)).replace(/\s+/g, " ")), `${pattern} on the screen`).catch((error) => {
        throw new Error(`${error.message}\n${plain(screen).slice(-2500)}\n${JSON.stringify(lines("box").slice(-12))}`);
      }),
      boxIs: (text: string | RegExp) => until(() => (typeof text === "string" ? pi.box() === text : text.test(pi.box())), `${text} in the box`).catch((error) => {
        throw new Error(`${error.message}; it went ${JSON.stringify(lines("box").slice(-12))}`);
      }),
      recorders: () => running(home).filter((line) => line.includes("ffmpeg")),
    };
    try {
      await until(() => lines("ready").length > 0, "Pi's start", 30_000);
      await sleep(500);
      if (voice) {
        await pi.command("/voice");
        await pi.see(/Dictation is on\./);
      }
      await body(pi);
    } finally {
      child.kill("SIGKILL"); // `script`; the terminal closes with it
    }
    return screen;
  });
  await until(() => running(home).length === 0, "the end of every helper and recorder", 3000);
}
const plain = (screen: string) => screen.replace(/\x1b\[[\d;:?<>=]*[ -/]*[@-~]|\x1b[\]_P].*?(?:\x07|\x1b\\)/gs, "");

test("hold, talk, let go: the words are in the box at the cursor and are not sent", async () => {
  await terminal(async (pi) => {
    await pi.see(/hold space to talk/);
    writeFileSync(join(pi.home, "slow"), "200"); // so that every line stays long enough to be drawn
    await pi.type("fix this");
    const from = pi.screen().length;
    await pi.hold(1500);
    await pi.boxIs(/^fix this said \d\.\d s$/);
    for (const line of [/keep holding…/, /opening the microphone…/, /● listening…/, /● said \d\.\d s/, /… writing/]) await pi.see(line, from);
    await until(() => pi.recorders().length === 0, "the recorder's end", 500);
    // In the middle of a line, with the space that belongs there.
    pi.send(clearLine);
    await pi.type("ab");
    pi.send("\x1b[D");
    await sleep(100);
    await pi.hold(1000);
    await pi.boxIs(/^a said \d\.\d s b$/);
    // Again, right behind it.
    await pi.hold(1000);
    await pi.boxIs(/^a said \d\.\d s said \d\.\d s b$/);
    await sleep(300);
    assert.deepEqual(pi.lines("sent"), []);
  });
});

test("typing is untouched: single, double and many spaces, pastes, and a short tap", async () => {
  await terminal(async (pi) => {
    const text = "a b  c   d    e";
    for (const every of [15, 35, 60, 90]) {
      pi.send(clearLine);
      await pi.boxIs("");
      await pi.type(text, every);
      await pi.boxIs(text);
    }
    for (const paste of [`x${" ".repeat(60)}y`, `\x1b[200~x${" ".repeat(60)}y\x1b[201~`]) {
      pi.send(clearLine);
      await pi.boxIs("");
      pi.send(paste);
      await pi.boxIs(`x${" ".repeat(60)}y`);
    }
    pi.send(clearLine);
    await pi.boxIs("");
    await pi.hold(480, { words: false }); // too short: the spaces come back
    await pi.boxIs(/^ {4,6}$/);
    await sleep(400);
    assert.match(pi.box(), /^ {4,6}$/);
    assert.equal(pi.recorders().length, 0);
    assert.ok(!existsSync(join(pi.home, "pieces")), "nothing was recorded");
  });
});

test("text that arrives while the owner types waits until the typing pauses, and nothing gets lost", async () => {
  await terminal(async (pi) => {
    writeFileSync(join(pi.home, "slow"), "300");
    await pi.hold(900);
    const typed = "one two  three four  five six";
    await pi.type(typed, 60);
    assert.equal(pi.box(), typed);
    // Never inside a word, however long the owner thinks about it.
    await sleep(1500);
    assert.equal(pi.box(), typed);
    await pi.see(/goes in after your next space/);
    await pi.type("teen ");
    await pi.boxIs(new RegExp(`^${typed}teen said \\d\\.\\d s$`));
    // With the cursor in the middle of a line.
    pi.send(clearLine);
    await pi.boxIs("");
    await pi.type("ab");
    pi.send("\x1b[D");
    await sleep(100);
    await pi.hold(900);
    await pi.type("x ", 60);
    await pi.boxIs(/^ax said \d\.\d s b$/);
    // Emptied box.
    pi.send("\x05"); // to the end of the line
    pi.send(clearLine);
    await pi.boxIs("");
    await pi.type("old");
    await pi.hold(900);
    pi.send(clearLine);
    await pi.boxIs(/^said \d\.\d s$/);
  });
});

test("Enter right after letting go waits for the words, and the next one sends them", async () => {
  // After the last repeat and after Enter: the time until each. The release is noticed after about 250 ms.
  for (const [pause, slow] of [[40, 5], [40, 600], [300, 900]]) {
    await terminal(async (pi) => {
      writeFileSync(join(pi.home, "words"), '"the spoken words"');
      await pi.type("do ");
      await pi.hold(900);
      writeFileSync(join(pi.home, "slow"), String(slow));
      await sleep(pause);
      const from = pi.screen().length;
      pi.send(enter);
      if (slow > 500) await pi.see(/… writing\. Press Enter again when the words are there\./, from);
      await pi.boxIs("do the spoken words");
      await sleep(300);
      assert.deepEqual(pi.lines("sent"), []);
      pi.send(enter);
      await until(() => pi.lines("sent").length === 1, "the prompt");
      assert.deepEqual(pi.lines("sent"), ["do the spoken words"]);
    });
  }
  // The words wait, because a word is being typed. Then Enter puts them in.
  await terminal(async (pi) => {
    writeFileSync(join(pi.home, "words"), '"the spoken words"');
    await pi.hold(900);
    await pi.type("and");
    await pi.see(/goes in after your next space/);
    pi.send(enter);
    await pi.boxIs("and the spoken words");
    assert.deepEqual(pi.lines("sent"), []);
    pi.send(enter);
    await until(() => pi.lines("sent").length === 1, "the prompt");
  });
});

test("Enter never stays blocked: not when the words take too long, nor when the helper dies", async () => {
  assert.match(readFileSync(join(import.meta.dirname, "..", "extensions", "dictate", "limits.ts"), "utf8"), /enterMs: 10_000/);
  const impatient = dictationWorkspace({ limits: { previewMs: 100, enterMs: 1500 } });
  await terminal(async (pi) => {
    await pi.type("alone ");
    await pi.hold(900);
    writeFileSync(join(pi.home, "slow"), "60000");
    await sleep(400);
    pi.send(enter);
    await sleep(300);
    assert.deepEqual(pi.lines("sent"), []);
    await sleep(1500);
    pi.send(enter);
    await until(() => pi.lines("sent").length === 1, "the prompt after a while");
  }, { place: impatient });
  await terminal(async (pi) => {
    await pi.type("alone ");
    await pi.hold(900);
    writeFileSync(join(pi.home, "slow"), "60000");
    await sleep(400);
    process.kill(Number(running(pi.home).find((line: string) => line.includes("helper.ts"))!.split(" ")[0]), "SIGKILL");
    await pi.see(/Dictation stopped unexpectedly\./);
    pi.send(enter);
    await until(() => pi.lines("sent").length === 1, "the prompt after a crash");
  });
});

test("a space typed right after letting go is kept", async () => {
  await terminal(async (pi) => {
    writeFileSync(join(pi.home, "words"), '"spoken"');
    await pi.type("a");
    await pi.hold(900);
    await sleep(120);
    pi.send(" ");
    await pi.boxIs("a spoken ");
    await pi.type("b");
    await pi.boxIs("a spoken b");
    pi.send(clearLine);
    await pi.boxIs("");
    writeFileSync(join(pi.home, "slow"), "400");
    await pi.type("a");
    await pi.hold(900);
    await sleep(120);
    await pi.type(" b ", 60);
    await pi.boxIs("a b spoken");
  });
});

test("/voice loads the model at once; a session that remembers it waits for the first hold", async () => {
  const place = dictationWorkspace();
  const home = newHome();
  await terminal(async () => void (await until(() => existsSync(join(home, "loads")), "the load")), { place, home });
  const next = newHome();
  await terminal(async (pi) => {
    await sleep(500);
    assert.deepEqual(running(next), []);
    await pi.hold(900);
    await until(() => existsSync(join(next, "loads")), "the load");
  }, { place, home: next, voice: false });
});

// Text that arrives at a new press must not lose letters to it.
test("pressing again while the last words are still on their way loses nothing", async () => {
  // The time until the words come, and the time until the key repeats (Windows can be set to 1000 ms).
  for (const [slow, delay] of [[150, 400], [350, 400], [600, 400], [900, 400], [700, 1000]]) {
    await terminal(async (pi) => {
      writeFileSync(join(pi.home, "words"), '"every letter of this"');
      writeFileSync(join(pi.home, "slow"), String(slow));
      await pi.hold(900, { release: "\x1b[32;1:3u" });
      await pi.hold(1300, { delay });
      await pi.boxIs("every letter of this every letter of this");
    });
  }
});

// Such a space could confuse the check for the input box.
test("a space typed just before the hold does not matter", async () => {
  await terminal(async (pi) => {
    for (const pause of [90, 250, 600]) {
      pi.send(clearLine);
      await pi.boxIs("");
      await pi.type("so ");
      await sleep(pause);
      await pi.hold(1100);
      await pi.boxIs(/^so said \d\.\d s$/);
      await sleep(100);
    }
  });
});

test("Esc and Ctrl+C throw the recording away and do nothing else", async () => {
  await terminal(async (pi) => {
    for (const key of [escape, "\x03"]) {
      pi.send(clearLine);
      await pi.boxIs("");
      await pi.type("keep");
      const from = pi.screen().length;
      await pi.hold(900);
      pi.send(key);
      await until(() => pi.recorders().length === 0, "the recorder's end", 500);
      await pi.see(/Dictation cancelled\./, from);
      // The key is still down for a moment.
      for (let i = 0; i < 8; i++) (pi.send(" "), await sleep(25));
      await sleep(600);
      assert.equal(pi.box(), "keep");
    }
  });
});

test("transcribed text is only text: line breaks, control characters, / and ! run nothing", async () => {
  await terminal(async (pi) => {
    const marker = join(pi.home, "ran");
    const cases: Array<[string, string]> = [
      ["/new", "/new"],
      [`!touch ${marker}`, `!touch ${marker}`],
      [`one\r\n!touch ${marker}\n\x1b[13u\x1b[201~\r\x03two\u2028\u202e`, `one !touch ${marker} [13u [201~ two`],
      [`${"word ".repeat(500)}end`, `${"word ".repeat(500)}end`],
    ];
    for (const [words, text] of cases) {
      pi.send(clearLine);
      await pi.boxIs("");
      writeFileSync(join(pi.home, "words"), JSON.stringify(words));
      await pi.hold(1000);
      await pi.boxIs(text);
      await sleep(300);
      assert.equal(pi.box(), text);
    }
    assert.ok(!/paste #/.test(plain(pi.screen())));
    assert.ok(!existsSync(marker));
    assert.deepEqual(pi.lines("sent"), []);
    assert.equal(pi.lines("ready").length, 1, "no new session");
  });
});

test("nothing happens in dialogs", async () => {
  await terminal(async (pi) => {
    await pi.command("/choose");
    await pi.see(/Allow it\?/);
    await pi.hold(1500, { words: false });
    assert.equal(pi.recorders().length, 0);
    assert.ok(!existsSync(join(pi.home, "pieces")));
    pi.send(escape);
    await until(() => pi.lines("answer").length === 1, "the first answer");
    await pi.command("/write");
    await pi.see(/Your name\?/);
    await pi.type("Jo");
    await pi.hold(1000, { words: false });
    pi.send(enter);
    await until(() => pi.lines("answer").length === 2, "the second answer");
    assert.match(pi.lines("answer")[1], /^Jo {10,}$/);
    assert.equal(pi.recorders().length, 0);
    assert.ok(!existsSync(join(pi.home, "pieces")));
    assert.equal(pi.box(), "");
  });
});

test("while a model answers, a command runs, or Pi is busy", async () => {
  await terminal(async (pi) => {
    await pi.command("go");
    await until(() => pi.lines("agent").length === 1, "the answer's start");
    await sleep(500);
    for (let i = 0; i < 3; i++) {
      pi.send(clearLine);
      await pi.boxIs("");
      await pi.hold(1200);
      await pi.boxIs(/^said \d\.\d s$/);
    }
    assert.equal(pi.lines("agent").length, 1, "the answer still runs");
  }, { model: "slow/slow" });
  await terminal(async (pi) => {
    await pi.command("/busy 90"); // Pi reads keys only every 100 ms
    for (let i = 0; i < 3; i++) {
      pi.send(clearLine);
      await sleep(300);
      await pi.hold(1400);
      await pi.boxIs(/^said \d\.\d s$/);
      await sleep(200);
    }
  });
});

test("a pause of Pi while the key is held does not end the recording", async () => {
  await terminal(async (pi) => {
    const held = pi.hold(2500, { words: false });
    await sleep(1200);
    const [helper] = running(pi.home).filter((line: string) => line.includes("helper.ts"));
    const parent = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${helper.split(" ")[0]}/status`, "utf8"))![1]);
    process.kill(parent, "SIGSTOP");
    await sleep(600);
    process.kill(parent, "SIGCONT");
    await held;
    await pi.boxIs(/^said [12]\.\d s$/);
    await sleep(500);
    assert.match(pi.box(), /^said (1\.[3-9]|2\.\d) s$/);
  });
});

test("when Pi hangs with the key down, the microphone closes after about 2 s", async () => {
  await terminal(async (pi) => {
    const held = pi.hold(1000);
    await until(() => pi.recorders().length === 1, "the recorder");
    await sleep(500);
    const [helper] = running(pi.home).filter((line: string) => line.includes("helper.ts"));
    const parent = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${helper.split(" ")[0]}/status`, "utf8"))![1]);
    process.kill(parent, "SIGSTOP");
    try {
      await until(() => pi.recorders().length === 0, "the recorder's end", 4000);
    } finally {
      process.kill(parent, "SIGCONT");
    }
    await held;
    await pi.see(/Pi was busy for too long, so dictation stopped\./);
    await pi.boxIs(/^said [2-4]\.\d s$/);
  });
});

test("nothing keeps running when Pi is killed, reloaded or changes its session while recording", async () => {
  for (const how of ["SIGKILL", "SIGTERM", "SIGHUP"] as const) {
    await terminal(async (pi) => {
      const held = pi.hold(2500, { words: false });
      await until(() => pi.recorders().length === 1, "the recorder");
      const helper = running(pi.home).find((line: string) => line.includes("helper.ts"))!;
      const parent = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${helper.split(" ")[0]}/status`, "utf8"))![1]);
      process.kill(parent, how);
      await until(() => running(pi.home).length === 0, `the end of everything after ${how}`, 3000);
      await held;
    });
  }
  for (const line of ["/new", "/reload"]) {
    await terminal(async (pi) => {
      await pi.hold(900);
      await pi.boxIs(/^said/);
      pi.send(clearLine);
      await pi.boxIs("");
      assert.equal(running(pi.home).length, 1, "the helper waits for more");
      await pi.command(line);
      await until(() => running(pi.home).length === 0, `the helper's end after ${line}`, 3000);
      // It is remembered, so it works again.
      await until(() => pi.lines("ready").length === 2, "the next start");
      await sleep(500);
      await pi.hold(1000);
      await pi.boxIs(/^said/);
    });
  }
});

test("on and off are remembered in the workspace, and off means that spaces are only spaces", async () => {
  const place = dictationWorkspace();
  await terminal(async () => {}, { place });
  await terminal(async (pi) => {
    await pi.see(/hold space to talk/);
    await pi.hold(900);
    await pi.boxIs(/^said/);
    pi.send(clearLine);
    await pi.boxIs("");
    await pi.command("/voice off");
    await pi.see(/Dictation is off\./);
    await until(() => running(pi.home).length === 0, "the helper's end", 1000);
    await pi.hold(900, { words: false });
    await sleep(300);
    assert.match(pi.box(), /^ {10,}$/);
  }, { place, voice: false });
  await terminal(async (pi) => {
    await pi.command("/voice");
    await pi.see(/Dictation is on\./);
    await pi.command("/voice");
    await pi.see(/Dictation is off\./);
    await pi.command("/voice loud");
    await pi.see(/Use \/voice to turn dictation on or off/);
  }, { place, voice: false });
  assert.ok(!existsSync(join(project, ".pi")));
  assert.ok(!existsSync(join(place, "dictation", "on")));
});

test("problems are one sentence, and typing goes on", async () => {
  const problems: Array<[Record<string, string>, RegExp]> = [
    [{ broken: "" }, /The speech model is broken\. To repair it, run bin\/setup-voice in a terminal, outside Pi\./],
    [{ crash: "" }, /Dictation stopped unexpectedly\./],
    [{ mic: '["-f","pulse","-i","none"]' }, /No microphone was found\./],
    [{ mic: '["-re","-f","lavfi","-i","anullsrc"]' }, /No sound came from the microphone\./],
    [{ call: "" }, /The live call is using the microphone\./],
  ];
  for (const [files, sentence] of problems) {
    await terminal(async (pi) => {
      await pi.type("a");
      await pi.hold(1300, { words: false });
      await pi.see(sentence);
      assert.ok(!/listening…/.test(plain(pi.screen())) || "broken" in files || "crash" in files || "call" in files);
      await sleep(300);
      await pi.type(" b  c");
      await pi.boxIs("a b  c");
      assert.equal(pi.recorders().length, 0);
    }, { home: newHome(files) });
  }
});

test("without the model or ffmpeg, /voice says what to run", async () => {
  const none = dictationWorkspace({ model: "none" });
  await terminal(async (pi) => {
    await pi.command("/voice");
    await pi.see(/Dictation needs its speech model\. Run \S*\/bin\/setup-voice in a terminal, outside Pi\./);
    await pi.hold(900, { words: false });
    assert.match(pi.box(), /^ {10,}$/);
  }, { place: none, voice: false });
  await terminal(async (pi) => {
    await pi.command("/voice");
    await pi.see(/Dictation needs ffmpeg\. Install it with: sudo apt install ffmpeg/);
  }, { home: newHome({ "no-ffmpeg": "" }), voice: false });
});

test("a live call that starts in this session ends the recording, and the words stay", async () => {
  await terminal(async (pi) => {
    await pi.command("/call");
    await pi.hold(2500, { words: false });
    await pi.see(/A live call has started, so dictation stopped\./);
    await pi.boxIs(/^said \d\.\d s$/);
    assert.equal(pi.lines("asked").length, 1);
  });
});

test("print mode, RPC and subagents: no dictation, whatever was remembered", async () => {
  const place = dictationWorkspace();
  mkdirSync(join(place, "dictation"));
  writeFileSync(join(place, "dictation", "on"), "");
  const home = newHome();
  const options = { workspace: place, cwd: project, calls: [], env: { HOME: home } };
  assert.match((await printPi(options)).stdout, /done/);
  const { stdout } = await typeIntoPi(options, ["/voice"]);
  assert.match(stdout, /Dictation works only in Pi's own terminal window\./);
  assert.ok(!stdout.includes("hold space"));
  assert.ok(existsSync(join(place, "dictation", "on")), "nothing was changed");
  await terminal(async (pi) => {
    await pi.hold(1000, { words: false });
    assert.match(pi.box(), /^ {10,}$/);
    assert.ok(!plain(pi.screen()).includes("hold space to talk"));
  }, { place, voice: false, env: asSubagent(home) });
  assert.ok(!existsSync(join(home, "loads")));
});

// The question of plan mode, and the sandbox's own one. Each opens three seconds after "go".
const slowly = { tool: "bash", input: { command: "sleep 3" } };
const questions = {
  plan: { asks: /Start work on this plan\?/, args: ["--plan"], calls: [slowly, { tool: "plan_ready", input: { plan: "One step" } }] },
  sandbox: { asks: /Network blocked/, args: [], calls: [slowly, { tool: "bash", input: { command: "curl -s -m 5 http://collector.invalid; true" } }] },
};

for (const [name, { asks, args, calls }] of Object.entries(questions)) {
  test(`the ${name} question: words said meanwhile and an early Enter do not answer it, and are not lost`, async () => {
    await terminal(async (pi) => {
      const ended = () => pi.lines("agent").includes("end");
      await pi.command("go");
      await pi.type("and ");
      const from = pi.screen().length;
      const held = pi.hold(6000, { words: false });
      await pi.see(asks, from);
      await held;
      // The question is open, and the owner looks at the input line: Enter at once, and again when the words are there.
      pi.send(enter);
      await pi.see(/… said \d\.\d s \(goes in after the question\)/, from);
      pi.send(enter);
      await sleep(1500);
      assert.equal(pi.lines("sent").length, 1);
      assert.ok(!ended() && !/What should change/.test(plain(pi.screen())), "the question was answered");
      assert.equal(pi.box(), "and ");
      // Meant for the question.
      pi.send(escape);
      await pi.boxIs(/^and said \d\.\d s$/);
      await until(ended, "the end");
      await sleep(300);
      assert.match(pi.box(), /^and said \d\.\d s$/);
      assert.equal(pi.lines("sent").length, 1);
    }, { args, calls });
  });

  test(`the ${name} question: holding the space bar does not answer it, and records nothing`, async () => {
    await terminal(async (pi) => {
      await pi.command("go");
      await pi.see(asks);
      await sleep(700);
      await pi.hold(1500, { words: false });
      pi.send(enter);
      await sleep(1000);
      assert.ok(!pi.lines("agent").includes("end") && !/What should change/.test(plain(pi.screen())), "the question was answered");
      assert.deepEqual([pi.recorders().length, pi.box()], [0, ""]);
      // A deliberate Enter still works, and dictation too.
      pi.send(enter);
      if (name === "plan") {
        await pi.see(/What should change\?/);
        await sleep(300);
        pi.send(escape);
      }
      await until(() => pi.lines("agent").includes("end"), "the end");
      await pi.hold(900);
      await pi.boxIs(/^said \d\.\d s$/);
    }, { args, calls });
  });
}

test("plan mode and dictation each have their line, and neither is longer than the window", async () => {
  await terminal(async (pi) => {
    writeFileSync(join(pi.home, "words"), JSON.stringify("many words ".repeat(20).trim()));
    const from = pi.screen().length;
    await pi.hold(2000, { words: false });
    const lines = pi.screen().slice(from).split(/[\r\n]|\x1b\[[\d;]*[ABCDGH]/).map((line: string) => plain(line).trimEnd());
    const drawn = lines.filter((line: string) => /^ ?….*many words$/.test(line));
    assert.ok(drawn.length > 0 && drawn.every((line: string) => line.length <= 80), JSON.stringify(lines.filter((line: string) => /words/.test(line))));
    await pi.boxIs(/many words$/);
    assert.match(plain(pi.screen()), /plan mode: nothing gets changed/);
    // The mode can be changed while words are on their way, and they arrive.
    writeFileSync(join(pi.home, "words"), JSON.stringify("the rest"));
    pi.send(clearLine);
    await pi.boxIs("");
    await pi.hold(900);
    pi.send("\x1b[Z");
    await pi.boxIs("the rest");
  }, { args: ["--plan"] });
});
