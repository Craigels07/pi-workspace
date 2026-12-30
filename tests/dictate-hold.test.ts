// The rule that tells a held space bar from typing, with recorded and invented timings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hold } from "../extensions/dictate/hold.ts";

type Event = [at: number, input: string];

// Plays the inputs into a box as Pi's editor would, and notes when recording starts and stops.
function play(events: Event[]) {
  const hold = new Hold();
  let box = "";
  const did: string[] = [];
  const settle = () => (box += " ".repeat(hold.owed()));
  const look = (now: number) => {
    if (!hold.lost(now)) return;
    if (did.at(-1)?.startsWith("start")) did.push("stop: no repeat");
    hold.letGo();
    settle();
  };
  for (const [at, input] of events) {
    look(at);
    const what = hold.input(input, at);
    settle();
    if (what === "erase" || what === "start") {
      assert.equal(box.at(-1), " ", "only a space may be removed");
      box = box.slice(0, -1);
    } else if (what !== "swallow") box += input === "\x1b[32;1:2u" ? " " : input.startsWith("\x1b") ? "" : input;
    if (what === "start" || what === "stop") did.push(`${what} ${at}`);
  }
  look(Infinity);
  return { box, did, hold };
}
const press = (from: number, delay: number, every: number, repeats: number, key = " "): Event[] => [
  [from, " "],
  ...Array.from({ length: repeats }, (_, i): Event => [from + delay + i * every, key]),
];
const type = (text: string, every: number, from = 0) => [...text].map((char, i): Event => [from + i * every, char]);

for (const [name, delay, every, at] of [
  ["Herdr on WSLg", 400, 25, 550],
  ["Windows, the usual setting", 500, 33, 698],
  ["X11", 660, 40, 900],
  ["Windows, shortest delay", 250, 33, 448],
  ["Windows, longest delay", 1000, 33, 1198],
] as const) {
  test(`a held space starts recording and leaves no space: ${name}`, () => {
    const { box, did } = play([...type("fix ", 90), ...press(2000, delay, every, 40)]);
    assert.equal(box, "fix ");
    assert.deepEqual(did, [`start ${2000 + at}`, "stop: no repeat"]);
  });
}

test("the space bar's release ends the recording at once", () => {
  for (const release of ["\x1b[32;1:3u", "\x1b[32;129:3u", "\x1b[32;:3u"]) {
    assert.equal(play([...press(0, 400, 25, 20), [885, release]]).did.at(-1), "stop 885");
  }
});

test("repeats that arrive as Kitty codes count", () => {
  assert.deepEqual(play(press(0, 400, 25, 20, "\x1b[32;1:2u")).did, ["start 550", "stop: no repeat"]);
  assert.deepEqual(play(press(0, 400, 25, 20, "\x1b[32;5u")).did, []); // with Ctrl
});

test("other keys being released, the mouse and the terminal's answers do not disturb a hold", () => {
  for (const other of ["\x1b[120;1:3u", "\x1b[1;1:3A", "\x1b[3;1:3~", "\x1b[<35;20;5M", "\x1b[I", "\x1b[?62;22c", "\x1b]11;rgb:0/0/0\x07"]) {
    for (const at of [50, 410, 480, 560, 600]) {
      const events = [...press(0, 400, 25, 20), [at, other] as Event].sort((a, b) => a[0] - b[0]);
      assert.deepEqual(play(events).did, ["start 550", "stop: no repeat"], `${JSON.stringify(other)} at ${at}`);
    }
  }
});

test("a hold is found while Pi is busy and reads the repeats in groups", () => {
  for (const busy of [60, 90, 120, 150]) {
    const late = press(0, 400, 25, 60).map(([at, key]): Event => [at === 0 ? 0 : Math.ceil(at / busy) * busy, key]);
    const { box, did } = play(late);
    assert.equal(box, "");
    assert.equal(did.length, 2, `every ${busy} ms`);
    assert.ok(Number(did[0].slice(6)) < 900, did[0]);
  }
});

test("another key ends the recording and is typed", () => {
  const { box, did } = play([...press(0, 400, 25, 20), [890, "x"]]);
  assert.equal(box, "x");
  assert.deepEqual(did, ["start 550", "stop 890"]);
});

test("typed spaces stay, at every speed", () => {
  for (const text of ["        ", "a b  c   d    e. f  "]) {
    for (const every of [15, 20, 30, 45, 60, 70, 90, 120, 130, 200, 260, 350, 500]) {
      const { box, did } = play(type(text, every));
      assert.equal(box, text, `every ${every} ms`);
      assert.deepEqual(did, []);
    }
  }
});

test("a space, a pause, then two or three quick spaces stay", () => {
  for (const pause of [200, 400, 700, 1100]) {
    for (const spaces of [2, 3]) {
      const { box } = play([[0, "a"], [90, " "], ...type(" ".repeat(spaces), 60, 90 + pause), [2000, "b"]]);
      assert.equal(box, `a${" ".repeat(spaces + 1)}b`);
    }
  }
});

test("a hold let go before recording starts gives every space back", () => {
  for (let repeats = 0; repeats <= 6; repeats++) {
    for (const end of [[], [[600, "x"]], [[560, "\x1b[32;1:3u"], [600, "x"]]] as Event[][]) {
      const { box, did } = play([...press(0, 400, 25, repeats), ...end]);
      assert.equal(box, " ".repeat(repeats + 1) + (end.length ? "x" : ""), `${repeats} repeats`);
      assert.deepEqual(did, []);
    }
  }
});

test("pasted spaces stay, with and without paste marks", () => {
  const spaces = " ".repeat(200);
  assert.equal(play(type(spaces, 0)).box, spaces);
  assert.equal(play([[0, " "], ...type(spaces, 0, 400), [650, " "], [700, " "]]).box, `${spaces}   `);
  const marked = `\x1b[200~a${spaces}\x1b[201~`;
  assert.equal(new Hold().input(marked, 0), "pass");
  assert.equal(play([...press(0, 400, 25, 20), [890, marked]]).did.at(-1), "stop 890");
});

test("a space typed right after letting go is noticed", () => {
  const last = 400 + 19 * 25;
  for (const [after, tapped] of [[60, false], [110, true], [150, true], [210, true]] as const) {
    const { hold } = play([...press(0, 400, 25, 20), [last + after, " "], [last + after + 100, "x"]]);
    assert.equal(hold.tapped, tapped, `${after} ms`);
  }
  assert.equal(play([...press(0, 400, 25, 20), [last + 150, "x"]]).hold.tapped, false);
});

test("pressed again soon after letting go", () => {
  // The new press begins before the old one counts as let go, so its first space is swallowed.
  const { box, did } = play([...type("ok ", 90), ...press(2000, 400, 25, 40), ...press(3475, 400, 25, 40), [6000, "x"]]);
  assert.equal(box, "ok x");
  assert.deepEqual(did, ["start 2550", "stop: no repeat", "start 4000", "stop: no repeat"]);
});

test("nothing may be put into the box while a press is undecided", () => {
  const { hold } = play([]);
  assert.equal(hold.open(0), false);
  const open = press(0, 400, 25, 10).map(([at, key]) => (hold.input(key, at), hold.open(at)));
  assert.deepEqual(open, [true, true, true, true, true, true, true, false, false, false, false]);
  hold.reset();
  hold.input(" ", 5000);
  assert.equal(hold.open(6100), true);
  assert.equal(hold.open(6300), false); // only a typed space
});

test("a million random keys lose nothing but a few false holds", () => {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const events: Event[] = [];
  for (let i = 0, at = 0; i < 1e6; i++) {
    at += 35 + random() ** 3 * 600;
    events.push([at, random() < 0.35 ? " " : "x"]); // far more spaces than in real typing
  }
  const { box, did } = play(events);
  const starts = did.filter((what) => what.startsWith("start")).length;
  assert.ok(starts <= 5, `${starts} false starts`);
  assert.equal(box.replaceAll(" ", "").length, events.filter(([, key]) => key === "x").length);
});
