import assert from "node:assert/strict";
import { test } from "node:test";
import { cursorAt, plainText, spacesAround } from "../extensions/dictate/text.ts";

test("transcribed text becomes one plain line", () => {
  assert.equal(plainText(" Fix the test.\r\nThen\tstop. "), "Fix the test. Then stop.");
  assert.equal(plainText("a\x1b[13ub\x03c\x7f\u009bd\u2028e\u202ef\u200b"), "a [13ub c d e f");
  assert.equal(plainText("/new"), "/new");
  assert.equal(plainText("\n \x00"), "");
});

test("finds the cursor, and adds the spaces that are missing", () => {
  // "|" is the cursor.
  const cases = [["|", "X"], ["fix|", "fix X"], ["fix |", "fix X"], ["(|", "(X"], ["a|b", "a X b"], ["|b", "X b"], ["a\n|", "a\nX"], ["a|, b", "a X, b"], ["|(b)", "X (b)"], ["a|\"b\"", "a X \"b\""]];
  for (const [place, wanted] of cases) {
    const text = place.replace("|", "");
    const cursor = cursorAt(text, place.replace("|", " "));
    const [before, after] = spacesAround(text, cursor, false);
    assert.equal(text.slice(0, cursor) + before + "X" + after + text.slice(cursor), wanted, place);
  }
  // Beside a space in a line, it cannot be told from "a |b", so there may be one too many. Words never join.
  assert.deepEqual(spacesAround("a b", cursorAt("a b", "a  b"), false), [" ", " "]);
  assert.deepEqual(spacesAround("a b", 2, true), ["", " "]);
});
