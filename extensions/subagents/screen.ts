// What the owner sees of subagents: the live lines above the editor, and one line for each report.
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type { Job } from "./jobs.ts";
import { clean, oneLine, title, type Report } from "./report.ts";

export const messageType = "subagent-report";
export type Details = { ended: Array<Pick<Report, "id" | "agent" | "title" | "status" | "model" | "seconds" | "cost"> & { files?: number; reason?: string }> };

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const shortModel = (model: string) => oneLine(model.slice(model.lastIndexOf("/") + 1), 24);

// What a tool call is about, in a few words.
export function doing(tool: string, input: unknown): string {
  const { command, pattern, path } = (input ?? {}) as Record<string, unknown>;
  return `${tool} ${command ?? pattern ?? path ?? ""}`.trim();
}

// `step` in seconds: how often the time moves on.
export function liveLines(running: Job[], waiting: Job[], step: number, now = Date.now()): string[] {
  const lines = running.map((job) => {
    const seconds = Math.floor((now - job.started!) / 1000 / step) * step;
    const model = job.model ? shortModel(job.model) : (job.role ?? job.agent.role);
    return `#${job.id} ${job.agent.name} ${oneLine(job.title, 36)} | ${model} | ${clock(seconds)} | ${oneLine(job.doing, 36)}`;
  });
  if (waiting.length > 0) lines.push(`${waiting.length} waiting: ${oneLine(waiting.map(({ id, title }) => `#${id} ${title}`).join(", "), 70)}`);
  return lines;
}

export function endedLine({ id, agent, title: name, status, model, seconds, cost, files, reason }: Details["ended"][number]): string {
  const changed = files ? `, ${files} ${files === 1 ? "file" : "files"}` : "";
  return `${title({ id, agent, title: name })} ${status} | ${model ? shortModel(model) : "no model"} | ${clock(seconds)} | $${cost.toFixed(2)}${changed}${reason ? ` | ${oneLine(reason, 80)}` : ""}`;
}

const endedLines = (ended: Details["ended"], theme: Theme) =>
  ended.map((job) => theme.fg(job.status === "done" ? "success" : job.status === "stopped" ? "muted" : "error", endedLine(job)));

// One line for each report, and its text when expanded.
export function registerReportRenderer(pi: ExtensionAPI) {
  pi.registerMessageRenderer<Details>(messageType, (message, options, theme) => {
    const { expanded, outputPad } = options;
    if (!message.details?.ended) return;
    const lines = endedLines(message.details.ended, theme);
    if (expanded) lines.push("", String(message.content));
    else lines.push(theme.fg("dim", options.keyHint("app.tools.expand", "to read")));
    const box = new Box(outputPad, 0, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(lines.join("\n"), 0, 0));
    return box;
  });
}

// For the owner, a tool call is one line: `call` until there is a result, and then what the result says. The text
// for the model shows when expanded.
export type Shown = { line?: string; ended?: Details["ended"] } | undefined;
export const drawnAs = <T>(call: (input: T) => string) => ({
  renderCall: (input: T, theme: Theme, { isPartial }: { isPartial: boolean }) => new Text(isPartial ? theme.fg("toolTitle", oneLine(call(input), 200)) : "", 0, 0),
  renderResult(result: { content: Array<{ type: string; text?: string }>; details: Shown }, { expanded }: { expanded: boolean }, theme: Theme) {
    const text = result.content.map((part) => part.text ?? "").join("\n");
    const { line, ended } = result.details ?? {};
    // An error has no details.
    const lines = ended ? endedLines(ended, theme) : [theme.fg("toolTitle", line ?? oneLine(text, 200))];
    return new Text((expanded ? [...lines, "", clean(text)] : lines).join("\n"), 0, 0);
  },
});
