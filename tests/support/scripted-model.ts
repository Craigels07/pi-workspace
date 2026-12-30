// A Pi extension: a fake model that makes the tool calls in PI_SCRIPTED_CALLS, one per
// turn, then stops. { say: "text" } in that list is an answer instead, and so is { answer }: it ends a run, so that
// later ones belong to the next. PI_SCRIPTED_ANSWER replaces its closing "done", for child agents too.
// PI_SCRIPTED_SPEED: tokens a second, to catch it while it writes.
// Built on the fake provider that ships with Pi. Nothing leaves the machine.
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const calls: Array<{ tool: string; input: Record<string, unknown>; say?: string; answer?: string }> = JSON.parse(process.env.PI_SCRIPTED_CALLS!);
  const fake = fauxProvider({ provider: "scripted", models: [{ id: "scripted" }], tokensPerSecond: Number(process.env.PI_SCRIPTED_SPEED) || undefined });
  fake.setResponses([
    ...calls.map(({ tool, input, say, answer = say }) =>
      answer !== undefined ? fauxAssistantMessage(answer) : fauxAssistantMessage(fauxToolCall(tool, input), { stopReason: "toolUse" }),
    ),
    // Spare answers, for child agents and what follows them.
    ...Array.from({ length: 4 }, () => fauxAssistantMessage(process.env.PI_SCRIPTED_ANSWER ?? "done")),
  ]);
  pi.registerProvider(fake.provider);
}
