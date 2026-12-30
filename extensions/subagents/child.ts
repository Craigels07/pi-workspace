// One subagent: a separate Pi with the same guards as this one, driven over RPC.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, mkdirSync, openSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { failureKind } from "../model-roles/errors.ts";
import { hashOf, permissionsFile, type Permissions } from "./permissions.ts";

export type ChildOptions = {
  cwd: string;
  folder: string; // its own, which no command can reach: for its temporary files and permissions
  permissions?: Permissions; // besides sandbox.json
  prompt: string;
  systemPrompt?: string; // added to Pi's own
  model: string;
  tools: string[]; // exactly these, without wildcards; an empty list means none
  timeoutMs: number;
  graceMs?: number; // time to report after the limit
};

// All text comes from the child. Treat it as data.
export type ChildResult = {
  status: "done" | "failed" | "stopped" | "timed-out";
  text: string; // the last answer that had text, or as much of it as there is
  error?: string;
  questions: string[]; // what the guards asked. Each was refused.
  usage: { input: number; output: number; cost: number };
  model?: string; // that gave the last answer
  events: object[]; // each entry its extensions added, for subagentEditFamilies
  lost: boolean; // some output did not reach us, so `events` may miss one
  passing: boolean; // it failed for a reason that may be gone at a second try
};

export type Child = {
  steer(text: string): Promise<void>;
  stop(): Promise<void>; // resolves once every process is gone
  done: Promise<ChildResult>; // never rejects
  on(event: "tool", listener: (tool: { name: string; input: unknown }) => void): void;
  on(event: "question", listener: (question: string) => void): void;
  on(event: "answer", listener: () => void): void; // the model begins one
  on(event: "model", listener: (model: string) => void): void;
};

const workspace = resolve(import.meta.dirname, "..", "..");
const defaultGraceMs = 60_000;
// How long each step of ending a child may take before the next, harder one.
const abortMs = 5_000;
const exitMs = 3_000;
const cleanUpMs = 6_000;

// Longer than any normal record, such as a tool result with an image.
const maxLine = 32 * 1024 * 1024;
const maxText = 200_000;
const maxQuestion = 2_000;
const maxQuestions = 20;

// Extension requests that wait for an answer.
const dialogs = ["select", "confirm", "input", "editor"];
const timeIsUp = "You have reached your time limit. Stop now, start nothing new, and report what is done and what is not.";

// Runs beside each child and outlives us. Its input closes when we close it, or when we die, however that
// happens. Then it gives the child 2 seconds to go by itself, and kills whatever is left. Every process that the
// child's Pi starts on the host inherits $1 in its environment, also in another process group, such as bwrap and
// socat. So a background program started by one of its extensions ends with the child too. Sandboxed commands
// do not have $1, but end with their bwrap.
const cleanerScript = `read -r
cd /proc
for ((round = 0; round < 50; round++)); do
  found="$(grep -lszxF -- "$1" [0-9]*/environ)"
  [ -n "$found" ] || exit 0
  if ((round >= 20)); then
    for file in $found; do kill -KILL "\${file%%/*}" 2>/dev/null; done
  fi
  sleep 0.1
done`;

export function startChild(options: ChildOptions): Child {
  const events = new EventEmitter();
  const requests = new Map<string, { done(data: any): void; fail(error: Error): void }>();
  const questions: string[] = [];
  const entries: object[] = [];
  const usage = { input: 0, output: 0, cost: 0 };
  let pi: ChildProcess | undefined;
  let text = "";
  let last: any; // the last answer
  let model: string | undefined;
  let lost = false;
  let received = 0; // pieces of output
  let noAnswer = true; // it had no text
  let errors = ""; // the end of what Pi wrote to stderr
  let running = true; // from the start until Pi has settled
  let steering = 0; // requests to steer that Pi has not answered
  let moreQuestions = 0; // those left out of the list
  let timedOut = false;
  let ending = false;
  let resolveDone!: (result: ChildResult) => void;
  const done = new Promise<ChildResult>((settle) => (resolveDone = settle));

  const mark = `PI_SUBAGENT_RUN=${randomUUID()}`;
  let cleaner: ChildProcess | undefined;
  let cleanerGone: Promise<unknown> = Promise.resolve();
  let piGone: Promise<unknown> = Promise.resolve();
  let accepted: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  function startCleaner() {
    cleaner = spawn("/bin/bash", ["-c", cleanerScript, "cleaner", mark], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    cleanerGone = gone(cleaner);
    cleaner.stdin?.on("error", () => {}); // It is gone, which is handled where it matters.
  }

  function write(record: object) {
    if (pi?.stdin?.writable) pi.stdin.write(`${JSON.stringify(record)}\n`);
  }

  function request(record: object): Promise<any> {
    const id = randomUUID();
    const answer = new Promise((done, fail) => requests.set(id, { done, fail }));
    write({ id, ...record });
    return answer;
  }

  function tell(event: string, value: unknown) {
    try {
      events.emit(event, value);
    } catch {
      // A listener's mistake is not the child's.
    }
  }

  function addUsage(used: any) {
    usage.input += used?.input ?? 0;
    usage.output += used?.output ?? 0;
    usage.cost += used?.cost?.total ?? 0;
  }

  function nameModel({ provider, model: name, responseModel }: any) {
    const now = `${provider}/${responseModel ?? name}`;
    if (now !== model) tell("model", (model = now));
  }

  // See rpc.md, json.md and rpc-extension-ui.md in Pi's documentation.
  function handle(record: any) {
    if (record.type === "response") {
      const waiting = requests.get(record.id);
      requests.delete(record.id);
      // Set here, not where the answer is awaited: the end of that run may be the next line we read.
      if (record.data?.disposition === "started") running = true;
      if (record.success) waiting?.done(record.data);
      else waiting?.fail(new Error(String(record.error)));
    } else if (record.type === "extension_ui_request" && dialogs.includes(record.method)) {
      write({ type: "extension_ui_response", id: record.id, cancelled: true });
      if (questions.length >= maxQuestions) return void moreQuestions++;
      const question = cut([record.title, record.message].filter(Boolean).join("\n"), maxQuestion);
      questions.push(question);
      tell("question", question);
    } else if (record.type === "tool_execution_start") {
      tell("tool", { name: record.toolName, input: record.args });
    } else if (record.type === "entry_appended") {
      entries.push(record);
    } else if (record.type === "message_start" && record.message.role === "assistant") {
      nameModel(record.message);
      tell("answer", undefined);
    } else if (record.type === "message_end" && record.message.role === "assistant") {
      last = record.message;
      nameModel(last);
      addUsage(last.usage);
      const parts = last.content.filter((part: any) => part.type === "text").map((part: any) => part.text);
      // An answer that only calls tools, or was cut off at once, does not replace an earlier one.
      noAnswer = parts.join("").trim() === "";
      if (!noAnswer) text = cut(parts.join(""), maxText);
    } else if (record.type === "compaction_end") {
      addUsage(record.result?.usage);
    } else if (record.type === "agent_settled") {
      running = false;
      settled();
    }
  }

  function settled() {
    // Pi may start again for a message that was on its way.
    if (running || steering > 0) return;
    if (!last) return void end("failed", "The model gave no answer.");
    if (last.stopReason !== "stop") {
      const kind = last.stopReason === "error" ? failureKind(last.errorMessage) : undefined;
      return void end("failed", last.errorMessage ?? `The last answer ended with "${last.stopReason}".`, kind === "busy" || kind === "limit");
    }
    if (noAnswer) return void end("failed", "The subagent gave no final answer.");
    void end("done");
  }

  // Always resolves. The first reason to end is the one reported.
  async function end(status: ChildResult["status"], error?: string, passing = false) {
    if (ending) return;
    ending = true;
    clearTimeout(timer);
    // Abort first, then close its input: Pi stops its command and its socat processes itself.
    if (running) {
      request({ type: "clear_queue" }).catch(() => {});
      await within(abortMs, request({ type: "abort" }));
    }
    pi?.stdin?.end();
    await within(exitMs, piGone);
    try {
      // If the helper died early, another one does its work.
      if (cleaner && !alive(cleaner)) startCleaner();
      cleaner?.stdin?.end();
      await within(cleanUpMs, cleanerGone);
    } catch {
      // Then only the last step is left.
    }
    if (pi && alive(pi)) pi.kill("SIGKILL");
    // A Pi that was cut off may have had more to say.
    if (pi && pi.exitCode !== 0) lost = true;
    const asked = [...questions, ...(moreQuestions > 0 ? [`[${moreQuestions} more questions were refused and are not listed]`] : [])];
    if (timedOut) {
      status = "timed-out";
      error ??= `Stopped at the time limit of ${options.timeoutMs / 1000} seconds.`;
    }
    const why = error ? { error: cut(error, maxQuestion) } : {};
    resolveDone({ status, text, ...why, questions: asked, usage: { ...usage }, model, events: [...entries], lost, passing: passing && status === "failed" });
  }

  // Starts a new run if Pi has just finished, so that a late message is not lost.
  async function steer(message: string) {
    await accepted;
    if (ending) throw new Error("The subagent has finished.");
    steering++;
    try {
      await request({ type: "prompt", message: plain(message), streamingBehavior: "steer" });
    } finally {
      steering--;
      settled(); // Pi may have finished while we waited for this answer.
    }
  }

  function onTimeLimit() {
    // Pi may have finished long ago, if this process was busy. Read what it sent first, but not for ever.
    const readAll = async () => {
      for (let round = 0, before = -1; round < 40 && received !== before && !ending; round++) {
        before = received;
        await new Promise((next) => setTimeout(next, 50));
      }
    };
    void readAll().then(async () => {
      if (ending) return;
      timedOut = true;
      // Unlike steer(), this never starts a new run, whose answer would replace the real one.
      accepted.then(() => request({ type: "steer", message: timeIsUp })).catch(() => {});
      await within(options.graceMs ?? defaultGraceMs, done);
      void end("timed-out");
    });
  }

  try {
    check(options);
    timer = setTimeout(onTimeLimit, options.timeoutMs);
    startCleaner();
    void cleanerGone.then(() => end("failed", "The clean-up helper stopped, so the subagent was ended.", true));
    pi = startPi(options, mark);
    const how = gone(pi);
    piGone = how;
    pi.stdin!.on("error", () => {}); // It is gone, which is handled below.
    pi.stdout!.on("data", () => void received++);
    readLines(
      pi.stdout!,
      (line) => {
        try {
          handle(JSON.parse(line));
        } catch {
          lost = true; // Not one of Pi's records, or not whole.
        }
      },
      () => void end("failed", `Pi sent too much at once: a record of more than ${maxLine / 1024 / 1024} MB.`),
    );
    pi.stderr!.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-1_500)));
    void how.then((how) => {
      running = false;
      for (const { fail } of requests.values()) fail(new Error("The subagent has finished."));
      requests.clear();
      void end("failed", [`Pi ${how}.`, stripVTControlCharacters(errors).trim()].filter(Boolean).join("\n"), true);
    });
    accepted = request({ type: "prompt", message: plain(options.prompt) }).then((answer) => {
      if (answer?.disposition !== "started") throw new Error("Pi did not start the task.");
    });
    accepted.catch((error) => {
      if (alive(pi!)) void end("failed", error.message);
    });
  } catch (error) {
    running = false;
    void end("failed", error instanceof Error ? error.message : String(error));
  }

  return {
    steer,
    async stop() {
      void end("stopped");
      await done;
    },
    done,
    on: (event: string, listener: (value: any) => void) => void events.on(event, listener),
  };
}

function check({ tools, timeoutMs, graceMs = defaultGraceMs }: ChildOptions) {
  // Pi reads "+name" and "-name" as changes to its usual tools, and "*" as any tool. Both would add tools
  // nobody asked for.
  for (const tool of tools) if (!/^\w[\w-]*$/.test(tool)) throw new Error(`"${tool}" is not a tool name.`);
  // Node turns a longer time into 1 ms.
  for (const [name, ms] of Object.entries({ timeoutMs, graceMs })) {
    if (!(ms >= 0 && ms < 2 ** 31)) throw new Error(`${name} must be from 0 to ${2 ** 31 - 1}.`);
  }
}

function startPi({ cwd, folder, permissions, systemPrompt, model, tools }: ChildOptions, mark: string): ChildProcess {
  statSync(cwd); // Its error names the missing folder. The one from spawn names bin/pi-next.
  mkdirSync(join(folder, "temp"), { recursive: true, mode: 0o700 });
  const allowed = JSON.stringify(permissions ?? { readPaths: [], domains: [], filesystem: { denyRead: [] }, network: { deniedDomains: [] } });
  rmSync(permissionsFile(folder), { force: true });
  writeFileSync(permissionsFile(folder), allowed, { mode: 0o400, flag: "wx" });
  const args = ["--mode", "rpc", "--no-session", "--no-approve", "--model", model];
  args.push(...(tools.length > 0 ? ["--tools", tools.join(",")] : ["--no-tools"]), "--exclude-tools", "subagent*");
  // Otherwise Pi connects its MCP servers whatever the list says.
  if (!tools.some((tool) => tool.startsWith("mcp__"))) args.push("--no-mcp");

  // Other processes can read the command line, so the system prompt goes in a file that has no name any more.
  let file: number | undefined;
  if (systemPrompt) {
    file = nameless(systemPrompt);
    args.push("--append-system-prompt", "/proc/self/fd/3");
  }
  const [name, value] = mark.split("=");
  try {
    return spawn(join(workspace, "bin", "pi-next"), args, {
      cwd,
      // PI_WORKSPACE_EU, set by --eu, must reach every child, so no option may change the environment.
      // PATH is the shortened one that bin/pi-next gave us. Do not put the owner's back: it can hold a
      // folder that commands in the main session's project can write to.
      env: { ...process.env, [name]: value, PI_SUBAGENT_FOLDER: folder, PI_SUBAGENT_PERMISSIONS: hashOf(allowed) },
      detached: true, // away from our terminal
      stdio: ["pipe", "pipe", "pipe", ...(file === undefined ? [] : [file])],
    });
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function nameless(content: string): number {
  const path = join(tmpdir(), `pi-subagent-${randomUUID()}`);
  const file = openSync(path, "wx+", 0o600);
  unlinkSync(path);
  writeFileSync(file, content);
  return file;
}

// Pi would run a message that starts with "/" as a command, or replace it with a template.
const plain = (message: string) => (message.startsWith("/") ? `\n${message}` : message);

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length} characters in all]` : text;

const alive = (child: ChildProcess) => child.pid !== undefined && child.exitCode === null && child.signalCode === null;

// Resolves with how it ended, once its output has been read as well.
function gone(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => {
    child.on("error", (error) => resolve(`could not start: ${error.message}`));
    child.once("exit", (code, signal) => {
      const how = signal ? `was ended by ${signal}` : `stopped early with code ${code}`;
      child.once("close", () => resolve(how));
      // Something else may still hold the output open.
      setTimeout(resolve, 1_000, how);
    });
  });
}

// Waits for the promise, but not longer than this.
async function within(ms: number, promise: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise.catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

// Pi repeats all messages of a run in these, so they have no useful limit. We do not need them.
const unread = /^\{"type":"(agent_end|turn_end)"/;

// Only LF ends a line. Node's readline also splits on characters that JSON allows inside a string.
// A line over the limit is dropped, and reading goes on so that Pi can still answer.
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void, onTooLong: () => void) {
  let parts: string[] = [];
  let length = 0;
  let dropped = false;
  stream.setEncoding("utf8").on("data", (chunk: string) => {
    chunk.split("\n").forEach((part, i) => {
      if (i > 0) {
        if (!dropped) onLine(parts.join(""));
        parts = [];
        length = 0;
        dropped = false;
      }
      if (dropped) return;
      parts.push(part);
      length += part.length;
      if (length <= maxLine) return;
      dropped = true;
      const start = parts.join("").slice(0, 100);
      parts = [];
      if (!unread.test(start)) onTooLong();
    });
  });
}
