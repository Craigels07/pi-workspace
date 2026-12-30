// The files of the speech model, which bin/setup-voice downloads.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const workspace = join(import.meta.dirname, "..", "..");
export const dictationFolder = join(workspace, "dictation"); // not in Git
const folder = join(dictationFolder, "model");
export const modelFile = (name: string) => join(folder, name);
const setup = `${join(workspace, "bin", "setup-voice")} in a terminal, outside Pi.`;
export const broken = `The speech model is broken. To repair it, run ${setup}`;

const files = readFileSync(join(import.meta.dirname, "model.sha256"), "utf8")
  .trim()
  .split("\n")
  .map((line) => line.split(/\s+/));

export function modelProblem(): string | undefined {
  if (files.some(([, name]) => !existsSync(modelFile(name)))) return `Dictation needs its speech model. Run ${setup}`;
}

// A broken file could crash the program that reads it, or give wrong words.
export async function checkModel(): Promise<void> {
  await Promise.all(
    files.map(async ([sum, name]) => {
      const hash = createHash("sha256");
      await pipeline(createReadStream(modelFile(name), { highWaterMark: 1 << 20 }), hash);
      if (hash.digest("hex") !== sum) throw new Error(broken);
    }),
  );
}
