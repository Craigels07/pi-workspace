// An allowed path means the place it was when it was allowed. Without this, a command could replace an allowed folder
// with a link, and so open what the link leads to. The real place of each allowed path is kept in the workspace, from
// the first time it is seen or from the owner's answer. If the path leads elsewhere later, it is no longer allowed.
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownOutput, realPath, startOf } from "./file-policy.ts";

export type Moved = { path: string; was?: string; now?: string };

const fileFor = (workspace: string, path: string) =>
  join(realPath(workspace), "sandbox-projects", "places", createHash("sha256").update(path).digest("hex"));

// The first one stays, also if several Pi sessions write at once, unless the owner decided anew.
function keep(workspace: string, path: string, place: string, anew: boolean) {
  const file = fileFor(workspace, path);
  const made = `${file}.${randomUUID()}`;
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(made, place, { mode: 0o600 });
  try {
    if (anew) renameSync(made, file);
    else linkSync(made, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(made, { force: true });
  }
}

// Nothing if that cannot be told, for example for links in a circle.
function leadsTo(path: string): string | undefined {
  try {
    return realPath(path);
  } catch {
    return undefined;
  }
}

function placeOf(workspace: string, path: string, now: string): string {
  const file = fileFor(workspace, path);
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // The place itself could be replaced too.
  for (const one of new Set([path, now])) keep(workspace, one, now, false);
  return readFileSync(file, "utf8");
}

// The rules that still lead where they did, and those that do not. The project itself is always meant as it is, and so
// is the folder for output that Pi made for this session.
export function samePlaces(workspace: string, rules: string[], cwd: string): { rules: string[]; moved: Moved[] } {
  const moved = new Map<string, Moved>();
  const own = [cwd, ...ownOutput()];
  const same = rules.filter((rule) => {
    const path = startOf(rule, cwd);
    if (own.includes(path) || moved.has(path)) return own.includes(path);
    const now = leadsTo(path);
    const was = now && placeOf(workspace, path, now);
    if (!now || was !== now) moved.set(path, { path, was, now });
    return now !== undefined && was === now;
  });
  return { rules: same, moved: [...moved.values()] };
}

// For the owner's answer. `asked` is the real path that the question named: only that one counts, even if a command
// has replaced it since. If the owner typed another path, it is the place this one leads to now.
export function allowPlace(workspace: string, rule: string, asked: string, cwd: string): string {
  const path = startOf(rule, cwd);
  const place = path === asked ? asked : realPath(path);
  for (const one of new Set([path, place])) keep(workspace, one, place, true);
  return rule;
}
