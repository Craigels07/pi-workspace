// Runs a command on the host, with the owner's environment and without a terminal.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { keyNames } from "../safety/shell-check.ts";

// gh needs one of these if the owner is signed in that way.
const kept = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
// Set by bin/pi-next, Pi or extensions/safety.
const forPi = /^(PI_.*|AI_AGENT|TMPDIR)$/;
// GnuPG's helper would open the terminal named here, which is Pi's, and take the owner's keys. Without it, it fails at once.
const terminal = "GPG_TTY";

// The PATH stays the one that bin/pi-next made for Pi, without folders where a sandboxed command could put a
// program with the name of another, such as git.
function environment(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([name]) => kept.includes(name) || !(name === terminal || keyNames.test(name) || forPi.test(name)));
  // Fail instead of asking.
  return { ...Object.fromEntries(own), GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never" };
}

// Ends the process group $1 when its input closes: when we close it, or when Pi ends, however that happens.
const ender = `read -r
kill -TERM -- "-$1" || exit 0
for ((i = 0; i < 20; i++)); do sleep 0.1; kill -0 -- "-$1" || exit 0; done
kill -KILL -- "-$1"`;
const endedMs = 3_000; // longer than that takes

export const exec: BashOperations["exec"] = (command, cwd, { onData, signal, timeout }) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Detached: a process group of its own, and no terminal that it could read from.
    const child = spawn("/bin/bash", ["-c", command], { cwd, env: environment(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.once("error", reject);
    if (!child.pid) return;
    const watcher = spawn("/bin/bash", ["-c", ender, "ender", `${child.pid}`], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, detached: true, stdio: ["pipe", "ignore", "ignore"] });

    let stopped: Error | undefined;
    const stop = (why: string) => {
      stopped ??= new Error(why); // Pi's shell tool knows these words
      watcher.stdin.end();
    };
    const aborted = () => stop("aborted");
    const timer = setTimeout(() => stop(`timeout:${timeout}`), timeout! * 1000);
    signal?.addEventListener("abort", aborted, { once: true });
    watcher.stdin.on("error", () => {});
    watcher.once("error", (error) => {
      stopped ??= error;
      process.kill(-child.pid!, "SIGKILL");
    });

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => {
      watcher.stdin.end(); // what it left in the background ends too
      // A program that left the group can keep the output open.
      setTimeout(() => [child.stdout, child.stderr].forEach((stream) => stream.destroy()), endedMs).unref();
    });
    child.once("close", (code, name) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (stopped) reject(stopped);
      else resolve({ exitCode: code ?? 128 + constants.signals[name!] });
    });
  });
