// Dictation without a microphone or a model: a copy of this workspace whose recorder plays a file or a tone, and whose
// transcriber answers from a file. Both read the test's own home folder. The real microphone is never opened.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { copyWorkspace } from "./workspace.ts";

const root = join(import.meta.dirname, "..", "..");
export { sleep };
const temps: string[] = [];
process.on("exit", () => temps.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const microphone = `
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const read = (name) => readFileSync(join(homedir(), name), "utf8");
export const sampleRate = 16000;
export const microphoneProblem = () => existsSync(join(homedir(), "no-ffmpeg")) ? "Dictation needs ffmpeg. Install it with: sudo apt install ffmpeg" : undefined;
export const recorder = ["/usr/bin/setpriv", "--pdeathsig", "KILL", "/usr/bin/ffmpeg", "-nostdin", "-loglevel", "quiet",
  ...(existsSync(join(homedir(), "mic")) ? JSON.parse(read("mic")) : ["-re", "-f", "lavfi", "-i", "sine=440"]),
  "-metadata", "title=" + homedir(), "-ar", "16000", "-ac", "1", "-flush_packets", "1", "-f", "s16le", "pipe:1"];
`;
// Answers with "said" and the length, or with the lines of the file "words", one for each finished recording.
const transcriber = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const file = (name) => join(homedir(), name);
export async function openTranscriber() {
  appendFileSync(file("loads"), "x");
  if (existsSync(file("broken"))) throw new Error("The speech model is broken. To repair it, run bin/setup-voice in a terminal, outside Pi.");
  if (existsSync(file("crash"))) process.abort();
  return { async transcribe(sound) {
    const slow = existsSync(file("slow")) ? Number(readFileSync(file("slow"), "utf8")) : 5;
    const seconds = (sound.length / 16000).toFixed(1);
    appendFileSync(file("pieces"), seconds + "\\n");
    await new Promise((done) => setTimeout(done, slow));
    return existsSync(file("words")) ? JSON.parse(readFileSync(file("words"), "utf8")) : "said " + seconds + " s";
  } };
}
`;

type Limits = Partial<typeof import("../../extensions/dictate/limits.ts").limits>;

export function dictationWorkspace({ limits = {}, model = "fake" }: { limits?: Limits; model?: "fake" | "real" | "none" } = {}) {
  mkdirSync(join(root, ".test-workspaces"), { recursive: true });
  const workspace = copyWorkspace(mkdtempSync(join(root, ".test-workspaces", "dictation-")));
  const own = (name: string) => join(workspace, "extensions", "dictate", name);
  writeFileSync(own("microphone.ts"), microphone);
  if (Object.keys(limits).length > 0) writeFileSync(own("limits.ts"), `${readFileSync(own("limits.ts"), "utf8")}\nObject.assign(limits, ${JSON.stringify(limits)});\n`);
  if (model === "fake") {
    writeFileSync(own("transcriber.ts"), transcriber);
    writeFileSync(own("model.ts"), readFileSync(own("model.ts"), "utf8").replace("export function modelProblem(): string | undefined {", "$& return;"));
  } else if (model === "real") {
    mkdirSync(join(workspace, "dictation"));
    symlinkSync(join(root, "dictation", "model"), join(workspace, "dictation", "model"));
  }
  temps.push(workspace);
  return workspace;
}

export function newHome(files: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), "dictation-home-"));
  // Node may live below the real home; see sandbox.test.ts.
  const [top] = relative(homedir(), process.execPath).split("/");
  if (top !== "..") symlinkSync(join(homedir(), top), join(home, top));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), text);
  temps.push(home);
  return home;
}

// The helpers and recorders that run for this home or workspace.
export function running(mark: string): string[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
      const home = readFileSync(`/proc/${pid}/environ`, "utf8").includes(`HOME=${mark}\0`);
      return /helper\.ts|ffmpeg/.test(command) && !/^\S*(script|sh|bash) /.test(command) && (home || command.includes(mark)) ? [`${pid} ${command}`] : [];
    } catch {
      return []; // gone, or not ours
    }
  });
}

export async function until<T>(find: () => T, what: string, timeoutMs = 15_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(10)) {
    const found = find();
    if (found) return found as NonNullable<T>;
  }
  throw new Error(`${what} did not happen within ${timeoutMs} ms`);
}
