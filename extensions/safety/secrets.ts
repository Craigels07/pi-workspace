// Finds the secret files in all folders of the project. The sandbox can only hide a file whose path it knows.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inside, realPath, type Secrets } from "./file-policy.ts";
import { gitCall } from "./git-risks.ts";
import { isSearched, isSecret } from "./secret-names.ts";

export const lookSeconds = 5;
const slowMs = 50; // looking takes longer than this on a Windows drive
const largest = 1024 * 1024;

type Look = { turn: number; result: Promise<Secrets>; done?: { secrets: Secrets; at: number; tookMs: number } };
// `turn` counts the commands that have ended. Only a look that began after the last one can know what it made.
type State = { turn: number; running?: Look; last?: Look };
// Each extension has its own copy of this file, so what they share is kept here.
const states: Map<string, State> = ((globalThis as any)[Symbol.for("pi-workspace.secrets")] ??= new Map());

function stateOf(cwd: string): State {
  if (!states.has(cwd)) states.set(cwd, { turn: 0 });
  return states.get(cwd)!;
}

// Folder by folder from the top, several at once: on a Windows drive each one takes about 2 ms.
async function find(cwd: string, end: number): Promise<{ files: string[]; complete: boolean }> {
  const files = new Set<string>();
  let level = [""];
  while (level.length > 0) {
    const next: string[] = [];
    await Promise.all(level.map(async (folder) => {
      if (Date.now() > end) return void next.push(folder);
      for (const one of await readdir(join(cwd, folder), { withFileTypes: true }).catch(() => [])) {
        const path = folder ? `${folder}/${one.name}` : one.name;
        if (one.isDirectory()) {
          if (isSearched(path.split("/"))) next.push(path);
        } else if (isSecret(path) && one.isFile()) files.add(join(cwd, path));
        else if (isSecret(path) && one.isSymbolicLink()) {
          // What it leads to is hidden, in the project. Elsewhere, the other rules decide.
          const place = realTarget(join(cwd, path));
          if (place && inside(cwd, place)) files.add(place);
        }
      }
    }));
    if (Date.now() > end && next.length > 0) return { files: [...files], complete: false };
    level = next;
  }
  return { files: [...files], complete: true };
}

function realTarget(path: string): string | undefined {
  try {
    const place = realPath(path);
    return lstatSync(place).isFile() ? place : undefined;
  } catch {
    return undefined;
  }
}

// Of these files, those whose exact content is in Git's index. Any command can read it there, so hiding them protects
// nothing, and it would keep `git add -A`, `git commit -a` and `git stash` from working.
async function contentInGit(cwd: string, files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const [args, options] = gitCall(["-C", cwd, "ls-files", "-s", "-z", "--", ...files.slice(0, 2_000).map((file) => relative(cwd, file))]);
  const list = await new Promise<string>((done) => execFile("git", args, { ...options, timeout: 3_000 }, (error, out) => done(error ? "" : String(out))));
  const known = list.split("\0").slice(0, -1).map((line) => ({ file: join(cwd, line.slice(line.indexOf("\t") + 1)), id: line.split(" ")[1] }));
  const same = await Promise.all(known.map(async ({ file, id }) => {
    try {
      if ((await stat(file)).size > largest) return false;
      const data = await readFile(file);
      const name = (bytes: Buffer) => createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      // Git may have changed the line endings.
      return name(data) === id || name(Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === id;
    } catch {
      return false;
    }
  }));
  return known.filter((_, i) => same[i]).map(({ file }) => file);
}

function start(cwd: string, state: State): Look {
  const begun = Date.now();
  const look: Look = { turn: state.turn, result: undefined as any };
  look.result = (async () => {
    const { files, complete } = await find(cwd, begun + lookSeconds * 1000);
    const inGit = await contentInGit(cwd, files);
    const secrets = { files: files.filter((file) => !inGit.includes(file)), inGit, complete };
    look.done = { secrets, at: begun, tookMs: Date.now() - begun };
    if (!state.last || state.last.done!.at <= begun) state.last = look;
    if (state.running === look) state.running = undefined;
    return secrets;
  })();
  return (state.running = look);
}

// A new look for each command and search. If that is slow, one from after the last command is used, and the new one
// goes on for the next time.
export async function secretsIn(folder: string): Promise<Secrets> {
  const cwd = realPath(folder);
  const state = stateOf(cwd);
  const last = state.last?.turn === state.turn ? state.last.done! : undefined;
  if (last && last.tookMs > slowMs && Date.now() - last.at < 2_000) return last.secrets;
  const look = state.running?.turn === state.turn ? state.running : start(cwd, state);
  if (last) await Promise.race([look.result, sleep(slowMs)]);
  return look.done?.secrets ?? last?.secrets ?? look.result;
}

// A command has ended, and may have made files.
export function commandEnded(folder: string) {
  const cwd = realPath(folder);
  const state = stateOf(cwd);
  state.turn++;
  if ((state.last?.done!.tookMs ?? 0) > slowMs) start(cwd, state); // while the model thinks
}
