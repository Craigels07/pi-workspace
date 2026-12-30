// Where subagents work and leave their reports. It is outside every project and below the home folder,
// which sandbox.json hides from commands and file tools. So no subagent and no other session can read it.
//
//   ~/.local/state/pi-workspace/subagents/<session>/
//     made-by-pi-workspace   only folders that hold this file are ever deleted
//     reports/3.md, 3.patch  the only part the main session may read
//     work/3/                the private copy, temporary files and permissions, gone when the job ends
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const mark = "made-by-pi-workspace";
const keepMs = 7 * 24 * 60 * 60_000;

export const runsFolder = () => join(homedir(), ".local", "state", "pi-workspace", "subagents");

export type SessionFolder = { path: string; reports: string; work: string };

// Creates nothing.
export function sessionFolder(session: string): SessionFolder {
  const name = /^[\w-]{1,100}$/.test(session) ? session : createHash("sha256").update(session).digest("hex");
  const path = join(runsFolder(), name);
  return { path, reports: join(path, "reports"), work: join(path, "work") };
}

function makePrivate(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid!()) throw new Error(`${path} must be a folder of your own, not a link.`);
  chmodSync(path, 0o700);
}

// A number that no job of this session had before, also before a reload or in another Pi.
export function nextNumber({ path, reports, work }: SessionFolder): string {
  for (const folder of [runsFolder(), path, reports, work]) makePrivate(folder);
  writeFileSync(join(path, mark), "");
  for (let number = 1; ; number++) {
    if (existsSync(join(reports, `${number}.md`))) continue;
    try {
      mkdirSync(join(work, String(number)), { mode: 0o700 });
      return String(number);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function deleteOldSessions(own: SessionFolder, now = Date.now()) {
  const root = runsFolder();
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(root)) {
    const { path, reports, work } = sessionFolder(name);
    if (path === own.path || path !== join(root, name) || !lstatSync(path).isDirectory() || !existsSync(join(path, mark))) continue;
    const times = [path, reports, work].map((folder) => lstatSync(folder, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    if (now - Math.max(...times) < keepMs) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Tried again at the next start.
    }
  }
}

// Its programs may have left folders that even their owner cannot empty.
export function removeWork(folder: string) {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    spawnSync("/usr/bin/find", [folder, "-type", "d", "!", "-perm", "-700", "-exec", "/bin/chmod", "u+rwx", "{}", ";"], { stdio: "ignore" });
    rmSync(folder, { recursive: true, force: true });
  }
}

// Outlives us, and deletes the private copies if this Pi is killed. Its input closes when we die. By then the
// helper beside each subagent (child.ts) is ending its processes, which takes a moment.
const script = `folders=()
while read -r folder; do folders+=("$folder"); done
left() { for folder in "\${folders[@]}"; do [ -e "$folder" ] && return; done; return 1; }
left || exit 0
sleep 3
for ((round = 0; round < 10; round++)); do
  if left; then
    find "\${folders[@]}" -type d ! -perm -700 -exec chmod u+rwx {} \\; 2>/dev/null
    rm -rf -- "\${folders[@]}" 2>/dev/null
  fi
  sleep 1
done`;

export function startCleaner(): (folder: string) => void {
  const cleaner = spawn("/bin/bash", ["-c", script], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  cleaner.on("error", () => {}); // Then only the deletion of old folders is left.
  cleaner.stdin.on("error", () => {});
  cleaner.unref();
  (cleaner.stdin as unknown as { unref?(): void }).unref?.();
  return (folder) => void cleaner.stdin.write(`${folder}\n`);
}
