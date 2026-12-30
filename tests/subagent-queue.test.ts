// The queue with fake jobs: each test decides when and how a job ends.
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "node:test";
import { createQueue } from "../extensions/subagents/queue.ts";

type Result = { ok: boolean; text: string };
type Run = { job: string; signal: AbortSignal; end(result: Result): void; fail(error: Error): void };

const good = (text = "done"): Result => ({ ok: true, text });
const bad = (text = "failed"): Result => ({ ok: false, text });

function setup({ limit = 2, retries = 1 } = {}) {
  const runs: Run[] = [];
  const queue = createQueue<string, Result>({
    limit,
    retries,
    failed: (result) => !result.ok,
    run: (job, signal) => new Promise((end, fail) => runs.push({ job, signal, end, fail })),
  });
  return { queue, runs, started: () => runs.map(({ job }) => job) };
}

test("runs at most the limit, in the order added", async () => {
  const { queue, runs, started } = setup({ limit: 2 });
  const added = ["a", "b", "c", "d"].map((job) => queue.add(job));
  await turn();
  assert.deepEqual(started(), ["a", "b"]);
  assert.deepEqual(
    queue.list().map(({ job, state }) => [job, state]),
    [["a", "running"], ["b", "running"], ["c", "waiting"], ["d", "waiting"]],
  );
  runs[1].end(good("b"));
  await turn();
  assert.deepEqual(started(), ["a", "b", "c"]);
  runs[0].end(good("a"));
  await turn();
  assert.deepEqual(started(), ["a", "b", "c", "d"]);
  runs[2].end(good("c"));
  runs[3].end(good("d"));
  assert.deepEqual((await Promise.all(added.map(({ done }) => done))).map(({ text }) => text), ["a", "b", "c", "d"]);
  assert.deepEqual(queue.list(), []);
  assert.equal(new Set(added.map(({ id }) => id)).size, 4);
});

test("holds the limit with many jobs of random length", async () => {
  let running = 0;
  let most = 0;
  const order: number[] = [];
  const queue = createQueue<number, number>({
    limit: 6,
    retries: 1,
    failed: () => false,
    async run(job) {
      order.push(job);
      most = Math.max(most, ++running);
      for (let turns = Math.random() * 5; turns > 0; turns--) await turn();
      running--;
      if (job % 7 === 0 && order.filter((other) => other === job).length === 1) throw new Error("once");
      return job;
    },
  });
  const jobs = Array.from({ length: 200 }, (_, index) => index);
  assert.deepEqual(await Promise.all(jobs.map((job) => queue.add(job).done)), jobs);
  assert.equal(most, 6);
  assert.deepEqual([...new Set(order)], jobs);
});

test("retries only the failed job, in its own place", async () => {
  const { queue, runs, started } = setup({ limit: 2 });
  const a = queue.add("a");
  const b = queue.add("b");
  queue.add("c");
  await turn();
  runs[0].end(bad());
  await turn();
  assert.deepEqual(started(), ["a", "b", "a"]);
  assert.equal(queue.list()[0].attempt, 2);
  runs[2].end(good("second time"));
  runs[1].end(good("b"));
  assert.equal((await a.done).text, "second time");
  assert.equal((await b.done).text, "b");
});

test("gives back the last failed result, or the last error, once retries are used up", async () => {
  const { queue, runs } = setup({ limit: 1 });
  const a = queue.add("a");
  await turn();
  runs[0].fail(new Error("first"));
  await turn();
  runs[1].end(bad("second"));
  assert.deepEqual(await a.done, bad("second"));

  const b = queue.add("b");
  await turn();
  runs[2].end(bad());
  await turn();
  runs[3].fail(new Error("last"));
  await assert.rejects(b.done, /last/);
  assert.equal(runs.length, 4);
});

test("an error in one job does not reach the others, even if nobody waits for it", async () => {
  const lost: unknown[] = [];
  const note = (error: unknown) => lost.push(error);
  process.on("unhandledRejection", note);
  const queue = createQueue<string, string>({
    limit: 1,
    retries: 0,
    failed(result) {
      if (result === "check") throw new Error("the check itself broke");
      return false;
    },
    // Not async: throws straight away.
    run(job) {
      if (job === "throws") throw new Error("broken");
      return Promise.resolve(job);
    },
  });
  queue.add("throws");
  queue.add("check");
  assert.equal(await queue.add("fine").done, "fine");
  await turn();
  process.off("unhandledRejection", note);
  assert.deepEqual(lost, []);
});

test("stopping a waiting job never starts it", async () => {
  const { queue, runs, started } = setup({ limit: 1 });
  queue.add("a");
  const b = queue.add("b");
  const c = queue.add("c");
  await turn();
  await queue.stop(b.id);
  await assert.rejects(b.done, /stopped before it started/);
  runs[0].end(good());
  await turn();
  assert.deepEqual(started(), ["a", "c"]);
  runs[1].end(good());
  await c.done;
});

test("stopping a running job keeps its place until it has ended, and does not retry it", async () => {
  const { queue, runs, started } = setup({ limit: 1 });
  const a = queue.add("a");
  queue.add("b");
  await turn();
  let stopped = false;
  const stopping = queue.stop(a.id).then(() => (stopped = true));
  await turn();
  assert.equal(runs[0].signal.aborted, true);
  assert.equal(stopped, false);
  assert.deepEqual(started(), ["a"]);
  runs[0].end(bad("partial work"));
  await stopping;
  assert.deepEqual(await a.done, bad("partial work"));
  await turn();
  assert.deepEqual(started(), ["a", "b"]);
  assert.equal(runs[1].signal.aborted, false);
});

test("a job stopped as soon as it is added does not run", async () => {
  const { queue, runs } = setup();
  const a = queue.add("a");
  await queue.stop(a.id);
  await assert.rejects(a.done, /stopped before it started/);
  assert.equal(runs.length, 0);
});

test("stopping everything starts nothing new, and the queue still works afterwards", async () => {
  const { queue, runs, started } = setup({ limit: 2 });
  const added = ["a", "b", "c"].map((job) => queue.add(job));
  await turn();
  const stopping = queue.stopAll();
  runs[0].fail(new Error("aborted"));
  runs[1].fail(new Error("aborted"));
  await stopping;
  const ends = await Promise.allSettled(added.map(({ done }) => done));
  assert.deepEqual(ends.map(({ status }) => status), ["rejected", "rejected", "rejected"]);
  assert.deepEqual(started(), ["a", "b"]);
  assert.deepEqual(queue.list(), []);
  const d = queue.add("d");
  await turn();
  runs[2].end(good("d"));
  assert.equal((await d.done).text, "d");
});

test("while everything is stopping, a new job is refused", async () => {
  const { queue, runs, started } = setup();
  queue.add("a");
  await turn();
  const stopping = queue.stopAll();
  const late = queue.add("late");
  await assert.rejects(late.done, /queue is stopping/);
  assert.equal(queue.list().length, 1);
  runs[0].end(good());
  await stopping;
  await turn();
  assert.deepEqual(started(), ["a"]);
});

test("a job is not run again when the check of its result breaks", async () => {
  let runs = 0;
  const queue = createQueue<string, string>({
    limit: 1,
    retries: 3,
    run: async () => `run ${++runs}`,
    failed: () => {
      throw new Error("the check itself broke");
    },
  });
  await assert.rejects(queue.add("a").done, /check itself broke/);
  assert.equal(runs, 1);
});

test("stopping an unknown or finished job does nothing", async () => {
  const { queue, runs } = setup();
  const a = queue.add("a");
  await turn();
  runs[0].end(good());
  await a.done;
  await queue.stop(a.id);
  await queue.stop("no such job");
});

test("refuses a limit or retry count that cannot work", () => {
  for (const options of [{ limit: 0 }, { limit: 1.5 }, { limit: NaN }, { retries: -1 }]) {
    assert.throws(() => setup(options), /whole number/);
  }
});
