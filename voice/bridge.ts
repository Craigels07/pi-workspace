// The bridge: a program of its own that holds the API key. The page, the Herdr panel and Pi each have
// a private channel with its own token, and none of them ever sees the key.
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createSocketServer, type AddressInfo, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { type Call, createCall, dollars, overLimit, UserError } from "./call.ts";
import { Ledger } from "./ledger.ts";
import { LIMITS } from "./limits.ts";
import { type FromPi, readLines, sendLine, type ToPi, voicePaths } from "./link.ts";
import { screenNote } from "./session.ts";
import { aboutScreen, clip, courtesy, forSpeech, pieces, stopRequest, Transcript } from "./words.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const newToken = () => randomBytes(24).toString("base64url");
const same = (given: unknown, wanted: string) => {
  const [a, b] = [Buffer.from(String(given ?? "")), Buffer.from(wanted)];
  return a.length === b.length && timingSafeEqual(a, b);
};

const TIMES = {
  closeWaitMs: 6_000,
  createTimeoutMs: 25_000,
  retryMs: 700,
  settleMs: 700, // quiet time before "stop the task" counts
  quietMs: 1_500, // quiet time before a request counts as finished
  speechMs: 15_000, // the longest wait for that
  wordsMs: 5_000, // transcripts can arrive after the delegation they belong to
  answerMs: 10_000, // Pi answers at once, unless it hangs
  noteMs: 6_000, // after this, GPT-Live hears that words did not reach Pi
  confirmMs: 2_000, // a result this quick needs no "Pi has the request"
  remindMs: 60_000, // for a request that waits for a click
  soundGapMs: 5_000, // news this close together makes one sound
  frameWaitMs: 3_000,
  holdMs: 800, // how long the page's sign of life is held, to answer at once when something changes
  panelHoldMs: 25_000,
  lingerMs: 3_000, // for the page to fetch the reason of the end
};

export function createBridge(options: {
  home: string;
  port: number;
  apiBase: string;
  openWindow(url: string): void;
  onEnd(reason: string): void;
  limits?: Partial<typeof LIMITS>;
  times?: Partial<typeof TIMES>;
}) {
  const paths = voicePaths(options.home);
  const limits = { ...LIMITS, ...options.limits };
  const times = { ...TIMES, ...options.times };
  const pageToken = newToken();
  const panelToken = newToken();
  const piToken = newToken();
  let origin = "";
  let ledger: Ledger;
  let locked: Server | undefined;
  let call: Call | undefined;
  let callId = "";
  let ended: Promise<void> | undefined;

  let pi: { socket: Socket; project: string } | undefined;
  let piState = { working: false, text: "" };
  let subagents = { running: 0, spoken: false };
  let ask: { id: string; text: string; kinds: string[]; stops: boolean; cut: boolean } | undefined;
  let reminder: { request?: string; at: number; done: boolean } | undefined; // about the click
  let result = ""; // the newest one, for the panel

  let awake = false; // between session.resumed and session.paused
  let speaking = false;
  let sharing = false;
  let surface = ""; // what is shared: monitor, window or browser (a tab)
  let muted = false;
  let screenPaused = false;
  let pageSeen = false;
  let lastBeat = Date.now();
  let lastWords = Date.now();
  let startedAt = Date.now();

  function log(event: string, fields: object = {}): void {
    try {
      appendFileSync(paths.log, `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`, { mode: 0o600 });
    } catch {
      // The log is a help, not a need.
    }
  }

  // ---- State for the panel and the page ----

  const round = (usd: number) => Math.round(usd * 100) / 100;

  function panel() {
    const status = call?.status();
    const state = status?.state ?? "none";
    const mode =
      state === "none" || state === "ended" ? "waiting"
      : state === "creating" ? "connecting"
      : state === "ending" ? "ending"
      : speaking ? "speaking"
      : muted ? "muted"
      : awake ? "listening"
      : "standby";
    return {
      call: state,
      project: pi?.project ?? null,
      mode,
      muted,
      screen: screenPaused ? "paused" : sharing ? "on" : "off",
      surface,
      working: piState.working,
      activity: piState.text,
      subagents: subagents.running,
      result,
      finished: held.some(({ done }) => done), // a result that the owner has not heard
      ask: ask ?? null,
      callUsd: round(status?.usd ?? 0),
      todayUsd: round(ledger.today),
      limitUsd: LIMITS.dailyUsd,
    };
  }

  // For the call window: what Pi does with the newest spoken request, in the owner's words. No more than the panel
  // shows or the owner has said and heard, and without the number that an answer to a question needs.
  let last = { request: "", outcome: "", result: "" }; // the newest one that is no longer open
  function work() {
    const newest = [...requests.values()].at(-1);
    const busy = piState.working || requests.size > 0 || subagents.running > 0;
    return {
      state: ask ? "waiting" : busy ? "working" : last.outcome || "idle",
      request: clip(newest?.text ?? last.request, 300),
      open: newest !== undefined,
      activity: piState.working ? piState.text : "",
      subagents: subagents.running,
      result: newest ? "" : last.result,
      unheard: held.some(({ done }) => done),
      ask: ask ? { text: ask.text, kinds: ask.kinds, stops: ask.stops, cut: ask.cut } : null,
    };
  }

  let revision = 0;
  let shown = "";
  let wake = Promise.withResolvers<void>();
  // Tell those who wait, if there is something new.
  function changed(): void {
    const now = JSON.stringify([panel(), work(), frameWanted, sounds, call?.status().askPage]);
    if (now === shown) return;
    shown = now;
    revision++;
    wake.resolve();
    wake = Promise.withResolvers();
  }
  async function newer(than: number, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (revision === than && !ended && Date.now() < end) await Promise.race([wake.promise, sleep(end - Date.now())]);
  }

  // ---- What GPT-Live is told ----

  const talk = new Transcript();
  // What Pi has not finished. announced: the owner has heard that it is on its way, or waits for a click.
  const requests = new Map<string, { delegation: string | null; announced: boolean; text: string }>();
  const newestDelegation = () => [...requests.values()].at(-1)?.delegation ?? null;
  let held: Array<{ text: string; done: boolean }> = []; // what nobody has heard yet
  let screenChanged = false;
  let lastProgress = 0;
  const live = () => awake && call?.status().control === true;

  function tell(kind: "thinking" | "commentary" | "instructions", delegation: string | null, content: string): boolean {
    return call?.send({ type: `session.${kind}.append`, delegation_id: delegation, content: clip(content, limits.updateBytes) }) ?? false;
  }

  // Say it now, or keep it until the owner and the connection are back. done: this is a result.
  function announce(text: string, delegation: string | null, done = false): void {
    if (!live()) held.push({ text, done });
    else for (const part of pieces(text, limits.updateBytes, limits.updatesPerResult)) tell("commentary", delegation, part);
  }

  // In standby nobody hears the voice, so the page makes a short sound. sounds: how many so far.
  let sounds = 0;
  let lastSound = -Infinity;
  function sound(): void {
    if (awake || speaking || muted || ended || call?.status().state !== "running") return;
    if (Date.now() - lastSound < times.soundGapMs) return;
    lastSound = Date.now();
    sounds++;
  }

  // What waited for the connection or for the owner's voice.
  function catchUp(): void {
    if (!live()) return;
    if (screenChanged && tell("instructions", null, screenNote(!screenPaused && sharing))) screenChanged = false;
    if (held.length) {
      const intro = "The person has not heard this yet. Tell them once, briefly: ";
      const room = Math.floor((limits.updateBytes - intro.length) / held.length) - 1;
      if (tell("commentary", null, intro + held.map(({ text }) => clip(text, room)).join(" "))) held = [];
    }
  }

  function onEvent(event: any): void {
    const type = event.type;
    if (type === "session.input_transcript.delta" || type === "session.output_transcript.delta") {
      const who = type === "session.input_transcript.delta" ? "owner" : "voice";
      lastWords = Date.now();
      if (who === "owner" && (!talk.fresh() || lastWords - lastOwnerWord >= times.quietMs)) {
        began = lastWords;
        talk.leaveApart();
      }
      talk.add(who, String(event.delta ?? ""), Number(event.start_ms) || 0, Number(event.end_ms) || 0);
      if (who === "owner") {
        // Late words of a request that was already refused.
        if (Number(event.start_ms) < refusedUntil) dropping = true;
        ownerSpoke();
        // Words from the owner mean that the standby is over, even if OpenAI's event is missing.
        if (!awake) {
          awake = true;
          catchUp();
        }
      }
    } else if (type === "session.delegation.created" && typeof event.delegation?.id === "string") {
      // Calls off the automatic "on it", as OpenAI's guide describes. Whether Pi gets this is not decided yet.
      tell("thinking", event.delegation.id, "");
      const session = pi;
      handing++;
      enqueue(() => handOver(event.delegation.id, Number(event.offset_ms), session).finally(() => handing--));
    } else if (type === "session.paused") {
      awake = false;
    } else if (type === "session.resumed") {
      awake = true;
      catchUp();
    }
    changed();
  }

  // ---- The owner's requests ----

  let lastOwnerWord = 0;
  let began = 0; // when the owner's current words began
  let handing = 0; // hand-overs from GPT-Live that are not settled yet
  let passed = { text: "", until: -Infinity }; // the newest words that Pi has, and their end on the session's timeline
  let noted = 0; // the last word that GPT-Live got a note about
  let settling: NodeJS.Timeout | undefined;
  let quieting: NodeJS.Timeout | undefined;
  let stopHeard = 0;
  let dropping = false; // the rest of the current sentence must not become a request
  let refusedUntil = -Infinity; // on the session's timeline
  let instead = false; // "stop the task and ...": the rest is a request of its own

  function ownerSpoke(): void {
    lastOwnerWord = Date.now();
    clearTimeout(settling);
    clearTimeout(quieting);
    settling = setTimeout(checkStop, times.settleMs);
    quieting = setTimeout(ownerFinished, times.quietMs);
  }

  function ownerFinished(): void {
    if (dropping) {
      talk.take();
      dropping = instead = false;
    }
    const [session, last] = [pi, lastOwnerWord];
    // Pi decides whether this continues a request. In the queue, so that nothing overtakes. If they speak again
    // before its turn comes, this runs again at the end of that.
    enqueue(async () => {
      const text = talk.fresh();
      if (!text || lastOwnerWord !== last || (courtesy(text) && !instead)) return;
      await pass(newestDelegation(), instead, session);
    });
  }

  let stops = 0;
  function stopPi(): void {
    stops++;
    toPi({ type: "stop" });
  }

  // "Stop the task" works on its own, whether GPT-Live hands it over or not.
  function checkStop(): void {
    const line = talk.lines.findLast(({ who, used }) => who === "owner" && !used) as { text: string; stopped?: boolean } | undefined;
    const found = line && !line.stopped && stopRequest(line.text);
    if (!found) return;
    line.stopped = true;
    if (found === "only") talk.take();
    else instead = true;
    stopHeard = Date.now();
    stopPi();
  }

  // One at a time, so that Pi gets everything in the order in which it was said.
  let queue = Promise.resolve();
  let queued = 0;
  function enqueue(work: () => Promise<void>): void {
    queued++;
    queue = queue.then(work).catch(() => log("request.failed")).finally(() => void queued--);
  }

  // Pi's session shows what was said. Half a second more than a request needs, so that its words come only once.
  function showTalk(all = false): void {
    for (const line of talk.untold(all ? Infinity : Date.now() - times.quietMs - 500, !all && queued > 0)) toPi({ type: "said", ...line });
  }

  const over = () => ended !== undefined || call?.status().state !== "running";
  function moved(delegation: string | null, session: typeof pi): boolean {
    if (pi === session) return false;
    announce("The live call moved to another session, so this was not started. Ask the person to say it again.", delegation);
    return true;
  }

  // GPT-Live hands over a request. session: the one that was linked at that moment.
  async function handOver(delegation: string, offset: number, session: typeof pi): Promise<void> {
    // Words from the microphone that no request has used, and that belong to this one.
    const newWords = () => {
      if (!talk.fresh()) return false;
      const lastWord = talk.lines.findLast(({ who, used }) => who === "owner" && !used)!.end;
      return (Number.isFinite(offset) ? offset - lastWord : Date.now() - lastOwnerWord) <= 30_000;
    };
    const start = Date.now();
    for (;; await sleep(20)) {
      if (over() || moved(delegation, session)) return;
      const waited = Date.now() - start;
      if (dropping || newWords()) {
        if (!dropping && Date.now() - lastOwnerWord >= times.quietMs) break;
        if (waited < times.speechMs) continue;
        // Half a request can mean the opposite of the whole one.
        talk.take();
        dropping = true;
        log("request.refused", { why: "long" });
        announce("This was not started, because the request did not come to an end. Ask the person to say it again in fewer words.", delegation);
        return;
      }
      if (waited < times.wordsMs) continue;
      // GPT-Live can also hand over something it only saw. Without new words from the microphone, nothing starts.
      if (Date.now() - stopHeard < 10_000) {
        tell("thinking", delegation, "This was the request to stop the task. Pi has been told.");
        return;
      }
      // Handed over twice: Pi has the words that this was about. If others are late, they get a note later.
      if (offset - passed.until < 10_000) {
        tell("thinking", delegation, `Pi already has: "${clip(passed.text, 250)}" If the person asked for something else, ask them to say it again.`);
        return;
      }
      log("request.refused", { why: "no words" });
      talk.take();
      if (Number.isFinite(offset)) refusedUntil = offset;
      announce("I did not catch that, please say it again.", delegation);
      return;
    }
    checkStop();
    if (talk.fresh()) await pass(delegation, true, session);
  }

  // Gives the owner's words to Pi, and waits for what became of them.
  let asking: { id: string; settled: (as?: Extract<FromPi, { type: "took" }>["as"]) => void } | undefined;
  async function pass(delegation: string | null, handed: boolean, session: typeof pi): Promise<void> {
    if (over() || moved(delegation, session)) return;
    if (!pi) {
      announce("Pi is not connected, so this was not started.", delegation);
      return;
    }
    const { text, earlier, used, end, undo, passed: becameRequest } = talk.take();
    const request: Extract<ToPi, { type: "request" }> = { type: "request", id: newToken(), at: instead ? Date.now() : began, handed, text, earlier, lines: used };
    instead = false;
    if (aboutScreen(text) && (handed || requests.size > 0)) {
      const before = stops;
      const image = await newestFrame();
      if (image) request.image = image.toString("base64");
      else if (screenPaused || !sharing) request.note = "The screen is not shared right now, so there is no picture of it.";
      else request.note = "The picture of the screen did not arrive, so none is attached.";
      if (stops !== before || over() || moved(delegation, session)) return; // while it waited for the picture
    }
    const answered = Promise.withResolvers<void>();
    asking = {
      id: request.id,
      settled(as) {
        asking = undefined;
        answered.resolve();
        clearTimeout(silent);
        if (as === "unused" || as === "leftover") return undo(as === "leftover");
        if (as) passed = { text, until: end };
        if (as && as !== "dropped") becameRequest();
        if (as === "dropped") announce("That belonged to a request that was stopped or not confirmed, so it was not passed on.", delegation);
        const newest = [...requests.values()].at(-1);
        if (as === "joined" && newest) newest.text += ` ${text}`;
        if (as !== "new" && as !== "addition") return;
        requests.set(request.id, { delegation, announced: as === "addition", text: as === "addition" && newest ? `${newest.text} ${text}` : text });
        lastProgress = 0;
        log("request", { image: Boolean(request.image), as });
      },
    };
    toPi(request);
    const silent = setTimeout(() => announce("Pi is not answering.", delegation), times.answerMs).unref();
    await answered.promise;
    moved(delegation, session);
  }

  // The page sends one picture, only when asked. It is never stored.
  let frameWanted = 0;
  let frames = 0;
  let frame = Promise.withResolvers<Buffer>();
  async function newestFrame(): Promise<Buffer | undefined> {
    if (screenPaused || !sharing) return;
    frame = Promise.withResolvers();
    frameWanted = ++frames;
    changed();
    const image = await Promise.race([frame.promise, sleep(times.frameWaitMs).then(() => undefined)]);
    frameWanted = 0;
    return image;
  }

  // ---- Pi ----

  const toPi = (message: ToPi) => pi && sendLine(pi.socket, message);

  function link(socket: Socket, project: string): void {
    const before = pi;
    const speakingNow = Date.now() - lastOwnerWord < times.quietMs;
    const lost = speakingNow && requests.size > 0 && handing === 0 && talk.fresh() !== "";
    showTalk(true); // to the old session
    pi = { socket, project };
    piState = { working: false, text: "" };
    subagents = { running: 0, spoken: false };
    ask = reminder = undefined;
    result = "";
    last = { request: "", outcome: "", result: "" };
    requests.clear();
    held = [];
    sendLine(socket, { type: "linked" });
    if (before) {
      sendLine(before.socket, { type: "moved" });
      before.socket.end();
      // What was said to the other session stays there, and so does a sentence that is still being spoken.
      talk.clear();
      passed = { text: "", until: -Infinity };
      dropping = speakingNow;
      asking?.settled();
      tell("thinking", null, `The live call moved to another Pi session, in the project "${project}". Earlier requests and results belong to the old one.`);
      if (lost) announce("The live call moved to another session, so what the person was just saying was not passed on. Ask them to say it again.", null);
    }
    changed();
  }

  const connected = new Set<Socket>();
  function piConnected(socket: Socket): void {
    let project: string | undefined;
    connected.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => {
      connected.delete(socket);
      if (pi?.socket === socket) void end("The Pi session was closed.");
    });
    readLines(socket, (message: FromPi) => {
      if (ended) return; // the last message is on its way to Pi
      if (project === undefined) {
        if (message.type !== "hello" || !same(message.token, piToken)) {
          socket.destroy();
          return;
        }
        // A folder name also reaches the instructions, so only plain characters.
        project = String(message.project).replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 60) || "project";
        if (pi) sendLine(socket, { type: "busy", project: pi.project });
        else link(socket, project);
      } else if (message.type === "move" && pi?.socket !== socket) {
        link(socket, project);
      } else if (message.type === "off") {
        void end("You ended it in Pi.");
      } else if (pi?.socket === socket) {
        fromPi(message);
      }
    });
  }

  function fromPi(message: FromPi): void {
    if (message.type === "activity") {
      piState = { working: message.working, text: clip(String(message.text), 200) };
      const delegation = newestDelegation();
      if (message.working && delegation && live() && Date.now() - lastProgress >= limits.progressMs) {
        lastProgress = Date.now();
        tell("thinking", delegation, `Pi has not finished yet. It is ${piState.text}.`);
      }
    } else if (message.type === "subagents") {
      subagents = { running: Number(message.running) || 0, spoken: message.spoken === true };
    } else if (message.type === "took") {
      if (message.id === asking?.id) asking.settled(message.as);
    } else if (message.type === "given") {
      if (Array.isArray(message.ids)) talk.given(message.ids);
    } else if (message.type === "started") {
      const request = requests.get(message.id);
      if (!request || request.announced) return;
      setTimeout(() => {
        if (requests.get(message.id) !== request || request.announced || !live()) return;
        request.announced = true;
        tell("commentary", request.delegation, "Pi has the request.");
      }, times.confirmMs);
    } else if (message.type === "result") {
      const request = requests.get(message.id);
      const delegation = request?.delegation;
      if (requests.delete(message.id) || message.id === "") lastWords = Date.now(); // the idle time starts when Pi is done
      if (message.outcome === "ignored") tell("thinking", delegation ?? null, "The person told Pi to ignore this addition. The task goes on.");
      const text = forSpeech(String(message.text));
      if (message.outcome !== "ignored") last = { request: request?.text ?? last.request, outcome: message.outcome, result: clip(text, 300) };
      if (!text) return changed(); // another request in the same run carries the answer
      result = clip(text, 300);
      announce({ done: "", failed: "Pi could not finish this. ", refused: "Not done. ", ignored: "" }[message.outcome] + text, delegation ?? null, true);
      if (message.outcome !== "refused") sound(); // the owner has just clicked "no"
    } else if (message.type === "stopped") {
      if (requests.size > 0) lastWords = Date.now();
      const why = message.why ?? (message.working ? "The task was stopped." : "Pi was not working on anything.");
      if (message.working || requests.size > 0) last = { request: [...requests.values()].at(-1)?.text ?? last.request, outcome: "stopped", result: clip(forSpeech(why), 300) };
      requests.clear();
      announce(why, null, true);
    } else if (message.type === "ask") {
      const text = String(message.text);
      ask = { id: String(message.id), text: text.slice(0, 380), kinds: message.kinds.map(String), stops: message.stops === true, cut: text.length > 380 };
      // Asked again with the rest of the sentence: the owner has heard it already.
      const request = requests.get(message.request ?? "");
      if (!request || reminder?.request !== message.request) {
        reminder = { request: message.request, at: Date.now(), done: false };
        announce("This needs the person's click first, in Herdr or in Pi. Saying yes is not enough.", request?.delegation ?? newestDelegation());
      }
      if (request) request.announced = true;
      sound();
    } else if (message.type === "asked" && ask?.id === message.id) {
      ask = undefined;
    }
    changed();
  }

  // ---- The end ----

  // Voice as a whole ends with the call.
  function end(reason: string): Promise<void> {
    ended ??= (async () => {
      clearTimeout(settling);
      clearTimeout(quieting);
      // From now on nobody can join. A new bridge starts once this one is gone.
      if (locked) for (const file of [paths.panelLink, paths.piLink]) rmSync(file, { force: true });
      await call?.end(reason);
      const why = call?.status().reason || reason;
      showTalk(true);
      toPi({ type: "ended", reason: why });
      wake.resolve();
      log("voice.ended", { reason: why });
      await sleep(times.lingerMs);
      close();
      options.onEnd(why);
    })();
    return ended;
  }

  function close(): void {
    clearInterval(watch);
    for (const socket of connected) socket.end();
    http.close();
    http.closeAllConnections();
    sockets.close();
    locked?.close();
  }

  let lastLook = Date.now();
  const watch = setInterval(() => {
    const now = Date.now();
    const gap = now - lastLook;
    lastLook = now;
    if (!ledger || !origin || ended) return;
    if (gap >= limits.heartbeatMs) return void end("The computer was asleep, so the live call ended.");
    const quiet = now - lastBeat;
    if (quiet >= (pageSeen ? limits.heartbeatMs : limits.openingMs)) {
      void end(pageSeen ? "The call window stopped answering." : "The call window did not open.");
      return;
    }
    if (!pi && now - startedAt >= limits.openingMs) return void end("No Pi session connected.");
    showTalk();
    // A spoken task that Pi or its subagents still work on keeps the call open, in standby.
    const busy = (piState.working && requests.size > 0) || subagents.spoken;
    if (!busy && now - lastWords >= limits.idleMs) {
      return void end(`The live call ended after 10 minutes without a word.${ask ? " One request was still waiting for your click and was not started." : ""}`);
    }
    if (call?.status().state !== "running") return;
    // Once, after a minute, or just before standby starts, because nobody would hear it there.
    const quietSince = Math.max(lastWords, reminder?.at ?? 0);
    const due = reminder && (now - reminder.at >= times.remindMs || now - quietSince >= (limits.standbySeconds - 5) * 1000);
    if (ask && reminder && !reminder.done && due && live()) {
      reminder.done = tell("commentary", null, "One request still waits for the person's click, in Herdr or in Pi.");
    }
    // Words during a spoken task that nobody took for a request. This note would cancel OpenAI's automatic
    // "on it", so it waits until no hand-over is open.
    const left = talk.fresh();
    if (requests.size > 0 && left && !courtesy(left) && now - lastOwnerWord >= times.noteMs && noted !== lastOwnerWord && handing === 0 && live()) {
      noted = lastOwnerWord;
      tell("thinking", null, "These words did not reach Pi. If they were meant for Pi, hand them over or ask.");
    }
    try {
      call.charge();
    } catch {
      void end("The spending file could not be written.");
      return;
    }
    if (ledger.today >= limits.dailyUsd - limits.stopMarginUsd) void end(`The live call reached today's ${dollars(limits.dailyUsd)} limit.`);
    else if (now - startedAt >= limits.callMs) void end("The call reached 60 minutes.");
    changed();
  }, 250);

  // ---- The page and the panel ----

  function setMuted(on: unknown): void {
    muted = on === true;
  }
  function setScreenPaused(paused: boolean): void {
    if (paused === screenPaused) return;
    screenPaused = paused;
    screenChanged = true;
    catchUp();
  }

  const pageState = () => {
    const status = call?.status();
    return {
      call: status && { id: callId, state: status.state, reason: status.reason, askPage: status.askPage, control: status.control, seconds: status.seconds, usd: status.usd },
      muted,
      screenPaused,
      frameWanted,
      sounds,
      todayUsd: ledger.today,
      limitUsd: LIMITS.dailyUsd,
      project: pi?.project ?? null,
      pi: work(),
      over: Boolean(ended),
    };
  };

  let toldPage = -1;
  const pageRoutes: Record<string, (body: any, url: URL) => Promise<object> | object> = {
    async "/page/start"({ sdp, voice }) {
      if (ended) throw new UserError(409, "The live call is ending.");
      if (!pi) throw new UserError(409, "This window is not connected to a Pi session. Type /live in Pi again.");
      if (call && call.status().state !== "ended") throw new UserError(409, "A call is already running.");
      startedAt = lastWords = Date.now();
      callId = newToken(); // set before the first wait, so that a second Start cannot slip in
      const mine = (call = createCall({ ledger, keyPath: paths.key, apiBase: options.apiBase, times, log, onEvent, onOpen: catchUp, onEnd: (why) => void end(why) }));
      changed();
      return { sdp: await mine.start({ sdp, voice, project: pi.project }), callId };
    },
    // Sent all the time, as the page's sign of life.
    async "/page/beat"(body) {
      speaking = body.speaking === true;
      surface = ["monitor", "window", "browser"].includes(body.surface) ? body.surface : "";
      if ((body.sharing === true) !== sharing) {
        sharing = !sharing;
        screenChanged = true;
        catchUp();
      }
      // The page saw the final event on its own channel.
      if (body.closed && body.callId === callId && call?.status().state !== "ended") call?.sessionClosed(body.closed);
      changed();
      await newer(toldPage, times.holdMs);
      toldPage = revision;
      return pageState();
    },
    async "/page/stop"({ callId: id, reason }) {
      const why: Record<string, string> = {
        user: "You ended the live call.",
        window: "The call window was closed.",
        connection: "The live call's connection failed.",
        video: "OpenAI declined the screen video, so the call was stopped.",
      };
      // The id is absent when the page gives up while the call is still being created.
      if (!id || id === callId) {
        void end(why[reason] ?? why.user);
        await call?.end(why[reason] ?? why.user);
      }
      return pageState();
    },
    "/page/mute"({ on }) {
      setMuted(on);
      return pageState();
    },
    "/page/screen"({ paused }) {
      setScreenPaused(paused === true);
      return pageState();
    },
  };

  const panelActions: Record<string, (action: any) => void> = {
    mute: ({ on }) => setMuted(on),
    screen: ({ on }) => setScreenPaused(on !== true),
    stop: stopPi,
    end: () => void end("You ended the live call in Herdr."),
    answer: ({ id, choice }) => {
      if (!ask || ask.id !== id || !["yes", "no", "ignore"].includes(choice)) return;
      if (choice === "yes" && ask.cut) return; // nobody approves what they cannot see in full
      ask = undefined;
      toPi({ type: "answer", id, choice });
    },
  };

  async function read(request: IncomingMessage, limit: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of request) {
      size += part.length;
      if (size > limit) throw new UserError(413, "Request too large.");
      parts.push(part);
    }
    return Buffer.concat(parts);
  }

  async function readJson(request: IncomingMessage): Promise<any> {
    try {
      return JSON.parse((await read(request, 200_000)).toString() || "{}") ?? {};
    } catch (error) {
      throw error instanceof UserError ? error : new UserError(400, "Bad request.");
    }
  }

  const http = createServer(async (request, response) => {
    const reply = (status: number, type: string, body: string, extra: object = {}) => {
      response.writeHead(status, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        ...extra,
      });
      response.end(body);
    };
    const json = (status: number, value: object) => reply(status, "application/json", JSON.stringify(value));
    const forbidden = () => new UserError(403, "Forbidden");
    try {
      const url = new URL(request.url ?? "/", origin);
      const from = request.headers.origin;
      const token = request.headers["x-voice-token"];
      if (`http://${request.headers.host}` !== origin) throw forbidden();

      if (request.method === "GET" && url.pathname === "/") {
        // Browsers send no Origin when they open a page, so here the token and Host decide.
        if ((from && from !== origin) || !same(url.searchParams.get("token"), pageToken)) throw forbidden();
        const nonce = randomBytes(16).toString("base64");
        const page = readFileSync(join(import.meta.dirname, "page.html"), "utf8").replaceAll("__NONCE__", nonce).replaceAll("__TOKEN__", pageToken);
        reply(200, "text/html; charset=utf-8", page, {
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; worker-src blob:; connect-src 'self'; media-src 'self' blob: mediastream:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          "Permissions-Policy": "microphone=(self), display-capture=(self), camera=()",
        });
      } else if (url.pathname.startsWith("/panel/")) {
        // Never from a web page: a browser says where it comes from.
        if (/^(https?:|null$)/.test(from ?? "") || !same(token, panelToken)) throw forbidden();
        if (request.method === "GET" && url.pathname === "/panel/state") {
          await newer(Number(url.searchParams.get("since")), times.panelHoldMs);
          json(200, ended ? { on: false } : { on: true, rev: revision, ...panel() });
        } else if (request.method === "POST" && url.pathname === "/panel/do") {
          const action = await readJson(request);
          if (!Object.hasOwn(panelActions, action.do)) throw new UserError(404, "Not found");
          panelActions[action.do](action);
          changed();
          json(200, {});
        } else {
          throw new UserError(404, "Not found");
        }
      } else {
        if (from !== origin || !same(token, pageToken)) throw forbidden();
        if (request.method !== "POST") throw new UserError(404, "Not found");
        lastBeat = Date.now();
        pageSeen = true;
        if (url.pathname === "/page/frame") {
          const image = await read(request, 4_000_000);
          if (!frameWanted || Number(url.searchParams.get("want")) !== frameWanted) throw new UserError(409, "No picture was asked for.");
          frame.resolve(image);
          json(200, {});
          return;
        }
        if (!Object.hasOwn(pageRoutes, url.pathname)) throw new UserError(404, "Not found");
        const answer = await pageRoutes[url.pathname](await readJson(request), url);
        changed();
        json(200, answer);
      }
    } catch (error: any) {
      const known = error instanceof UserError;
      if (!known) log("bridge.error", { name: String(error?.name) });
      if (!response.headersSent) json(known ? error.status : 500, { error: known ? error.message : "The bridge had an internal error." });
      else response.end();
      changed();
    }
  });

  const sockets = createSocketServer(piConnected);
  const listen = (server: Server, ...where: [any]) =>
    new Promise<void>((done, fail) => server.once("error", fail).listen(...where, () => done(server.off("error", fail) as any)));

  async function start(): Promise<void> {
    try {
      for (const folder of [paths.dir, paths.run]) {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const info = lstatSync(folder);
        if (!info.isDirectory() || info.uid !== process.getuid!()) throw new Error(`${folder} is not a folder of yours.`);
        chmodSync(folder, 0o700);
      }
      // One bridge for each owner. The system frees this name even after a crash.
      const lock = createSocketServer((socket) => socket.destroy());
      const name = createHash("sha256").update(paths.dir).digest("hex").slice(0, 32);
      try {
        await listen(lock, `\0pi-workspace-voice-${name}`);
      } catch {
        throw new Error("A live call is already running.");
      }
      locked = lock;
      if ((statSync(paths.log, { throwIfNoEntry: false })?.size ?? 0) > 2_000_000) renameSync(paths.log, `${paths.log}.old`);
      ledger = new Ledger(paths.spend);
      if (ledger.left < limits.minToStartUsd) throw overLimit(ledger);
      try {
        await listen(http as Server, { port: options.port, host: "127.0.0.1" });
      } catch {
        throw new Error(`Another program uses port ${options.port}. Close it, then type /live again.`);
      }
      rmSync(paths.socket, { force: true });
      await listen(sockets, paths.socket);
      const { port } = http.address() as AddressInfo;
      save(paths.piLink, { socket: paths.socket, token: piToken });
      save(paths.panelLink, { port, token: panelToken });
      lastBeat = Date.now();
      origin = `http://127.0.0.1:${port}`;
      log("voice.started");
      options.openWindow(`${origin}/?token=${pageToken}`);
    } catch (error) {
      close();
      throw error;
    }
  }

  // Complete from the first moment that it can be seen.
  function save(file: string, content: object): void {
    writeFileSync(`${file}.tmp`, JSON.stringify(content), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  return {
    start,
    panel,
    stop: end,
    // For the tests: the web server is gone, as after a crash.
    vanish() {
      http.close();
      http.closeAllConnections();
    },
  };
}
