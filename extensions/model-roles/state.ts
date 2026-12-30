// Which models are resting after a failure. One small file in the workspace, shared by all its Pi
// processes. It holds model names and times only.
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

const restMs = 10 * 60_000;
const maxBytes = 50_000;

// The system keeps short appends whole, so processes need no lock.
export function rest(file: string, model: string, now = Date.now()): void {
  try {
    // The first line break ends a line that another process did not finish.
    appendFileSync(file, `\n${JSON.stringify({ model, until: now + restMs })}\n`, { mode: 0o600 });
    if (statSync(file).size > maxBytes) shrink(file, now);
  } catch {
    // Without the file, other processes find out for themselves.
  }
}

// A line that another process adds meanwhile can get lost. That costs it one failed request.
function shrink(file: string, now: number): void {
  const lines = [...resting(file, now)].map(([model, until]) => JSON.stringify({ model, until }));
  const copy = `${file}.${process.pid}`;
  writeFileSync(copy, `${lines.join("\n")}\n`, { mode: 0o600 });
  renameSync(copy, file);
}

// The resting models, and until when.
export function resting(file: string, now = Date.now()): Map<string, number> {
  const found = new Map<string, number>();
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // Nothing has failed yet.
  }
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const { model, until } = JSON.parse(line);
      // Ignore a time further away than any rest: the clock was changed.
      if (typeof model === "string" && until > now && until <= now + restMs) found.set(model, until);
    } catch {
      // Not a whole line.
    }
  }
  return found;
}
