// /voice: hold the space bar and talk; the words go into the input box. Only the keyboard of an open terminal
// session can start a recording. helper.ts records and transcribes.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { dictating, questionOpen } from "../questions/ask.ts";
import type { FromHelper, ToHelper } from "./helper.ts";
import { Hold, isSpaceRelease, isTyped } from "./hold.ts";
import { limits } from "./limits.ts";
import { microphoneProblem } from "./microphone.ts";
import { dictationFolder, modelProblem } from "./model.ts";
import { cursorAt, plainText, spacesAround } from "./text.ts";

const remembered = join(dictationFolder, "on"); // this file exists while dictation is turned on

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_RUN) return;
  let ctx: ExtensionContext;
  let on = false;
  let closed = false;
  let helper: ChildProcess | undefined;
  let id = 0; // of the newest recording
  let cancelled = -1;
  let phase: "off" | "recording" | "writing" = "off";
  const hold = new Hold();

  const show = (line?: string) => {
    // The end of a long line is what was said last.
    const room = (process.stdout.columns || 80) - 4;
    ctx.ui.setWidget("dictation", line ? [line.length > room ? `…${line.slice(-room)}` : line] : undefined, { placement: "belowEditor" });
  };
  const tell = (what: ToHelper["do"], about = id) => helper?.stdin!.write(`${JSON.stringify({ do: what, id: about } satisfies ToHelper)}\n`);

  // ---- The helper ----

  function startHelper(): void {
    const names = ["HOME", "PATH", "LANG", "PULSE_SERVER", "XDG_RUNTIME_DIR"]; // no keys
    const env = Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "helper.ts")], {
      cwd: "/", env, stdio: ["pipe", "pipe", "ignore"],
    });
    helper = child;
    child.stdin.on("error", () => {});
    const gone = () => {
      if (helper !== child) return;
      helper = undefined;
      if (phase !== "off") finish("Dictation stopped unexpectedly. Hold the space bar to try again.");
    };
    child.on("error", gone).on("close", gone);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (helper !== child) return;
      let message: FromHelper;
      try {
        message = JSON.parse(line);
      } catch {
        return; // printed by the speech library
      }
      receive(message);
    });
  }

  function receive(message: FromHelper): void {
    if (closed || message.id === cancelled) return;
    if ("final" in message) {
      const text = plainText(message.final);
      if (text) {
        texts.push(text);
        dictating();
      }
      // The next recording may already be under way.
      if (message.id === id) finish(message.note);
      else if (message.note) ctx.ui.notify(message.note, "info");
      insert();
    } else if (message.id === id && phase === "recording") {
      if ("on" in message) show(message.on ? "● listening…" : "○ no sound yet. Is the microphone muted?");
      else if (message.text) show(`● ${plainText(message.text)}`);
    }
  }

  // ---- One recording ----

  // The input box as the last press found it. known: nothing has moved the cursor since words went in. exact: the cursor
  // is not just somewhere in a row of spaces.
  let box = { text: "", cursor: 0, known: false, exact: false };
  function begin(): void {
    phase = "recording";
    id++;
    typedSince = sending = false;
    typedAt = -Infinity;
    show("○ opening the microphone…");
    if (!helper) startHelper();
    tell("start");
    const mine = id;
    pi.events.emit("live-call:ask", (runs: boolean) => {
      if (runs && mine === id) cancel("The live call is using the microphone. End it with /live off first.");
    });
  }
  function end(): void {
    if (phase !== "recording") return;
    phase = "writing";
    writingSince = performance.now();
    show("… writing");
    tell("stop");
  }
  function cancel(note: string): void {
    if (phase === "off") return;
    tell("cancel");
    cancelled = id;
    finish(note);
  }
  function finish(note?: string): void {
    phase = "off";
    show();
    if (note) ctx.ui.notify(note, "info");
  }
  pi.events.on("live-call", (call) => {
    if (!(call as { on?: boolean })?.on || phase !== "recording") return;
    end();
    ctx.ui.notify("A live call has started, so dictation stopped.", "info");
  });

  // ---- Into the input box ----

  const texts: string[] = [];
  let typedAt = -Infinity;
  let typedSince = false; // the owner has typed since letting go
  let before = ""; // the text in the box before the last typed key
  let tap = false; // a space was typed so soon after letting go that it was swallowed
  let sending = false; // Enter was pressed, so the words go in as soon as they are there
  let waiting: NodeJS.Timeout | undefined;

  // Where the cursor stands, if that is known. exact: also in a row of spaces.
  function place(text: string): { cursor: number; exact: boolean } | undefined {
    if (text === box.text && !typedSince) return { cursor: box.cursor, exact: box.exact };
    // Behind what the last key has added.
    const added = text.length - before.length;
    const cursor = cursorAt(before, text) + added;
    if (added > 0 && text.slice(cursor) === before.slice(cursor - added)) return { cursor, exact: true };
  }

  // Never while the owner types or is inside a word, or while a press is not decided yet: that press removes its own spaces.
  function insert(): void {
    clearTimeout(waiting);
    if (closed || texts.length === 0) return;
    // The sandbox's question puts the old text back into the box when it closes.
    if (questionOpen()) {
      if (phase === "off") show(`… ${texts.join(" ")} (goes in after the question)`);
      waiting = setTimeout(insert, 40);
      return;
    }
    const now = performance.now();
    const current = ctx.ui.getEditorText();
    const at = place(current);
    const inWord = typedSince && current !== "" && !(at && /\s/.test(current[at.cursor - 1]));
    if (!sending && (hold.open(now) || now - typedAt < limits.quietMs || inWord)) {
      if (phase === "off") show(`… ${texts.join(" ")}${inWord ? " (goes in after your next space)" : ""}`);
      waiting = setTimeout(insert, 40);
      return;
    }
    const around = at ? spacesAround(current, at.cursor, at.exact) : current ? [" ", " "] : ["", ""];
    if (tap) around[1] = " ";
    tap = sending = false;
    const text = around.join(texts.splice(0).join(" "));
    // Pi shows a longer piece as "[paste #1]". Pasting never sends.
    for (const part of text.match(/.{1,900}(?= |$)|.{1,900}/g)!) ctx.ui.pasteToEditor(part);
    box = { text: ctx.ui.getEditorText(), cursor: (at?.cursor ?? current.length) + text.length, known: at?.exact ?? false, exact: at?.exact ?? false };
    if (phase === "off") show();
  }

  // Enter right after talking must not send the prompt without the words.
  let writingSince = 0;
  function wordsMissing(question: boolean): boolean {
    // Not for ever: the helper may hang. Words that wait for a question must not keep Enter from it.
    return phase === "recording" || (texts.length > 0 && !question) || (phase === "writing" && performance.now() - writingSince < limits.enterMs);
  }
  function sends(data: string): boolean {
    const bindings = getKeybindings() as { matches(data: string, action: string): boolean };
    return bindings.matches(data, "tui.input.submit") || bindings.matches(data, "app.message.followUp");
  }

  // ---- Keys ----

  let watch: NodeJS.Timeout | undefined; // while a hold is on
  // Pi itself may have been busy, so look again after it has read the waiting keys.
  function look(): void {
    if (!hold.lost(performance.now())) {
      if (phase === "recording") tell("held");
      return;
    }
    setTimeout(() => {
      if (closed || !hold.lost(performance.now())) return;
      hold.letGo();
      released();
    }, 30);
  }
  function released(): void {
    if (closed) return;
    clearInterval(watch);
    watch = undefined;
    tap = phase === "recording" && hold.tapped;
    const owed = hold.owed();
    if (owed > 0) {
      ctx.ui.pasteToEditor(" ".repeat(owed));
      show();
    }
    end();
  }

  let expected: number | undefined; // its length, while a hold removes its spaces
  const consume = { consume: true };
  function keys(data: string): { consume?: boolean; data?: string } | undefined {
    if (!on || closed) return;
    // "\x1b ": Esc, with a repeat of the space bar right behind it. The key is still down, so its repeats stay swallowed.
    if (phase !== "off" && isTyped(data) && (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "\x1b ")) {
      cancel("Dictation cancelled.");
      return consume;
    }
    const now = performance.now();
    const question = questionOpen();
    if (question && phase === "off" && !watch) return hold.reset(); // the key is for the question
    if (isTyped(data) && sends(data) && wordsMissing(question)) {
      if (question) dictating();
      hold.input(data, now); // it ends the hold, like any other key
      released();
      sending = true;
      insert();
      if (phase === "writing") show("… writing. Press Enter again when the words are there.");
      return consume;
    }
    let text = ctx.ui.getEditorText();
    const what = hold.input(data, now);
    if (what === "swallow") {
      dictating();
      return consume;
    }
    if (what === "erase" || what === "start") {
      // The spaces must have gone into the input box, and not into a dialog or a list.
      if (text.length !== (expected ?? before.length + 1)) return notInBox();
      expected = text.length - 1;
      watch ??= setInterval(look, 40);
      if (what === "erase") show("○ keep holding…");
      else {
        expected = undefined;
        box.text = text.slice(0, box.cursor) + text.slice(box.cursor + 1); // as it is without the last space
        begin();
      }
      return { data: "\x7f" };
    }
    const spaceReleased = isSpaceRelease(data);
    if (!spaceReleased && !isTyped(data)) return;
    expected = undefined;
    // Without a release event, letting go is noticed late, and that saves the end of the last word.
    if (what === "stop" && spaceReleased) setTimeout(released, 150);
    else if (watch) released();
    if (spaceReleased) return;
    if (tap) {
      ctx.ui.pasteToEditor(" ");
      text = ctx.ui.getEditorText();
      tap = false;
    }
    if (hold.spaces === 0) box.known = false; // another key
    if (hold.spaces === 2 && !box.known) {
      box.cursor = cursorAt(before, text);
      box.exact = before[box.cursor - 1] !== " ";
    }
    before = text;
    typedAt = now;
    typedSince = true;
    sending = false;
  }
  function notInBox(): void {
    hold.reset();
    // What was removed before the dialog opened. The last two are not: this space goes on, and nothing was removed for it.
    const owed = hold.owed() - 2;
    if (owed > 0) ctx.ui.pasteToEditor(" ".repeat(owed));
    expected = undefined;
    clearInterval(watch);
    watch = undefined;
    show();
  }

  // ---- On and off ----

  function turn(to: boolean): void {
    on = to;
    hold.reset();
    ctx.ui.setStatus("dictation", on ? "hold space to talk" : undefined);
    if (on) return;
    cancel("Dictation cancelled.");
    helper?.kill();
    helper = undefined;
  }

  pi.registerCommand("voice", {
    description: "Dictation: hold the space bar and talk, and the words go into the input box. /voice off turns it off",
    async handler(args, commandCtx) {
      if (commandCtx.mode !== "tui") {
        if (commandCtx.hasUI) commandCtx.ui.notify("Dictation works only in Pi's own terminal window.", "error");
        else console.error("voice: dictation works only in Pi's own terminal window.");
        return;
      }
      ctx = commandCtx;
      const wanted = args.trim();
      if (wanted !== "" && wanted !== "off") return ctx.ui.notify("Use /voice to turn dictation on or off, and /voice off to turn it off.", "error");
      const to = wanted === "" && !on;
      const problem = to && (modelProblem() ?? microphoneProblem());
      if (problem) return ctx.ui.notify(problem, "error");
      turn(to);
      if (to) {
        // Ready for the first words. Later it is loaded when it is needed.
        startHelper();
        tell("load", 0);
      }
      let note = to ? "Dictation is on. Hold the space bar and talk; let go, and the words are in the input box." : "Dictation is off.";
      try {
        if (to) {
          mkdirSync(dictationFolder, { recursive: true });
          writeFileSync(remembered, "");
        } else rmSync(remembered, { force: true });
      } catch {
        note += " This could not be saved for the next session.";
      }
      ctx.ui.notify(note, "info");
    },
  });

  pi.on("session_start", (_event, now) => {
    ctx = now;
    if (ctx.mode !== "tui") return;
    ctx.ui.onTerminalInput(keys);
    if (!existsSync(remembered)) return;
    const problem = modelProblem() ?? microphoneProblem();
    if (problem) ctx.ui.notify(problem, "info");
    else turn(true);
  });
  pi.on("session_shutdown", () => {
    closed = true;
    phase = "off";
    clearInterval(watch);
    clearTimeout(waiting);
    helper?.kill(); // it ends its recording too
  });
}
