// A bridge with a stand-in for OpenAI, and stand-ins for its three clients: Pi, the panel and the page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBridge } from "../../../voice/bridge.ts";
import { readLines, sendLine, voicePaths } from "../../../voice/link.ts";
import { fakeOpenAI, GOOD_KEY } from "./fake-openai.ts";

export const OFFER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n";
export const CONFIRMED = "Pi has the request.";
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function until<T>(check: () => T | Promise<T>, ms = 8_000): Promise<NonNullable<T>> {
  // Not Date.now: some tests change that clock.
  for (const end = performance.now() + ms; performance.now() < end; await sleep(15)) {
    const value = await check();
    if (value) return value as NonNullable<T>;
  }
  assert.fail(`never true: ${check}`);
}

export function saveKey(home: string): void {
  const { key } = voicePaths(home);
  mkdirSync(dirname(key), { recursive: true });
  writeFileSync(key, `${GOOD_KEY}\n`, { mode: 0o600 });
}

// Acts as the page: the same requests, without sound or pictures.
export function pageClient(url: string) {
  const origin = new URL(url).origin;
  const token = new URL(url).searchParams.get("token")!;
  let timer: NodeJS.Timeout | undefined;
  const page = {
    origin,
    token,
    callId: undefined as string | undefined,
    speaking: false,
    surface: "monitor",
    frame: "SCREEN" as string | undefined,
    seen: {} as any, // the last answer
    async send(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
      const raw = Buffer.isBuffer(body);
      const response = await fetch(origin + path, {
        method: "POST",
        headers: { Origin: origin, "X-Voice-Token": token, ...headers },
        body: raw ? new Uint8Array(body) : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    },
    async beat() {
      const { body } = await page.send("/page/beat", { callId: page.callId, speaking: page.speaking, sharing: true, surface: page.surface });
      page.seen = body;
      if (body.frameWanted && page.frame) await page.send(`/page/frame?want=${body.frameWanted}`, Buffer.from(page.frame));
    },
    keepAlive() {
      let busy = false;
      timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        await page.beat().catch(() => {});
        busy = false;
      }, 50).unref();
    },
    vanish: () => clearInterval(timer),
    async start() {
      const answer = await page.send("/page/start", { sdp: OFFER, voice: "marin" });
      page.callId = answer.body.callId;
      return answer;
    },
  };
  return page;
}

// Acts as the /voice extension.
export async function piClient(home: string, name = "demo", token?: string) {
  const link = JSON.parse(readFileSync(voicePaths(home).piLink, "utf8"));
  const socket = connect(link.socket);
  const got: any[] = [];
  let open = true;
  // Answers for the words it gets, as the extension does. Only accepted ones appear in got.
  const client = { place: ({ handed }: any): string => (handed ? "new" : "unused"), unused: [] as any[], said: [] as any[] };
  readLines(socket, (message) => {
    if (message.type === "said") return void client.said.push(message);
    const as = message.type === "request" ? client.place(message) : "new";
    if (message.type === "request" && as) send({ type: "took", id: message.id, as });
    (["unused", "leftover", "dropped"].includes(as) ? client.unused : got).push(message);
  });
  socket.on("error", () => {}).on("close", () => (open = false));
  const send = (message: object) => sendLine(socket, message);
  send({ type: "hello", token: token ?? link.token, project: name });
  return Object.assign(client, {
    got,
    send,
    socket,
    isOpen: () => open,
    // Takes the first message of this type out of what arrived.
    next: (type: string) =>
      until(() => {
        const i = got.findIndex((message) => message.type === type);
        return i >= 0 && got.splice(i, 1)[0];
      }),
  });
}

export async function panelClient(home: string) {
  const link = JSON.parse(readFileSync(voicePaths(home).panelLink, "utf8"));
  const headers = { "X-Voice-Token": link.token };
  return {
    link,
    state: async (since = -1): Promise<any> => (await fetch(`http://127.0.0.1:${link.port}/panel/state?since=${since}`, { headers })).json(),
    act: async (action: object) => (await fetch(`http://127.0.0.1:${link.port}/panel/do`, { method: "POST", headers, body: JSON.stringify(action) })).status,
  };
}

export async function setup(options: { home?: string; [option: string]: unknown } = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), "voice-"));
  const fake = await fakeOpenAI();
  saveKey(home);
  let url = "";
  let ended: string | undefined;
  const times = { closeWaitMs: 400, retryMs: 30, settleMs: 60, quietMs: 120, wordsMs: 300, confirmMs: 80, frameWaitMs: 400, holdMs: 100, lingerMs: 50 };
  const make = (more: object = {}) =>
    createBridge({ home, port: 0, apiBase: fake.base, openWindow: (address: string) => void (url = address), onEnd: (reason: string) => (ended = reason), times, ...options, ...more });
  const bridge = make();
  await bridge.start();
  return {
    home,
    fake,
    bridge,
    make,
    url: () => url,
    ended: () => ended,
    // A linked Pi, a running call and an open control connection.
    async call() {
      const pi = await piClient(home);
      await pi.next("linked");
      const page = pageClient(url);
      const { status, body } = await page.start();
      assert.equal(status, 200, JSON.stringify(body));
      page.keepAlive();
      await until(() => fake.sockets.size === 1 && bridge.panel().call === "running");
      fake.emit({ type: "session.resumed" });
      const talk = speaker(fake);
      return { pi, page, ...talk, panel: await panelClient(home) };
    },
    async clean() {
      await bridge.stop("test over");
      fake.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// Words and delegations on the session's timeline.
export function speaker(fake: any) {
  let at = 1_000;
  let delegations = 0;
  const updates = (type: string) => fake.commands.filter((command: any) => command.type === `session.${type}.append`);
  const words = (who: "input" | "output", text: string) => {
    fake.emit({ type: `session.${who}_transcript.delta`, delta: text, start_ms: at, end_ms: at + 500 });
    at += 600;
  };
  return {
    owner: (text: string) => words("input", text),
    voice: (text: string) => words("output", text),
    pause: (ms: number) => (at += ms),
    delegate: (id = `item_${++delegations}`) => {
      fake.emit({ type: "session.delegation.created", offset_ms: at, delegation: { id, type: "delegation", target: "client" } });
      return id;
    },
    // What GPT-Live was told, without the empty updates and the confirmations that every request gets.
    sent: (type: string) => updates(type).filter(({ content }: any) => content && content !== CONFIRMED),
    confirmed: () => updates("commentary").filter(({ content }: any) => content === CONFIRMED),
  };
}
