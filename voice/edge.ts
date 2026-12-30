// The call window: Microsoft Edge on Windows with a profile of its own, started from WSL.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";

export const EDGE = [
  "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((path) => existsSync(path));

export function openEdge(url: string): void {
  if (!EDGE) throw new Error("Microsoft Edge was not found. The live call needs Pi in WSL, and Edge on Windows.");
  const appData = execFileSync("/mnt/c/Windows/System32/cmd.exe", ["/c", "echo %LOCALAPPDATA%"], { cwd: "/mnt/c", encoding: "utf8" }).trim();
  spawn(
    EDGE,
    [
      `--app=${url}`,
      `--user-data-dir=${appData}\\pi-workspace-voice\\edge-profile`,
      "--window-size=900,700",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      // Keep sending while the window is covered.
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
    ],
    { cwd: "/mnt/c", stdio: "ignore", detached: true },
  )
    .on("error", () => {}) // the bridge ends when no window reports to it
    .unref();
}
