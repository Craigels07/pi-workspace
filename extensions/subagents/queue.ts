// Runs jobs side by side, up to a limit. It knows nothing about subagents.

type Entry<Job, Result> = {
  id: string;
  job: Job;
  attempt: number; // 0 while waiting
  stop: AbortController;
  done: Promise<Result>;
  resolve(result: Result): void;
  reject(error: unknown): void;
};

export function createQueue<Job, Result>(options: {
  limit: number;
  run(job: Job, signal: AbortSignal): Promise<Result>;
  failed(result: Result): boolean;
  retries: number;
}) {
  const { limit, run, failed, retries } = options;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a whole number of 1 or more");
  if (!Number.isInteger(retries) || retries < 0) throw new Error("retries must be a whole number of 0 or more");

  let count = 0;
  let running = 0;
  let closing = 0; // calls to stopAll() that have not ended
  const entries = new Map<string, Entry<Job, Result>>(); // waiting or running, in the order added

  // A retry keeps the job's place, so later jobs do not overtake it.
  async function attempts(entry: Entry<Job, Result>): Promise<Result> {
    const { signal } = entry.stop;
    for (; ; entry.attempt++) {
      const last = () => signal.aborted || entry.attempt > retries;
      let result: Result;
      try {
        result = await run(entry.job, signal);
      } catch (error) {
        if (last()) throw error;
        continue;
      }
      // Outside the try: if the check itself breaks, the job may well have succeeded.
      if (last() || !failed(result)) return result;
    }
  }

  function startNext() {
    for (const entry of entries.values()) {
      if (running >= limit) return;
      if (entry.attempt > 0) continue;
      entry.attempt = 1;
      running++;
      attempts(entry)
        .finally(() => {
          running--;
          entries.delete(entry.id);
          startNext();
        })
        .then(entry.resolve, entry.reject);
    }
  }

  function halt(entry: Entry<Job, Result>) {
    entry.stop.abort();
    if (entry.attempt > 0) return;
    entries.delete(entry.id);
    entry.reject(new Error("The job was stopped before it started."));
  }

  const ended = (entry: Entry<Job, Result>) => entry.done.then(() => {}, () => {});

  return {
    // `done` gives the last result, failed or not, or rejects with the last error.
    add(job: Job): { id: string; done: Promise<Result> } {
      const id = String(++count);
      const { promise: done, resolve, reject } = Promise.withResolvers<Result>();
      done.catch(() => {}); // A caller that does not wait must not bring Pi down.
      if (closing > 0) {
        reject(new Error("The queue is stopping, so the job was not started."));
        return { id, done };
      }
      entries.set(id, { id, job, attempt: 0, stop: new AbortController(), done, resolve, reject });
      // Later, so that the caller has the id before the job runs.
      queueMicrotask(startNext);
      return { id, done };
    },

    list(): { id: string; job: Job; state: "waiting" | "running"; attempt: number }[] {
      return [...entries.values()].map(({ id, job, attempt }) => ({
        id,
        job,
        state: attempt > 0 ? "running" : "waiting",
        attempt,
      }));
    },

    // Resolves once the job has ended. A running job keeps its place until then, because its
    // process may still be alive. So `run` must end soon after its signal is aborted, by force if
    // need be, and a job must not wait for its own stop(). Otherwise neither this nor `done` settles.
    async stop(id: string): Promise<void> {
      const entry = entries.get(id);
      if (!entry) return;
      halt(entry);
      await ended(entry);
    },

    // Refuses new jobs until every job has ended.
    async stopAll(): Promise<void> {
      closing++;
      const all = [...entries.values()];
      all.forEach(halt);
      await Promise.all(all.map(ended));
      closing--;
    },
  };
}
