// Run this repository's Pi with a scripted model, and return what each tool call gave back.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseSignIn, sharedWorkspace } from "./workspace.ts";

const scriptedModel = join(import.meta.dirname, "scripted-model.ts");

type Options = {
  workspace?: string; // a copy of this repository without a sign-in; one is made if left out
  cwd: string;
  calls: Array<{ tool: string; input: object } | { say: string }>;
  env?: Record<string, string>;
  args?: string[];
  timeoutMs?: number;
  session?: boolean; // keep a session file, in the workspace
  model?: string | null; // instead of the scripted model; null leaves the choice to Pi
  react?: (event: any) => object | undefined; // RPC mode: a request to send when this event arrives
};
type Result = { tool: string; text: string; isError: boolean };

export async function runPi(options: Options) {
  const { stdout, stderr, code } = await start({ ...options, args: [...(options.args ?? []), "--mode", "json"] }, "go");
  const results = toolResults(stdout);
  if (code !== 0 || results.length !== options.calls.length) {
    throw new Error(`Pi exited with ${code} after ${results.length} of ${options.calls.length} calls\n${stderr}\n${stdout}`);
  }
  return { results, stderr, stdout };
}

// Print mode, as in `pi -p`: only the model's last answer reaches stdout.
export function printPi(options: Options) {
  return start({ ...options, args: [...(options.args ?? []), "-p"] }, "go");
}

// RPC mode: type each line as the owner would. "!command" runs a shell command, "/name" an
// extension's command, and anything else starts the scripted model. A yes-or-no question gets
// `answer`, and a list of choices the one with that text.
export async function typeIntoPi(options: Options, lines: string[], answer: boolean | string = false) {
  const shell: Array<{ output: string; exitCode: number }> = [];
  const { stdout, stderr } = await start({ ...options, args: [...(options.args ?? []), "--mode", "rpc"] }, undefined, async (child) => {
    const events = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    let seen = "";
    const until = async (done: (event: any) => boolean) => {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        seen += `${next.value}\n`;
        const event = JSON.parse(next.value);
        if (event.type === "extension_ui_request" && ["confirm", "select"].includes(event.method)) {
          const value = event.options?.find((option: string) => option.includes(String(answer)));
          const reply = event.method === "confirm" ? { confirmed: answer === true } : value ? { value } : { cancelled: true };
          child.stdin!.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, ...reply })}\n`);
        }
        const request = options.react?.(event);
        if (request) child.stdin!.write(`${JSON.stringify(request)}\n`);
        if (done(event)) return event;
      }
      throw new Error(`Pi stopped early\n${seen}`);
    };
    for (const line of lines) {
      const request = line.startsWith("!") ? { type: "bash", command: line.slice(1) } : { type: "prompt", message: line };
      child.stdin!.write(`${JSON.stringify({ id: "typed", ...request })}\n`);
      const reply = await until((event) => event.type === "response" && event.id === "typed");
      if (!reply.success) throw new Error(`"${line}" failed\n${seen}`);
      if (line.startsWith("!")) shell.push(reply.data);
      // Not agent_end: Pi may still retry, or continue on another model.
      else if (!line.startsWith("/")) await until((event) => event.type === "agent_settled");
    }
    child.stdin!.end();
    for await (const line of events) seen += `${line}\n`;
    return seen;
  });
  return { results: toolResults(stdout), shell, stdout, stderr };
}

// A real terminal session, stopped once the scripted model has created the file `done`. Returns the screen.
export async function inTerminal(options: Options, done: string) {
  const talk = async (child: ChildProcess, stop: () => void) => {
    const screen = text(child.stdout!);
    while (!existsSync(done) && child.exitCode === null) await sleep(50);
    stop();
    return screen;
  };
  return (await start({ ...options, terminal: true }, "go", talk)).stdout;
}

// What a subagent's Pi finds in its environment. With permissions that allow nothing, kept in `folder`.
export function asSubagent(folder: string) {
  const permissions = JSON.stringify({ readPaths: [], domains: [], filesystem: { denyRead: [] }, network: { deniedDomains: [] } });
  writeFileSync(join(folder, "permissions.json"), permissions);
  return { PI_SUBAGENT_RUN: "x", PI_SUBAGENT_FOLDER: folder, PI_SUBAGENT_PERMISSIONS: createHash("sha256").update(permissions).digest("hex") };
}

// One write for each key, as when somebody types. A number is a pause in milliseconds.
export const keys = (text: string) => [...text].flatMap((key) => [key, 60]);

// A real terminal, where the owner does `typed` once the text `question` has appeared, and after a pause presses
// `later`. Returns the screen, and what `look` saw before `later`.
export async function typeOver<T>(options: Options, question: string, typed: Array<string | number>, look: () => T, later: string[], finished: () => boolean) {
  let seen!: T;
  const { stdout } = await start({ ...options, terminal: true }, "go", async (child, stop) => {
    let screen = "";
    child.stdout!.setEncoding("utf8").on("data", (text) => (screen += text));
    const until = async (done: () => boolean) => {
      for (const end = Date.now() + 30_000; !done() && Date.now() < end; ) await sleep(20);
    };
    await until(() => screen.includes(question));
    for (const step of typed) {
      if (typeof step === "number") await sleep(step);
      else child.stdin!.write(step);
    }
    await sleep(1_000);
    seen = look();
    for (const key of later) {
      child.stdin!.write(key);
      await sleep(200);
    }
    await until(finished);
    stop();
    return screen;
  });
  return { screen: stdout, seen };
}

// Runs Pi to its end. `talk` may drive it over stdin and returns what it read from stdout.
export async function start(
  { workspace = sharedWorkspace(), cwd, calls, env = {}, args = [], timeoutMs = 60_000, session, model = "scripted/scripted", terminal }: Options & { terminal?: boolean },
  prompt?: string,
  talk: (child: ChildProcess, stop: () => void) => Promise<string> = (child) => text(child.stdout!),
) {
  refuseSignIn(workspace);
  const home = mkdtempSync(join(tmpdir(), "pi-home-"));
  // Every process started below inherits this mark, so none can be missed at the end.
  const mark = randomUUID();
  const command = [
    join(workspace, "bin", "pi-next"),
    // The caller's come first: Pi would read the prompt as the value of a flag just before it.
    ...[...args, ...(session ? [] : ["--no-session"]), "-e", scriptedModel, ...(model === null ? [] : ["--model", model])],
    ...(prompt ? [prompt] : []),
  ];
  const quoted = command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");
  const child = spawn(
    terminal ? "/usr/bin/script" : command[0],
    terminal ? ["-qec", quoted, "/dev/null"] : command.slice(1),
    {
      cwd,
      // Only PATH is inherited, so no key from the environment reaches Pi.
      env: {
        HOME: home,
        PATH: process.env.PATH,
        PI_OFFLINE: "1",
        PI_SUBAGENTS_TEMP_ROOT: join(home, "subagents"),
        PI_SCRIPTED_CALLS: JSON.stringify(calls),
        PI_TEST_RUN: mark,
        ...(terminal ? { TERM: "xterm-256color" } : {}),
        ...env,
      },
      stdio: [prompt && !terminal ? "ignore" : "pipe", "pipe", "pipe"],
    },
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killMarked(mark);
  }, timeoutMs);
  try {
    const exit = new Promise<number | null>((done, fail) => child.once("error", fail).once("exit", done));
    const [stdout, stderr, code] = await Promise.all([talk(child, () => killMarked(mark)), text(child.stderr!), exit]).catch((error) => {
      throw timedOut ? new Error(`Pi did not finish within ${timeoutMs} ms`) : error;
    });
    if (timedOut) throw new Error(`Pi did not finish within ${timeoutMs} ms\n${stderr}`);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
    killMarked(mark);
    rmSync(home, { recursive: true, force: true });
  }
}

// One JSON event per line; see json.md in Pi's documentation.
function toolResults(stdout: string): Result[] {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "tool_execution_end")
    .map((event) => ({
      tool: event.toolName,
      text: event.result.content.map((part: { text?: string }) => part.text ?? "").join(""),
      isError: event.isError,
    }));
}

// Pi starts shell commands in process groups of their own, so killing Pi alone would leave
// them running. Repeats until none is left, in case one starts another meanwhile.
export function killMarked(mark: string): void {
  const deadline = Date.now() + 5_000;
  for (let pids = marked(mark); pids.length > 0; pids = marked(mark)) {
    if (Date.now() > deadline) throw new Error(`could not stop processes ${pids.join(", ")}`);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

export function marked(mark: string): number[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PI_TEST_RUN=${mark}`);
      } catch {
        return false; // Gone, or not ours.
      }
    })
    .map(Number);
}
