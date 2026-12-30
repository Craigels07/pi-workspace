// A Pi extension: a scripted model for a main session and its subagents, copied into a test workspace. The
// script is in the last message that holds one, as `SCRIPT[...]`: a JSON list with one step for each answer.
// So every process plays its own part, and one that is started again plays it from the start.
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Step = {
  say?: string;
  tool?: string;
  input?: Record<string, unknown>;
  error?: string;
  until?: string; // waits until this file exists
  log?: string; // adds a line to this file first
  dieOnce?: string; // ends the process, unless this file exists, and makes it
};
export const script = (steps: Step[], note = "") => `${note}\nSCRIPT${JSON.stringify(steps)}`;

const textOf = (message: any): string => (typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text ?? "").join(""));

export default function (pi: ExtensionAPI) {
  const fake = fauxProvider({ provider: "scripted", models: ["claude-a", "gpt-b", "gemini-c"].map((id) => ({ id, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } })) });
  const answer = async ({ messages }: any, options: any) => {
    const at = messages.findLastIndex((message: any) => message.role === "user" && textOf(message).includes("\nSCRIPT["));
    const steps: Step[] = JSON.parse(textOf(messages[at]).split("\nSCRIPT")[1].split("\n")[0]);
    const step = steps[messages.slice(at).filter((message: any) => message.role === "assistant").length] ?? {
      // What the main session does with reports: it says which ones it has.
      say: `heard ${[...new Set(messages.slice(at).flatMap((message: any) => (message.role === "user" ? [...textOf(message).matchAll(/^#(\d+) \w+ "/gm)] : [])).map((match: any) => match[1]))].join(",")}`,
    };
    // What this process was sent, so that a test can look at the results of its tool calls.
    if (process.env.PI_TEST_SEEN) appendFileSync(process.env.PI_TEST_SEEN, `${JSON.stringify({ child: Boolean(process.env.PI_SUBAGENT_RUN), messages: messages.slice(at) })}\n`);
    if (step.log) appendFileSync(step.log, "x\n");
    while (step.until && !existsSync(step.until) && !options?.signal?.aborted) await sleep(20);
    if (step.dieOnce && !existsSync(step.dieOnce)) {
      appendFileSync(step.dieOnce, "");
      process.kill(process.pid, "SIGKILL");
    }
    const { say, tool, input, error } = step;
    const content = [...(say ? [fauxText(say)] : []), ...(tool ? [fauxToolCall(tool, input ?? {})] : [])];
    return fauxAssistantMessage(content, error ? { stopReason: "error", errorMessage: error } : { stopReason: tool ? "toolUse" : "stop" });
  };
  fake.setResponses(Array.from({ length: 500 }, () => answer));
  pi.registerProvider(fake.provider);
}
