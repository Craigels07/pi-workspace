// One subagent job, from its private copy to its report.
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { startChild, type Child, type ChildResult } from "./child.ts";
import { realPath } from "../safety/file-policy.ts";
import { shown } from "./apply.mjs";
import { applyCheck, applyCommand, createCopy, whyNever, type Copy, type LeftOut } from "./copies.ts";
import { removeWork, type SessionFolder } from "./folders.ts";
import type { readDiff } from "./git.ts";
import { hides, type Permissions } from "./permissions.ts";
import type { Report } from "./report.ts";
import { doing } from "./screen.ts";

export type Agent = { name: string; role: string; tools: string[]; timeoutMs: number; prompt: string };

export type Job = {
  id: string;
  agent: Agent;
  title: string;
  brief: string;
  role?: string;
  base?: string; // for a review: it gets the changes since then
  attempts: number;
  started?: number;
  doing: string; // for the owner's screen; may hold a subagent's words
  model?: string;
  cost: number;
  retried?: string;
  child?: Child;
  finished?: boolean; // its process has ended for the last time
};
export type Outcome = Report & { passing: boolean };

export type Place = {
  cwd: string;
  folder: SessionFolder;
  closing: AbortSignal; // the session ends
  chooseModel(job: Job): Promise<string>;
  permissions(copy?: string): Permissions & { left: string[] };
  // Since job.base, without the files that `why` gives a reason for.
  diff(job: Job, why: (path: string) => string | undefined, stop: AbortSignal): ReturnType<typeof readDiff>;
  ended(job: Job, result: ChildResult): Partial<Report>; // each try, also a failed one
  uses(folder: string): void; // to be deleted if this Pi dies
};

// Only its changes come back, so only it counts as an author. A review's are thrown away.
export const keepsChanges = (agent: Agent) => agent.tools.includes("write");

const graceMs = 60_000; // of the agent's time, to report
const readOnly = ["read", "grep", "find", "ls", "web_search", "web_read"];

// Only this workspace's own agents, never a project's.
export function readAgent(name: string): Agent {
  const file = join(getAgentDir(), "agents", `${name}.md`);
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(readFileSync(file, "utf8"));
  const { role, tools, timeoutMinutes } = frontmatter;
  if (typeof role !== "string") throw new Error(`"role" in ${file} must name a role`);
  if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string" && /^\w[\w-]*$/.test(tool))) {
    throw new Error(`"tools" in ${file} must name each tool in full, MCP tools too, without wildcards`);
  }
  if (typeof timeoutMinutes !== "number" || !(timeoutMinutes >= 2)) throw new Error(`"timeoutMinutes" in ${file} must be 2 or more`);
  return { name, role, tools, timeoutMs: timeoutMinutes * 60_000 - graceMs, prompt: body };
}

export async function runJob(job: Job, stop: AbortSignal, place: Place): Promise<Outcome> {
  job.attempts++;
  job.started ??= Date.now();
  const { agent } = job;
  const folder = join(place.folder.work, job.id);
  const outcome: Outcome = {
    ...{ id: job.id, agent: agent.name, title: job.title, status: "failed", text: "", questions: [] },
    ...{ seconds: 0, cost: 0, notes: [], problems: [], retried: job.retried, passing: false },
  };
  let copy: Copy | undefined;
  try {
    job.doing = "starting";
    // It can take a while, which a stop does not wait for.
    const stopped = new Promise<never>((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
    const model = await Promise.race([place.chooseModel(job), stopped]);
    place.uses(folder);
    // Anything but reading happens in a private copy.
    if (!agent.tools.every((tool) => readOnly.includes(tool))) {
      job.doing = "copying the project";
      copy = await createCopy({ project: place.cwd, runFolder: folder, signal: stop });
      outcome.notCopied = copy.leftOut;
    }
    const { left, ...permissions } = place.permissions(copy?.path);
    const about = job.base && copy ? [await addDiff(job, job.base, copy, permissions, stop, outcome, place)] : [];
    const brief = [job.brief, ...about].join("\n\n");
    outcome.notes.push(...left.map((one) => `Not passed on: ${one}.`));
    stop.throwIfAborted();
    job.doing = "starting";
    const child = startChild({
      ...{ cwd: copy?.path ?? place.cwd, folder, permissions, prompt: brief, systemPrompt: agent.prompt },
      ...{ model, tools: agent.tools, timeoutMs: agent.timeoutMs, graceMs },
    });
    job.child = child;
    stop.addEventListener("abort", () => void child.stop(), { once: true });
    child.on("model", (name) => void (job.model = name));
    child.on("answer", () => void (job.doing = "thinking"));
    child.on("tool", ({ name, input }) => void (job.doing = doing(name, input)));
    const result = await child.done;
    job.child = undefined;
    job.cost += result.usage.cost;
    const { status, text, error, questions, passing } = result;
    Object.assign(outcome, { status, text, error, questions, passing, model: result.model }, place.ended(job, result));
    const again = passing && job.attempts === 1 && !stop.aborted;
    if (!again) job.finished = true;
    if (again) job.retried = error;
    // Not with `stop`: what a stopped or finished job has done so far is still worth keeping.
    else if (copy && keepsChanges(agent)) {
      place.closing.throwIfAborted();
      job.doing = "collecting the changes";
      await collect(job, copy, outcome, place);
    }
  } catch (error) {
    // Before it had a process, or while collecting.
    if (place.closing.aborted && copy && keepsChanges(agent)) {
      outcome.status = "stopped";
      outcome.notes.push("The session was closed, reloaded or changed before it ended, so its unfinished changes were discarded.");
    } else if (stop.aborted && !outcome.text) outcome.status = "stopped";
    else outcome.problems.push(error instanceof Error ? error.message : String(error));
  } finally {
    job.child = undefined;
    try {
      await copy?.remove();
      removeWork(folder);
    } catch (error) {
      outcome.problems.push(`Its working folder could not be deleted: ${error instanceof Error ? error.message : error}`);
    }
  }
  outcome.seconds = (Date.now() - job.started) / 1000;
  outcome.cost = job.cost;
  return outcome;
}

// Puts the diff in the private copy, where no command has run yet, and returns what the brief says about it.
async function addDiff(job: Job, base: string, copy: Copy, permissions: Permissions, stop: AbortSignal, outcome: Outcome, place: Place): Promise<string> {
  job.doing = "making the diff";
  try {
    // Nothing that the subagent cannot read in its copy.
    const hidden = hides(copy.path, permissions.filesystem.denyRead);
    const missing = ({ path }: LeftOut, name: string) => name === path || (path.endsWith("/") && name.startsWith(path));
    const why = (name: string) => {
      const reason = whyNever(name) ?? copy.leftOut.find((one) => missing(one, shown(name)))?.reason;
      if (reason || !hidden(shown(name))) return reason;
      const end = relative(realPath(copy.path), realPath(join(copy.path, shown(name))));
      return whyNever(end) ? "leads to a secret file" : "settings refuse it";
    };
    const { diff, leftOut, short } = await place.diff(job, why, stop);
    outcome.notInDiff = leftOut;
    if (diff.length === 0 && leftOut.length > 0) throw new Error("only files that are left out have changed");
    if (diff.length === 0) throw new Error("nothing has changed since then");
    const name = `review-${randomBytes(6).toString("hex")}.diff`;
    if (short) outcome.notes.push("In the diff, deleted files are shown by name only.");
    writeFileSync(join(copy.path, name), diff, { flag: "wx" });
    return `All changes since ${base}, with uncommitted and new files, are in ${name} in your working folder.${leftOut.length > 0 ? " Secret files and others you may not read are left out of it." : ""}${short ? " Of deleted files it shows only the names." : ""}`;
  } catch (error) {
    stop.throwIfAborted();
    outcome.notes.push("It got no diff.");
    outcome.problems.push(`No diff: ${error instanceof Error ? error.message : error}`);
    return `There is no diff of the changes since ${base}. Judge the files as they are, and say so.`;
  }
}

async function collect(job: Job, copy: Copy, outcome: Outcome, { cwd, folder, closing }: Place) {
  const { patchFile, files, leftOut } = await copy.collect({ signal: closing });
  outcome.changes = { files, leftOut };
  if (files.length === 0) return;
  const patch = join(folder.reports, `${job.id}.patch`);
  renameSync(patchFile, patch);
  Object.assign(outcome.changes, { patch, command: applyCommand(patch) });
  outcome.changes.conflicts = (await applyCheck(cwd, patch)).conflicts;
}
