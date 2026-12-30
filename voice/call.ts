// One call to GPT-Live: creating it, its control connection, its cost, and ending it for certain.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { type Entry, type Ledger, serverCost, type Usage } from "./ledger.ts";
import { ACTIVE_PER_S, LIMITS, MIN_SECONDS, STANDBY_PER_S } from "./limits.ts";
import { sessionConfig, VOICES } from "./session.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
export const dollars = (usd: number) => `$${usd.toFixed(2)}`;

// An error whose message may be shown to the owner.
export class UserError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Error codes from OpenAI are safe to show. Its messages are not: they can repeat part of the key.
export const safeCode = (value: unknown) => (typeof value === "string" && /^[a-z][a-z0-9_.]{0,60}$/.test(value) ? value : undefined);

function readKey(path: string): string {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error: any) {
    if (error.code === "ENOENT") throw new UserError(400, `No API key yet. Put it in ${path} and click Start again.`);
    throw new UserError(400, `Cannot open the key file ${path} (${error.code}).`);
  }
  try {
    const info = fstatSync(file);
    if (!info.isFile()) throw new UserError(400, `${path} is not a normal file.`);
    if (info.uid !== process.getuid!() || info.mode & 0o077) {
      throw new UserError(400, `Other users can read the key file. Run: chmod 600 ${path}`);
    }
    const key = readFileSync(file, "utf8").trim();
    if (!/^[\x21-\x7e]{8,}$/.test(key)) throw new UserError(400, `${path} does not contain a usable key.`);
    return key;
  } finally {
    closeSync(file);
  }
}

function videoAccepted(sdp: string): boolean {
  const section = sdp.split(/\r?\n(?=m=)/).find((part) => part.startsWith("m=video"));
  if (!section || /^m=video 0 /.test(section)) return false;
  const direction = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/m.exec(section)?.[1] ?? "sendrecv";
  return direction === "recvonly" || direction === "sendrecv";
}

function usageOnly(usage: any): Usage | undefined {
  if (!usage) return;
  const names = ["seconds", "active_seconds", "paused_seconds", "video_seconds"];
  return Object.fromEntries(names.filter((name) => Number.isFinite(usage[name])).map((name) => [name, usage[name]]));
}

export type Call = ReturnType<typeof createCall>;

export function createCall(options: {
  ledger: Ledger;
  keyPath: string;
  apiBase: string;
  times: { closeWaitMs: number; createTimeoutMs: number; retryMs: number };
  log(event: string, fields?: object): void;
  onEvent(event: any): void; // each control event once, without audio and pictures
  onOpen(): void; // the control connection is open
  onEnd(reason: string): void; // a call that had started has ended
}) {
  const { ledger, apiBase, times, log } = options;
  let state: "creating" | "running" | "ending" | "ended" = "creating";
  let reason = "";
  let key: string | undefined;
  let sessionId = "";
  let entry: Entry | undefined;
  let control: WebSocket | undefined;
  let standby = false;
  let settled = false;
  let closedSeen = false;
  let askPage = false;
  let usage: Usage | undefined;
  let activeSeconds = 0;
  let standbySeconds = 0;
  let sent = 0;
  let lastWall = Date.now();
  let lastMono = performance.now();
  let ending: Promise<void> | undefined;
  const seen = new Set<string>();
  const closed = Promise.withResolvers<boolean>();
  const created = Promise.withResolvers<void>();

  // ---- Money ----

  function charge(): void {
    if (settled || !entry) return;
    const wall = Date.now();
    const mono = performance.now();
    // The larger of two clocks, because one of them can be set back. This runs four times a second, so a
    // long gap means that the computer slept. Then OpenAI lost the connection too.
    const seconds = Math.min(Math.max(wall - lastWall, mono - lastMono, 0) / 1000, 60);
    lastWall = wall;
    lastMono = mono;
    if (standby) standbySeconds += seconds;
    else activeSeconds += seconds;
    const own = activeSeconds * ACTIVE_PER_S + standbySeconds * STANDBY_PER_S;
    entry.usd = Math.max(entry.usd, MIN_SECONDS * ACTIVE_PER_S, own, serverCost(usage));
    ledger.save();
  }

  function takeUsage(news?: Usage): void {
    if (news && serverCost(news) >= serverCost(usage)) usage = news;
    if (settled && entry) {
      entry.usd = Math.max(entry.usd, serverCost(usage));
      ledger.save();
    }
  }

  // ---- OpenAI ----

  function post(path: string, body?: object) {
    return fetch(apiBase + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(body ? times.createTimeoutMs : 8_000),
      headers: { Authorization: `Bearer ${key}`, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
  }

  async function hangup(id: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { ok, status } = await post(`/v1/live/sessions/${encodeURIComponent(id)}/hangup`);
        log("hangup", { status });
        // 404 and 410: the session is already gone.
        if (ok || status === 404 || status === 410) return true;
      } catch {
        log("hangup", { status: "unreachable" });
      }
      if (attempt < 3) await sleep(times.retryMs);
    }
    return false;
  }

  type Offer = { sdp: unknown; voice: string; project: string };

  // Returns OpenAI's half of the connection, for the page.
  async function start(offer: Offer): Promise<string> {
    try {
      return await begin(offer);
    } catch (error: any) {
      if (!entry) {
        settled = true;
        state = "ended";
        reason = error.message;
        created.resolve();
      }
      throw error;
    }
  }

  async function begin({ sdp, voice, project }: Offer): Promise<string> {
    if (typeof sdp !== "string" || !/^m=audio/m.test(sdp) || !/^m=video/m.test(sdp) || !/H264\/90000/i.test(sdp)) {
      throw new UserError(400, "The page did not offer a microphone and an H.264 screen track.");
    }
    if (!VOICES.includes(voice)) throw new UserError(400, "Unknown voice.");
    if (ledger.left < LIMITS.minToStartUsd) throw overLimit(ledger);
    key = readKey(options.keyPath);
    try {
      // The minimum charge is on disk before OpenAI hears anything.
      entry = ledger.open();
    } catch {
      throw new UserError(500, "The spending file could not be written, so no call was started.");
    }
    log("call.creating");

    // A session that an earlier run could not close for certain is closed first.
    for (const old of ledger.calls.filter((call) => call.state === "unconfirmed" && call.sessionId)) {
      if (await hangup(old.sessionId!)) {
        old.state = "closed";
        ledger.save();
      }
    }

    // Stopped meanwhile: no session exists yet, so none is created. (end() changed the state.)
    if ((state as string) === "ending") {
      ledger.cancel(entry);
      settled = true;
      state = "ended";
      created.resolve();
      throw new UserError(409, reason);
    }

    let failure: UserError | undefined;
    let answer: unknown;
    try {
      const response = await post("/v1/live/sessions", { session: sessionConfig(voice, project), transport: { type: "webrtc", sdp } });
      const body: any = await response.json().catch(() => null);
      if (response.status >= 400 && response.status < 500) {
        ledger.cancel(entry);
        const code = safeCode(body?.error?.code) ?? safeCode(body?.error?.type);
        log("call.refused", { status: response.status, code, param: safeCode(body?.error?.param) });
        const why: Record<number, string> = {
          401: "OpenAI rejected the API key.",
          403: "This API key may not use GPT-Live.",
          404: "OpenAI did not find gpt-live-1.2 for this key.",
          429: "OpenAI refused the call: no credit left or too many requests.",
        };
        failure = new UserError(502, `${why[response.status] ?? "OpenAI refused the call."} (${response.status}${code ? ` ${code}` : ""})`);
      } else if (typeof body?.session?.id !== "string") {
        failure = new UserError(502, `OpenAI gave no usable answer (${response.status}).`);
      } else {
        sessionId = entry.sessionId = body.session.id;
        answer = body.transport?.sdp;
        ledger.save();
      }
    } catch (error: any) {
      failure = new UserError(502, `Could not reach OpenAI (${error?.name === "TimeoutError" ? "timeout" : "connection failed"}).`);
    }

    if (failure) {
      if (entry.state !== "refused") {
        // Unknown whether a session exists, so count what it can cost.
        charge();
        ledger.finish(entry, false);
      }
      settled = true;
      state = "ended";
      reason = failure.message;
      log("call.failed", { reason });
      created.resolve();
      throw failure;
    }
    log("call.created");
    created.resolve();
    // Stopped while OpenAI was answering. (end() changed the state meanwhile.)
    if ((state as string) === "ending") throw new UserError(409, reason);
    if (typeof answer !== "string" || !videoAccepted(answer)) {
      await end("OpenAI declined the screen video, so the call was stopped.");
      throw new UserError(502, reason);
    }
    state = "running";
    void attach();
    return answer;
  }

  // The control connection. OpenAI calls it a sideband.
  async function attach(): Promise<void> {
    for (let failures = 0; state === "running"; ) {
      const opened = await new Promise<boolean>((done) => {
        const url = `${apiBase.replace(/^http/, "ws")}/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`;
        // Node's own WebSocket takes headers here; the types do not know it.
        const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } } as any);
        let ok = false;
        const slow = setTimeout(() => {
          socket.close();
          done(ok);
        }, 5_000);
        socket.onopen = () => {
          clearTimeout(slow);
          ok = true;
          control = socket;
          log("control.open");
          options.onOpen();
        };
        socket.onmessage = ({ data }) => {
          let event: any;
          try {
            event = JSON.parse(data);
          } catch {
            log("control.unreadable");
            return;
          }
          receive(event);
        };
        socket.onclose = () => {
          clearTimeout(slow);
          if (control === socket) control = undefined;
          done(ok);
        };
      });
      if (state !== "running") return;
      failures = opened ? 1 : failures + 1;
      // Without this connection a pause can be missed, so count full price until OpenAI says otherwise.
      standby = false;
      log("control.lost", { failures });
      if (failures > 4) {
        void end("The control connection to OpenAI was lost.");
        return;
      }
      await sleep(times.retryMs * failures);
    }
  }

  function receive(event: any): void {
    const type = event?.type;
    // Copies of the audio and of screen images also arrive here. They are dropped unread.
    if (/^session\.(input_audio\.append|output_audio\.delta|delegation\.video\.delta)$/.test(type)) return;
    // After a reconnect the last 3 seconds are sent again.
    if (event.event_id) {
      if (seen.has(event.event_id)) return;
      seen.add(event.event_id);
    }
    const number = (value: unknown) => (Number.isFinite(value) ? value : undefined);
    log("openai", {
      type: safeCode(type) ?? "unknown",
      start_ms: number(event.start_ms),
      end_ms: number(event.end_ms),
      usage: usageOnly(event.usage),
      context: number(event.context_window?.usage_ratio),
      reason: safeCode(event.reason),
      code: safeCode(event.error?.code),
      param: safeCode(event.error?.param),
    });
    if (type === "session.paused" || type === "session.resumed") {
      charge();
      standby = type === "session.paused";
    }
    if (type === "session.usage.updated") takeUsage(usageOnly(event.usage));
    if (type === "session.closed") sessionClosed(event);
    options.onEvent(event);
  }

  function send(event: object): boolean {
    if (control?.readyState !== WebSocket.OPEN) return false;
    control.send(JSON.stringify({ event_id: `pi_${++sent}`, ...event }));
    return true;
  }

  // From the control connection, or from the page's own channel.
  function sessionClosed(event: { usage?: unknown; reason?: string }): void {
    takeUsage(usageOnly(event.usage));
    closedSeen = true;
    closed.resolve(true);
    const why: Record<string, string> = {
      expired: "OpenAI ended the call: time limit.",
      content: "OpenAI ended the call: safety filter.",
      connection_lost: "The connection to OpenAI was lost.",
      remote_hangup: "The window hung up.",
    };
    void end(why[event.reason ?? ""] ?? "OpenAI ended the call.");
  }

  // Ends the session at OpenAI. Safe to call more than once.
  function end(why: string): Promise<void> {
    ending ??= (async () => {
      if (state === "ended") return;
      const wasRunning = state === "running";
      state = "ending";
      reason = why;
      log("call.ending", { reason });
      if (!wasRunning) await created.promise;
      if (settled) return;
      let confirmed = closedSeen;
      if (!confirmed && send({ type: "session.close" })) {
        confirmed = await Promise.race([closed.promise, sleep(times.closeWaitMs).then(() => false)]);
      }
      if (!confirmed) {
        askPage = true; // the page closes over its own channel as well
        confirmed = await Promise.race([closed.promise, hangup(sessionId)]);
        // Give the final usage event a moment to arrive.
        if (confirmed && control) await Promise.race([closed.promise, sleep(1_000)]);
      }
      try {
        charge();
        ledger.finish(entry!, confirmed);
      } catch {
        log("ledger.failed");
      }
      settled = true;
      state = "ended";
      key = undefined;
      control?.close();
      if (!confirmed) reason += " OpenAI did not confirm the end. Check usage in the OpenAI dashboard.";
      log("call.ended", { confirmed, usd: entry!.usd, todayUsd: ledger.today, usage });
      if (wasRunning) options.onEnd(reason);
    })();
    return ending;
  }

  return {
    start,
    end,
    send,
    charge,
    sessionClosed,
    status: () => ({ state, reason, standby, askPage, control: Boolean(control), seconds: Math.round(activeSeconds + standbySeconds), usd: entry?.usd ?? 0 }),
  };
}

export const overLimit = (ledger: Ledger) =>
  new UserError(402, `The live call reached today's ${dollars(LIMITS.dailyUsd)} limit: only ${dollars(ledger.left)} is left. It works again tomorrow.`);
