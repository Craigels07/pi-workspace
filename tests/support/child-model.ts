// A Pi extension: a fake model for subagents. Copied into a test workspace's extensions folder, because
// startChild takes no extra arguments. Plays the steps in PI_CHILD_STEPS, one per answer, and writes what
// it was sent to PI_CHILD_LOG, one JSON line per request. Nothing leaves the machine.
import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Step = { say?: string; tool?: string; input?: Record<string, unknown>; error?: string };

export default function (pi: ExtensionAPI) {
  const steps: Step[] = JSON.parse(process.env.PI_CHILD_STEPS!);
  const fake = fauxProvider({
    provider: "scripted",
    models: [{ id: "scripted" }],
    tokensPerSecond: Number(process.env.PI_CHILD_SPEED ?? 0),
  });
  fake.setResponses(
    steps.map(({ say, tool, input, error }) => (context) => {
      const sent = { messages: context.messages, tools: pi.getAllTools().map(({ name }) => name), active: pi.getActiveTools() };
      appendFileSync(process.env.PI_CHILD_LOG!, `${JSON.stringify(sent)}\n`);
      const content = [...(say ? [fauxText(say)] : []), ...(tool ? [fauxToolCall(tool, input ?? {})] : [])];
      return fauxAssistantMessage(content, error ? { stopReason: "error", errorMessage: error } : { stopReason: tool ? "toolUse" : "stop" });
    }),
  );
  pi.registerProvider(fake.provider);
}
