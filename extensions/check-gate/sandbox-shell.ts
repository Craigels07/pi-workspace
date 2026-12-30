// Runs commands in the sandbox for code that is not one of Pi's tools. An extension cannot call the
// guarded shell tool, so this starts another guarded Pi and gives it "!" commands over RPC. They pass
// the same sandbox and the same check as the owner's own "!" commands, or they are refused.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { savedPermissionsFlag } from "../safety/file-policy.ts";
import { suspicious } from "../safety/shell-guard.ts";

// `file` holds all of a long output, whose end is in `output`.
export type ShellResult = { output: string; exitCode?: number; timedOut: boolean; file?: string };
export type SandboxShell = {
  // When Pi has started. Rejects if it does not start in time. The time limit of a command begins only after this.
  ready: Promise<void>;
  // One command at a time. Rejects if the command could not run, and at once when aborted. Close it then.
  run(command: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<ShellResult>;
  hasEnded(): boolean;
  close(): Promise<void>;
};

// Without a model, tools, project settings or saved session, but with the permissions that the owner saved for the
// project. Never with --unsafe.
const flags = [
  ...["--mode", "rpc", "--no-session", "--no-approve", "--offline", "--no-mcp", "--no-tools"],
  ...["--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes"],
  `--${savedPermissionsFlag}`,
];
const refused = 97; // extensions/safety uses this exit code, and a command may use it too
const stopMs = 5_000;
// Pi starts in about a second, but on a busy computer it can take several.
export const startMs = 15_000;

export function openSandboxShell(cwd: string): SandboxShell {
  const child = spawn(join(getAgentDir(), "bin", "pi-next"), flags, {
    cwd,
    // The launcher shortened the PATH and kept the owner's here. It does the same again.
    env: { ...process.env, PATH: process.env.PI_WORKSPACE_PATH ?? process.env.PATH },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let waiting: { id: string; resolve(reply: any): void; reject(error: Error): void } | undefined;
  let commands = 0;
  let errors = "";
  let ended: Error | undefined;
  let started = () => {};

  const ending = new Promise<void>((resolve) => {
    const end = (reason: string) => {
      ended ??= new Error(reason);
      waiting?.reject(ended);
      resolve();
    };
    child.once("error", (error) => end(error.message));
    child.once("close", () => end(`the sandboxed shell stopped. ${withoutModels(errors)}`.trim()));
  });
  child.stdin.on("error", () => {}); // It has stopped, which "close" reports.
  child.stderr.setEncoding("utf8").on("data", (text) => (errors = (errors + text).slice(-10_000)));

  // One JSON message per line. Not node:readline, which also splits at other characters.
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // Not from Pi's protocol.
      }
      // Nobody can answer a question here, so it is refused.
      if (message.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(message.method)) {
        send({ type: "extension_ui_response", id: message.id, cancelled: true });
      } else if (message.type === "response" && message.id === "start") {
        started();
      } else if (waiting && message.type === "response" && message.id === waiting.id) {
        waiting.resolve(message);
      }
    }
  });

  // Once it has ended, its number can belong to another process.
  const killChild = () => {
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
  };

  // Its first answer shows that it has started.
  const ready = new Promise<void>((resolve, reject) => {
    const slow = setTimeout(() => {
      ended ??= new Error(`the sandboxed shell did not start within ${startMs / 1000} seconds`);
      reject(ended);
      killChild();
    }, startMs);
    started = () => (clearTimeout(slow), resolve());
    void ending.then(() => (clearTimeout(slow), reject(ended)));
  });
  ready.catch(() => {}); // Also without a command.
  send({ id: "start", type: "get_state" });

  async function run(command: string, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<ShellResult> {
    if (ended) throw ended;
    await beforeAbort(ready, signal);
    let timedOut = false;
    let giveUp: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      send({ type: "abort_bash" });
      giveUp = setTimeout(killChild, stopMs);
    }, timeoutMs);
    let aborted: (() => void) | undefined;
    try {
      const reply = await new Promise<any>((resolve, reject) => {
        aborted = () => {
          send({ type: "abort_bash" });
          reject(signal!.reason);
        };
        signal?.addEventListener("abort", aborted, { once: true });
        waiting = { id: `${++commands}`, resolve, reject };
        send({ id: waiting.id, type: "bash", command });
      });
      if (!reply.success) throw new Error(reply.error);
      return { output: reply.data.output, exitCode: reply.data.exitCode, timedOut, file: reply.data.fullOutputPath };
    } finally {
      waiting = undefined;
      clearTimeout(timer);
      clearTimeout(giveUp);
      if (aborted) signal?.removeEventListener("abort", aborted);
    }
  }

  return {
    ready,
    async run(command, options) {
      const result = await run(command, options);
      if (result.exitCode !== refused) return result;
      // Our own refusal, or the command's exit code? Every command is refused, or none.
      const probe = await run("true", { ...options, timeoutMs: stopMs });
      if (probe.exitCode === refused) throw new Error(probe.output.trim());
      return result;
    },
    hasEnded: () => ended !== undefined,
    async close() {
      if (!ended) send({ type: "abort_bash" });
      child.stdin.end();
      const kill = setTimeout(killChild, stopMs);
      await ending;
      clearTimeout(kill);
      // It may have ended in the middle of a command. This takes away the empty .pi folder that the command had, and
      // keeps what is found, for the next command to report.
      await suspicious(cwd, getAgentDir()).catch(() => {});
    },
  };
}

async function beforeAbort(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) return work;
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Pi says at its start that no model is signed in or fits, with three lines of help. This one needs none.
function withoutModels(errors: string): string {
  const aboutModels = /No models (available|match pattern)|^\s+\/.*\/(providers|models)\.md$/;
  return stripVTControlCharacters(errors).split("\n").filter((line) => !aboutModels.test(line)).join("\n").trim().slice(-1_000);
}

// Pi cleans up when it is asked to stop. If it hangs, what it started has to be ended too: the sandbox's
// network helper, and a command that is still running.
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  let children = "";
  try {
    process.kill(pid, "SIGSTOP"); // So that it starts nothing more.
    children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  for (const child of children.split(" ").filter(Boolean)) killTree(Number(child));
}
