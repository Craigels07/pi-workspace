// Other Git repositories one level below the folder where Pi starts. git-risks.ts watches the settings of the project's
// own repository, its submodules and its worktrees, and not those of these.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { realPath } from "./file-policy.ts";
import { inspectGit } from "./git-risks.ts";

// The folder that a worktree's or submodule's .git file names, or the .git folder itself.
function gitFolder(folder: string): string {
  const git = join(folder, ".git");
  if (!lstatSync(git).isFile()) return git;
  return realPath(resolve(folder, readFileSync(git, "utf8").replace(/^gitdir: /, "").trimEnd()));
}

export function innerRepositories(cwd: string): string[] {
  const root = realPath(cwd);
  const names = readdirSync(root, { withFileTypes: true })
    .filter((item) => item.isDirectory() && lstatSync(join(root, item.name, ".git"), { throwIfNoEntry: false }))
    .map((item) => item.name)
    .sort();
  if (names.length === 0) return [];
  // Each risk, harmless or not, names the submodule or worktree that was looked at.
  const watched = new Set([...inspectGit([root]).risks.keys()].map((key) => key.split("\0")[0]));
  return names.filter((name) => {
    try {
      return !watched.has(join(root, name)) && !watched.has(gitFolder(join(root, name)));
    } catch {
      return true;
    }
  });
}
