// Questions to Git about the project. Git reads the project's settings, which can name programs, so it runs in
// the sandbox, through the shell that check-gate also uses.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { openSandboxShell } from "../check-gate/sandbox-shell.ts";
import { shown } from "./apply.mjs";
import type { LeftOut } from "./copies.ts";

// Even there, no program of the project starts. `git status` and `git diff` would start its filters, also those
// of its submodules, so with any of them nothing is looked at.
const refuse = `
git config --get-regexp '^filter\\..*\\.(clean|smudge|process)$' >/dev/null && { echo 'the project uses Git filters'; exit 1; }
files="$(git ls-tree -r --full-tree HEAD 2>/dev/null)" || { echo 'there is no Git commit'; exit 1; }
grep -q ^160000 <<<"$files" && { echo 'the project has submodules'; exit 1; }
git() { command git --no-optional-locks -c core.fsmonitor=false "$@"; }
`;

// Prints the commit, and fails if there are uncommitted changes.
export const lookScript = `${refuse}
found="$(git status --porcelain --ignore-submodules=dirty)" && [ -z "$found" ] && git rev-parse HEAD`;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

// Prints what a command gives as packed text, because the shell passes on nothing else unchanged. If it fails,
// its error messages come last, after a mark.
const packed = `
packed() {
  local errors
  exec 3>&1
  errors="$( { set -o pipefail; "$@" | gzip -c | base64 >&3; } 2>&1 )" || { printf '\\n!%s\\n' "$errors"; exit 1; }
}`;

// Only names, so that no secret file is opened: the commit where this branch left `base`, whether all changes came
// after the commit `start`, each changed file after a letter for what happened to it, and after an empty name the
// new files that Git does not track. A file may be listed although it is the same.
const listScript = (base: string, start: string) => `${refuse}${packed}
base="$(git rev-parse --verify --quiet --end-of-options ${quote(`${base}^{commit}`)})" && from="$(git merge-base "$base" HEAD)" || { echo 'the base is not a commit this branch comes from'; exit 1; }
list() {
  printf '%s\\0' "$from"
  git merge-base --is-ancestor ${quote(start)} "$from" 2>/dev/null && printf 'new\\0' || printf 'old\\0'
  git diff-index --name-status --no-renames --relative --ignore-submodules=all -z "$from" -- || exit 1
  printf '\\0'
  git ls-files -z --others --exclude-standard
}
packed list`;

const encoded = (names: string[]) => Buffer.from(names.map((name) => `${name}\0`).join(""), "latin1").toString("base64");
const diffScript = (from: string, tracked: string[], fresh: string[], options: string) => `${refuse}${packed}
mapfile -d '' -t tracked < <(base64 -d <<<'${encoded(tracked)}')
mapfile -d '' -t fresh < <(base64 -d <<<'${encoded(fresh)}')
options=(--no-color --no-ext-diff --no-textconv --no-renames ${options})
diffs() {
  if [ "\${#tracked[@]}" -gt 0 ]; then
    git --literal-pathspecs diff "\${options[@]}" --relative --ignore-submodules=all ${from} -- "\${tracked[@]}" || exit 1
  fi
  for file in "\${fresh[@]}"; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    git diff "\${options[@]}" --no-index -- /dev/null "$file"
    [ $? -le 1 ] || exit 1
  done
}
packed diffs`;

const timeoutMs = 60_000;
const maxBytes = 50 * 1024 * 1024;
const maxNames = 40_000; // characters in one command, which Linux limits to 128 KB

type Diff = { diff: Buffer; old: boolean; leftOut: LeftOut[]; short: boolean };

// All changes since `base` left this branch, with uncommitted and new files, but without those that `why` gives a
// reason for. `diff` is empty if nothing changed. Throws with the reason if there can be none.
export async function readDiff(cwd: string, base: string, start: string, why: (path: string) => string | undefined, signal: AbortSignal): Promise<Diff> {
  const shell = openSandboxShell(cwd);
  async function run(script: string): Promise<Buffer> {
    const { output, exitCode, timedOut, file } = await shell.run(script, { timeoutMs, signal });
    if (timedOut) throw new Error("it takes too long");
    if (exitCode !== 0) throw new Error(output.slice(output.lastIndexOf("\n!") + 1).replace(/^!/, "").trim().slice(0, 300) || "Git failed");
    return gunzipSync(Buffer.from(file ? readFileSync(file, "utf8") : output, "base64"), { maxOutputLength: maxBytes });
  }
  try {
    const [from, age, ...rest] = (await run(listScript(base, start))).toString("latin1").split("\0");
    const end = rest.indexOf("");
    const deleted = new Set<string>();
    const tracked = rest.slice(0, end).filter((_, index) => index % 2 === 1);
    tracked.forEach((name, index) => rest[2 * index] === "D" && deleted.add(name));
    const fresh = rest.slice(end + 1).filter((name) => name && !name.endsWith("/"));

    const leftOut: LeftOut[] = [];
    const wanted = (name: string) => {
      const reason = why(name);
      if (reason) leftOut.push({ path: name, reason });
      return !reason;
    };
    let [changes, added] = [tracked, fresh].map((names) => names.filter(wanted));
    // Git takes the name of a file also for a folder, if one has replaced it.
    const above = changes.filter((name) => leftOut.some(({ path }) => path.startsWith(`${name}/`)));
    changes = changes.filter((name) => !above.includes(name));
    leftOut.push(...above.map((path) => ({ path, reason: "now a folder that holds such files" })));
    // A deleted file may live on under a secret name, so then only the names of deleted files are shown.
    const short = leftOut.some(({ path }) => !deleted.has(path)) && changes.some((name) => deleted.has(name));

    const parts: Buffer[] = [];
    let batch = { tracked: [] as string[], fresh: [] as string[], length: 0 };
    const flush = async () => {
      if (batch.length > 0) parts.push(await run(diffScript(from, batch.tracked, batch.fresh, short ? "--irreversible-delete" : "")));
      if (parts.reduce((sum, { length }) => sum + length, 0) > maxBytes) throw new Error("it is too large");
      batch = { tracked: [], fresh: [], length: 0 };
    };
    for (const [kind, names] of [["tracked", changes], ["fresh", added]] as const) {
      for (const name of names) {
        if (batch.length + name.length > maxNames) await flush();
        batch[kind].push(name);
        batch.length += name.length + 1;
      }
    }
    await flush();
    return { diff: Buffer.concat(parts), old: age !== "new", short, leftOut: leftOut.map(({ path, reason }) => ({ path: shown(path), reason })) };
  } finally {
    await shell.close();
  }
}
