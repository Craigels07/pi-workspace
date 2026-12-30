// The real page in headless Edge against the stand-in for OpenAI. Edge makes a fake microphone, and a
// drawn picture replaces the screen picker. Skipped where Edge is missing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EDGE } from "../voice/edge.ts";
import { startEdge } from "./support/voice/edge.ts";
import { panelClient, piClient, setup as create, sleep, speaker, until } from "./support/voice/helpers.ts";

const FAKE_SCREEN = `
navigator.mediaDevices.getDisplayMedia = async (options) => {
  window.askedFor = options;
  const canvas = document.createElement('canvas');
  canvas.width = 2560; canvas.height = 1600;
  const g = canvas.getContext('2d');
  window.drawScreen = (colour) => { g.fillStyle = colour; g.fillRect(0, 0, 2560, 1600); g.fillStyle = 'black'; g.font = '90px sans-serif'; for (let y = 1; y < 14; y++) g.fillText('Fake screen text line ' + y, 100, y * 110); };
  const stream = canvas.captureStream(5);
  const track = stream.getVideoTracks()[0], settings = track.getSettings.bind(track);
  track.getSettings = () => ({ ...settings(), displaySurface: options.video.displaySurface });
  drawScreen('white'); setTimeout(() => drawScreen('white'), 300);
  return stream;
};
const realMicrophone = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
window.micAsks = [];
navigator.mediaDevices.getUserMedia = async (options) => {
  const ask = { asked: options.audio.echoCancellation };
  micAsks.push(ask);
  if (window.noFullEcho && ask.asked !== true) throw new OverconstrainedError("echoCancellation");
  const stream = await realMicrophone(options);
  ask.got = stream.getAudioTracks()[0].getSettings().echoCancellation;
  return stream;
};`;

let edge: Awaited<ReturnType<typeof startEdge>>;
const skip = !EDGE && "Microsoft Edge is not installed";
before(async () => {
  if (!skip) edge = await startEdge();
});
after(async () => edge?.close());

async function setup() {
  // The bridge's real times, because Edge is slower than a stand-in.
  const made = await create({ times: { lingerMs: 1_500 } });
  const { fake } = made;
  fake.extra = (request: any, response: any) => {
    if (request.url !== "/peer") return false;
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(readFileSync(join(import.meta.dirname, "support/voice/peer.html")));
    return true;
  };
  const peer = await edge.open(`${fake.base}/peer`);
  await until(() => peer.run("typeof accept === 'function'"));
  const video = { on: true };
  fake.answer = (sdp: string) => peer.run(`accept(${JSON.stringify({ sdp, video: video.on })})`);
  const pi = await piClient(made.home);
  await pi.next("linked");
  const page = await edge.open(made.url(), FAKE_SCREEN);
  await until(() => page.run("document.readyState === 'complete' && Boolean(document.getElementById('start'))"));
  const text = (id: string) => page.run(`document.getElementById('${id}').textContent`);
  const click = (id: string) => page.run(`document.getElementById('${id}').click()`);
  const shows = async (id: string, pattern: RegExp, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (pattern.test(await text(id))) return;
    assert.fail(`${id} is "${await text(id)}", wanted ${pattern}. Message: "${await text("message")}"`);
  };
  return {
    ...made, pi, page, peer, video, text, click, shows, ...speaker(fake),
    // Events reach the control connection and the page, as the guide describes.
    emit: async (event: object) => {
      fake.emit(event);
      await peer.run(`emit(${JSON.stringify(event)})`).catch(() => {});
    },
    async begin() {
      await click("start");
      await shows("s-status", /Ready|Listening/);
      await until(() => fake.sockets.size === 1);
    },
  };
}

test("a real call: microphone, steady screen images, a screenshot, and both sets of buttons", { skip, timeout: 120_000 }, async () => {
  const { home, fake, bridge, begin, page, peer, pi, text, click, shows, emit, owner, delegate, clean, ended } = await setup();
  try {
    assert.match(await text("sign"), /not being sent/);
    await begin();
    assert.match(await text("sign"), /is being sent/);
    assert.match(await text("sign"), /whole screen/);
    await until(() => bridge.panel().surface === "monitor");
    await shows("s-tech", /H264.*Control connection: open/);
    assert.equal(await page.run("askedFor.selfBrowserSurface"), "exclude");
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);

    // The screen stands still, yet images keep arriving, scaled down.
    await sleep(3_000);
    const first = await peer.run("stats()");
    await sleep(8_000);
    const later = await peer.run("stats()");
    const rate = (later.video.frames - first.video.frames) / 8;
    assert.ok(rate > 1.5 && rate < 2.5, `${rate} images a second`);
    assert.ok(later.video.w <= 1280 && later.video.h <= 720 && later.video.decoded > 0);

    // Edge removes all sound of the computer from the microphone, not only this page's.
    assert.deepEqual(await page.run("micAsks"), [{ asked: { exact: "all" }, got: "all" }]);
    await shows("s-tech", /all system sound/);

    // Another tab in front: the images keep going.
    await edge.send("Target.activateTarget", { targetId: peer.targetId });
    await until(() => page.run("document.hidden"));
    const h1 = await peer.run("stats()");
    await sleep(5_000);
    const hidden = ((await peer.run("stats()")).video.frames - h1.video.frames) / 5;
    assert.ok(hidden > 1.5, `${hidden} images a second while hidden`);
    await edge.send("Target.activateTarget", { targetId: page.targetId });

    const panel = await panelClient(home);
    await peer.run("voice(true)");
    await shows("s-status", /Speaking/);
    await until(() => bridge.panel().mode === "speaking");
    const a = await peer.run("stats()");
    await sleep(1_500);
    assert.ok((await peer.run("stats()")).audio.bytes > a.audio.bytes + 800, "the microphone keeps sending while the voice plays");
    await peer.run("voice(false)");

    // The screenshot is the newest picture, and a real JPEG.
    await page.run("drawScreen('red')");
    await sleep(700);
    owner("What do you see on my screen?");
    delegate();
    const image = Buffer.from((await pi.next("request")).image, "base64");
    assert.equal(image.subarray(0, 3).toString("hex"), "ffd8ff");
    const [red, green] = await page.run(`(async () => {
      const bytes = Uint8Array.from(atob('${image.toString("base64")}'), (c) => c.charCodeAt(0));
      const b = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const g = new OffscreenCanvas(b.width, b.height).getContext('2d');
      g.drawImage(b, 0, 0);
      return [...g.getImageData(3, 3, 1, 1).data].slice(0, 2);
    })()`);
    assert.ok(red > 200 && green < 60, `${red} ${green}`);

    // Pause and mute from Herdr, then undone in the window.
    await panel.act({ do: "screen", on: false });
    await panel.act({ do: "mute", on: true });
    await shows("sign", /paused/);
    await shows("mute", /Unmute/);
    assert.equal(await page.run("call.mic.getAudioTracks()[0].enabled"), false);
    await sleep(1_000);
    const p1 = await peer.run("stats()");
    await sleep(2_500);
    assert.equal((await peer.run("stats()")).video.frames, p1.video.frames);
    const writtenBefore = await page.run("call.written");
    await click("pause");
    await shows("sign", /is being sent/);
    await click("mute");
    await shows("mute", /^Mute/);
    assert.deepEqual([bridge.panel().muted, bridge.panel().screen], [false, "on"]);
    // The page hands images on again at once. How soon they arrive is up to Edge: during a pause its estimate of
    // the line can drop to 70 kbit/s when the computer is busy, and then the first image takes up to 4.4 s.
    await until(() => page.run(`call.written > ${writtenBefore}`), 1_500);
    await until(async () => (await peer.run("stats()")).video.frames > p1.video.frames + 2, 12_000);

    // A click in the window holds, whatever answer was on its way.
    for (let i = 0; i < 4; i++) {
      await click("mute");
      for (let j = 0; j < 8; j++) {
        assert.equal(await page.run("call.mic.getAudioTracks()[0].enabled"), false);
        await sleep(40);
      }
      await click("mute");
      await until(() => page.run("call.mic.getAudioTracks()[0].enabled"));
    }

    await click("stop");
    await until(ended);
    assert.equal(ended(), "You ended the live call.");
    assert.equal(fake.closed, 1);
  } finally {
    await clean();
  }
});

test("a refused start leaves the window ready for another try", { skip, timeout: 60_000 }, async () => {
  const { fake, bridge, video, click, shows, begin, clean, ended, page } = await setup();
  try {
    video.on = false;
    await click("start");
    await shows("message", /declined the screen video/);
    assert.equal(fake.hangups, 1);
    await sleep(1_500);
    assert.equal(ended(), undefined);
    video.on = true;
    // This time one window instead of the whole screen.
    assert.equal(await page.run("document.querySelector('input[value=window]').disabled"), false);
    await page.run("document.querySelector('input[value=window]').click()");
    // An Edge without full echo cancellation still gets the normal one.
    await page.run("micAsks.length = 0, window.noFullEcho = true");
    await begin();
    assert.deepEqual((await page.run("micAsks")).map(({ asked }: any) => asked), [{ exact: "all" }, true]);
    assert.deepEqual(await page.run("[askedFor.video.displaySurface, askedFor.monitorTypeSurfaces]"), ["window", "exclude"]);
    await shows("sign", /One window is being sent/);
    await until(() => bridge.panel().surface === "window");
    // The window closes: so does the call.
    await sleep(500);
    await page.send("Page.navigate", { url: "about:blank" });
    assert.match(await until(ended, 10_000), /window was closed/);
    assert.equal(fake.closed, 1);
  } finally {
    await clean();
  }
});

test("a lost voice connection ends the call", { skip, timeout: 90_000 }, async () => {
  const { begin, peer, clean, ended } = await setup();
  try {
    await begin();
    await sleep(1_000);
    await peer.run("pc.close()");
    assert.match(await until(ended, 50_000), /connection failed/);
  } finally {
    await clean();
  }
});

test("the page closes the session itself when the bridge disappears", { skip, timeout: 60_000 }, async () => {
  const { fake, begin, bridge, peer, shows, clean } = await setup();
  try {
    await begin();
    await sleep(1_000);
    fake.answerClose = false;
    bridge.vanish();
    await shows("message", /bridge does not answer/);
    assert.ok((await peer.run("got")).some((event: any) => event.type === "session.close"));
    await shows("s-status", /Call ended/);
  } finally {
    fake.answerClose = true;
    await clean();
  }
});

test("the sound in standby is short and soft, and the microphone is off while it plays", { skip, timeout: 90_000 }, async () => {
  const { bridge, begin, page, pi, text, click, shows, emit, owner, delegate, clean } = await setup();
  try {
    await begin();
    // The sound itself, drawn into memory.
    const { peak, end } = await page.run(`(async () => {
      const context = new OfflineAudioContext(1, 48000, 48000);
      ping(context);
      const data = (await context.startRendering()).getChannelData(0);
      return { peak: Math.max(...data.map(Math.abs)), end: data.findLastIndex((v) => Math.abs(v) > 0.0001) / 48 };
    })()`);
    assert.ok(peak > 0.02 && peak < 0.15, `peak ${peak}`);
    assert.ok(end > 100 && end < 500, `${end} ms`);

    // Notes when it plays, and every change of the microphone.
    await page.run(`(() => {
      window.pings = []; window.micLog = [];
      const real = ping;
      ping = (context) => { pings.push({ at: performance.now(), mic: call.mic.getAudioTracks()[0].enabled }); return real(context); };
      setInterval(() => {
        const on = call?.mic.getAudioTracks()[0].enabled;
        if (micLog.at(-1)?.on !== on) micLog.push({ on, at: performance.now() });
      }, 5);
    })()`);
    const pings = () => page.run("pings.length");
    const finish = () => pi.send({ type: "result", id: "any", outcome: "done", text: "It is ready." });
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    owner("Run the tests.");
    delegate();
    const { id } = await pi.next("request");
    await emit({ type: "session.paused" });
    await shows("s-status", /Standby/);
    pi.send({ type: "result", id, outcome: "done", text: "They pass." });
    finish();
    await until(async () => (await pings()) === 1, 8_000);
    assert.match(await text("mute"), /^Mute/, "the button does not flicker");
    await until(() => page.run("call.mic.getAudioTracks()[0].enabled"));
    await sleep(500);
    const [{ at, mic }] = await page.run("pings");
    assert.equal(mic, false);
    const log = await page.run("micLog");
    const back = log.find((entry: any) => entry.on && entry.at > at);
    assert.ok(back.at - at >= 500 && back.at - at < 2_000, `the microphone was off for ${back.at - at} ms`);
    assert.equal(await pings(), 1);
    assert.equal(bridge.panel().mode, "standby");

    // Muting during the sound holds after it.
    await sleep(5_000);
    finish();
    await until(async () => (await pings()) === 2, 8_000);
    await click("mute");
    await sleep(1_500);
    assert.equal(await page.run("call.mic.getAudioTracks()[0].enabled"), false);
    assert.match(await text("mute"), /^Unmute/);
    await click("mute");
    await until(() => page.run("call.mic.getAudioTracks()[0].enabled"));

    // The owner wakes the session: the microphone is back at once.
    await sleep(5_000);
    finish();
    await until(async () => (await pings()) === 3, 8_000);
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    assert.equal(await page.run("call.mic.getAudioTracks()[0].enabled"), true);
  } finally {
    await clean();
  }
});

test("the microphone comes back when the sound fails or the clock is set back, and the page never claims to listen without it", { skip, timeout: 90_000 }, async () => {
  const { begin, page, pi, shows, text, emit, clean } = await setup();
  try {
    await begin();
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    await emit({ type: "session.paused" });
    await shows("s-status", /Standby/);
    await page.run("window.realPing = ping; window.pings = 0; ping = () => { pings++; throw new Error('no sound'); }");
    const micOn = () => page.run("call.mic.getAudioTracks()[0].enabled");
    pi.send({ type: "result", id: "any", outcome: "done", text: "Ready." });
    await until(() => page.run("pings === 1"), 8_000);
    await sleep(1_000);
    assert.equal(await micOn(), true, "after a sound that failed");

    await sleep(4_500);
    await page.run("window.realNow = Date.now; ping = (context) => { pings++; Date.now = () => realNow() - 20_000; return realPing(context); }");
    pi.send({ type: "result", id: "any", outcome: "done", text: "Ready." });
    await until(() => page.run("pings === 2"), 8_000);
    await sleep(2_000);
    assert.equal(await micOn(), true, "after the clock was set back");
    await page.run("Date.now = realNow");

    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    await page.run("call.mic.getAudioTracks()[0].enabled = false; draw()");
    assert.equal(await text("s-status"), "Microphone is off");
    await page.run("call.mic.getAudioTracks()[0].enabled = true; draw()");
    assert.equal(await text("s-status"), "Listening");
    await page.run("call.mic.getAudioTracks()[0].stop(); draw()");
    assert.equal(await text("s-status"), "Microphone is off");
  } finally {
    await clean();
  }
});

// The picture in the preview: the colour of its corner, or none.
const corner = `(() => { const c = $('preview'); return c.width < 20 ? null : [...c.getContext('2d').getImageData(2, 2, 1, 1).data].slice(0, 3).map((v) => (v > 128 ? 1 : 0)).join(''); })()`;

test("the window shows the real state: the word, the drawing and the sound level", { skip, timeout: 90_000 }, async () => {
  const { begin, page, peer, shows, emit, text, click, clean } = await setup();
  try {
    const view = () => page.run("[document.body.dataset.view, $('orb').dataset.state, $('s-status').textContent]");
    // The level behind the drawing, and whether the drawing itself follows it.
    const moves = () => page.run("(async () => { const seen = () => $('orb').querySelector('canvas').toDataURL(); const [frames, before] = [orb.frames, seen()]; await new Promise((go) => setTimeout(go, 400)); return orb.level > 0 && orb.owner + orb.voice > 0.05 && orb.frames - frames > 4 && seen() !== before; })()");
    const silent = () => page.run("orb.level === 0 && orb.owner === 0 && orb.voice === 0");
    assert.deepEqual(await view(), ["before", "off", "Not connected"]);
    assert.equal(await page.run("getComputedStyle($('start')).display !== 'none' && $('start').getBoundingClientRect().height > 40"), true);
    await begin();
    // Without the fake microphone's own beeps.
    await page.run("Object.defineProperty(call.micMeter, 'node', { value: { getFloatTimeDomainData: (data) => data.fill(window.micLevel ?? 0) } })");
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    assert.deepEqual(await view(), ["call", "listening", "Listening"]);
    const empty = await page.run("getComputedStyle($('lines'), '::before').content");
    assert.match(empty, /also in your Pi session/);
    assert.doesNotMatch(await page.run("document.documentElement.outerHTML"), /not saved/i);
    await sleep(1_000);
    assert.equal(await silent(), true, "no sound, no reaction");
    await page.run("window.micLevel = 0.1");
    await until(moves);
    assert.equal(await page.run("orb.voice"), 0);
    await page.run("window.micLevel = 0");
    await until(silent);

    // Without motion: nothing turns or travels, only the light has steps for the level.
    const motion = (value: string) => page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
    await motion("reduce");
    await page.run("window.micLevel = 0.1");
    await until(() => page.run("orb.owner > 0 && orb.owner * 4 % 1 === 0"));
    await sleep(500);
    const [turn, frames] = await page.run("[orb.turn, orb.frames]");
    await sleep(1_000);
    assert.deepEqual(await page.run("[orb.turn, orb.frames]"), [turn, frames], "the same level, the same picture");
    const stills = await page.run("Object.keys(looks).filter((name) => !['ready', 'micoff', 'ending'].includes(name)).map((name) => { orb.state = name; orb.level = 0; paintOrb(); return $('orb').querySelector('canvas').toDataURL(); })");
    assert.equal(new Set(stills).size, stills.length, "each state looks different without motion");
    await page.run("window.micLevel = 0; orb.state = ''; draw()");
    await motion("no-preference");
    await until(silent);

    // New words scroll into view, unless the owner reads older ones.
    await page.run("for (let i = 0; i < 30; i++) say(i % 2 ? 'You' : 'Voice', 'Line ' + i)");
    const below = () => page.run("$('talk').scrollHeight - $('talk').scrollTop - $('talk').clientHeight");
    assert.ok((await below()) < 2);
    await page.run("$('talk').scrollTop = 0; say('Voice', 'More')");
    assert.equal(await page.run("$('talk').scrollTop"), 0);

    await peer.run("voice(true)");
    await shows("s-status", /Speaking/);
    await until(moves);
    assert.ok(await page.run("orb.voice > 0.05"));
    assert.equal((await view())[1], "speaking");
    await click("mute");
    await shows("hint", /microphone is muted/);
    await peer.run("voice(false)");
    await shows("s-status", /^Muted$/);
    assert.equal((await view())[1], "muted");
    await click("mute");
    await shows("s-status", /Listening/);
    await emit({ type: "session.paused" });
    await shows("s-status", /Standby/);
    assert.equal((await view())[1], "standby");

    await click("stop");
    await shows("s-status", /Call ended/);
    assert.match(await text("message"), /^You ended the live call\. It took 0:\d\d and cost about \$0\.\d\d\. To start again, type \/live in Pi\.$/);
    assert.equal((await view())[0], "after");
  } finally {
    await clean();
  }
});

test("the preview shows the images that are sent, and none that are not", { skip, timeout: 90_000 }, async () => {
  const { home, begin, page, peer, shows, clean } = await setup();
  try {
    assert.equal(await page.run(corner), null);
    await begin();
    const state = () => page.run("$('screen').dataset.state");
    await until(async () => (await page.run(corner)) === "111");
    assert.equal(await state(), "on");
    assert.equal(await page.run("getComputedStyle($('sign')).backgroundColor"), "rgb(204, 34, 41)");
    await page.run("drawScreen('red')");
    await until(async () => (await page.run(corner)) === "100");

    // A click makes it larger, another one smaller again.
    const wide = () => page.run("$('shot').getBoundingClientRect().width");
    const small = await wide();
    await page.run("$('shot').click()");
    assert.ok((await wide()) > small * 1.5);
    await until(() => page.run("$('preview').width > 480"));
    await page.run("$('shot').click()");
    assert.equal(await wide(), small);

    // Paused: a new picture on the screen reaches neither OpenAI nor the preview.
    const panel = await panelClient(home);
    await panel.act({ do: "screen", on: false });
    await until(async () => (await state()) === "paused");
    await sleep(1_000);
    const { frames } = (await peer.run("stats()")).video;
    await page.run("drawScreen('blue')");
    await sleep(2_000);
    assert.equal(await page.run(corner), "100");
    assert.equal((await peer.run("stats()")).video.frames, frames);
    assert.equal(await page.run("getComputedStyle($('sign')).backgroundColor === 'rgb(204, 34, 41)'"), false);
    await panel.act({ do: "screen", on: true });
    await until(async () => (await page.run(corner)) === "001");
    assert.equal(await state(), "on");

    // Edge's own "stop sharing": nothing is left to see.
    await page.run("call.screen.getVideoTracks()[0].onended()");
    await shows("sign", /not being sent/);
    assert.deepEqual([await state(), await page.run(corner)], ["off", null]);
  } finally {
    await clean();
  }
});

test("the orb draws at most 30 images a second, few in silence, and none before the start or out of sight", { skip, timeout: 90_000 }, async () => {
  const { begin, page, peer, shows, emit, clean } = await setup();
  try {
    const rate = async (ms = 3_000) => page.run(`(async () => { const [frames, from] = [orb.frames, performance.now()]; await new Promise((go) => setTimeout(go, ${ms})); return ((orb.frames - frames) * 1000) / (performance.now() - from); })()`);
    await sleep(500);
    assert.equal(await rate(), 0, "before the start");
    await begin();
    await page.run("Object.defineProperty(call.micMeter, 'node', { value: { getFloatTimeDomainData: (data) => data.fill(window.micLevel?.() ?? 0) } })");
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    await sleep(1_500);
    const quiet = await rate();
    assert.ok(quiet > 0 && quiet <= 8, `${quiet} in silence`);
    // Speech has many gaps, and each new word asks for an image at once.
    await page.run("window.micLevel = () => (Math.floor(performance.now() / 120) % 2 ? 0.1 : 0)");
    await sleep(500);
    const loud = await rate(4_000);
    assert.ok(loud > 12 && loud <= 30, `${loud} with sound`);
    await edge.send("Target.activateTarget", { targetId: peer.targetId });
    await until(() => page.run("document.hidden"));
    await sleep(300);
    assert.equal(await rate(), 0, "out of sight");
    await edge.send("Target.activateTarget", { targetId: page.targetId });
    await until(() => page.run("!document.hidden"));
    assert.ok((await rate()) > 12, "and it goes on afterwards");
    await page.run("window.micLevel = null");
    await emit({ type: "session.paused" });
    await shows("s-status", /Standby/);
    await sleep(1_500);
    assert.ok((await rate()) <= 4, "nearly at rest in standby");
  } finally {
    await clean();
  }
});

test("the orb follows Windows' settings for motion and for dark at once, also during a call", { skip, timeout: 60_000 }, async () => {
  const { begin, page, shows, emit, click, clean } = await setup();
  try {
    const set = (motion: string, scheme: string) =>
      page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: motion }, { name: "prefers-color-scheme", value: scheme }] });
    const drawn = () => page.run("orb.frames");
    const picture = () => page.run("$('orb').querySelector('canvas').toDataURL()");
    await set("no-preference", "dark");
    await begin();
    await page.run("Object.defineProperty(call.micMeter, 'node', { value: { getFloatTimeDomainData: (data) => data.fill(window.micLevel ?? 0) } })");
    await emit({ type: "session.resumed" });
    await shows("s-status", /Listening/);
    // Edge reports no change to a page that has read the new value first. Here something reads it all the time.
    await page.run("window.reads = 0; window.reader = new MessageChannel(); reader.port1.onmessage = () => { calm.matches; dark.matches; reads++; setTimeout(() => reader.port2.postMessage(0), 1); }; reader.port2.postMessage(0)");
    for (let i = 0; i < 3; i++) {
      await page.run("window.micLevel = 0.1");
      await set("reduce", "dark");
      await until(() => page.run("orb.owner > 0 && orb.owner * 4 % 1 === 0"), 2_000);
      await sleep(300);
      const still = await drawn();
      await sleep(500);
      assert.equal(await drawn(), still, "it stands still");
      // The sound ends in the same moment in which motion is allowed again.
      await page.run("window.micLevel = 0");
      await set("no-preference", "dark");
      await until(() => page.run("orb.level === 0 && orb.owner === 0"), 2_000);
      const from = await drawn();
      await until(async () => (await drawn()) > from + 2, 2_000);
    }
    assert.ok(await page.run("reads > 500"), "it was read all the time");
    // Muted, the orb is at rest, and still changes with the ground around it.
    await click("mute");
    await shows("s-status", /^Muted$/);
    await sleep(1_000);
    const night = await picture();
    await set("no-preference", "light");
    await until(async () => (await picture()) !== night, 2_000);
  } finally {
    await clean();
  }
});

test("the keys M and P work with the focus in the window, and not while typing", { skip, timeout: 60_000 }, async () => {
  const { bridge, begin, page, clean } = await setup();
  try {
    const press = async (key: string, modifiers = 0) => {
      const code = { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers };
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...code, ...(modifiers ? {} : { text: key }) });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...code });
    };
    await press("m"); // no call yet
    await begin();
    assert.equal(bridge.panel().muted, false);
    await press("m");
    await until(() => bridge.panel().muted);
    await press("M");
    await until(() => !bridge.panel().muted);
    await press("p");
    await until(() => bridge.panel().screen === "paused");
    await press("p");
    await until(() => bridge.panel().screen === "on");

    await press("m", 2); // with Ctrl
    for (const field of ["input", "textarea", "select"]) {
      await page.run(`(() => { const field = document.createElement('${field}'); field.id = 'typing'; document.body.append(field); field.focus(); })()`);
      await press("m");
      await press("p");
      await page.run("document.getElementById('typing').remove()");
    }
    await sleep(500);
    assert.deepEqual([bridge.panel().muted, bridge.panel().screen], [false, "on"]);
  } finally {
    await clean();
  }
});

test("Pi's work is shown, text that looks like HTML stays text, and nothing here can answer a question", { skip, timeout: 60_000 }, async () => {
  const { begin, page, pi, owner, delegate, emit, shows, clean } = await setup();
  const evil = "<img src=x onerror=\"window.hacked=1\"><b>x</b>";
  try {
    await begin();
    await emit({ type: "session.resumed" });
    await emit({ type: "session.input_transcript.delta", delta: `Fix ${evil}`, start_ms: 1, end_ms: 2 });
    await shows("talk", /Fix <img/);
    await emit({ type: "session.output_transcript.delta", delta: evil, start_ms: 3, end_ms: 4 });
    owner(`Fix the page ${evil}`);
    delegate();
    const { id } = await pi.next("request");
    pi.send({ type: "activity", working: true, text: `reading ${evil}` });
    pi.send({ type: "subagents", running: 2, spoken: true });
    await shows("w-agents", /^2 subagents$/);
    await shows("w-state", /^Pi is working$/);
    await shows("w-request", /You asked: .*Fix the page <img/);
    await shows("w-news", /Reading <img/);

    pi.send({ type: "ask", id: "a1", request: id, text: `rm -rf ${evil}`, kinds: ["may delete or undo something"], stops: false });
    await shows("w-state", /^Pi needs your answer$/);
    await shows("w-where", /This may delete or undo something\. Answer in Pi or in the Herdr panel\./);
    await shows("w-ask", /^rm -rf <img/);
    assert.equal(await page.run("document.querySelectorAll('#work button, #work a, #work input').length"), 0);
    pi.send({ type: "ask", id: "a2", text: "x".repeat(400), kinds: ["may spend money"], stops: false });
    await shows("w-where", /too long to show here: read and answer it in Pi/);
    pi.send({ type: "asked", id: "a2" });

    pi.send({ type: "subagents", running: 0, spoken: false });
    pi.send({ type: "activity", working: false, text: "" });
    pi.send({ type: "result", id, outcome: "done", text: `Fixed ${evil}` });
    await shows("w-state", /^Pi is done$/);
    await shows("w-news", /^Fixed <img/);
    assert.deepEqual(await page.run("[document.querySelectorAll('img').length, document.querySelectorAll('#lines b').length, window.hacked ?? 0]"), [0, 2, 0]);
  } finally {
    await clean();
  }
});

test("the small window on top shows the state, mutes and ends, and closing it leaves the call alone", { skip, timeout: 60_000 }, async () => {
  const { bridge, begin, page, click, shows, ended, clean } = await setup();
  try {
    await begin();
    const inside = (what: string) => page.run(`small.document.querySelector('${what}').textContent`);
    const pressed = (what: string) => page.run(`small.document.querySelector('${what}').click()`);
    await click("small");
    await until(() => page.run("small !== null"));
    assert.match(await inside(".sign"), /whole screen is being sent/);
    assert.match(await inside(".word"), /Ready|Listening/);
    assert.equal(await page.run("small.getComputedStyle(small.document.querySelector('.sign')).backgroundColor"), "rgb(204, 34, 41)", "its style is allowed");
    await pressed(".mute");
    await until(() => bridge.panel().muted);
    await until(async () => (await inside(".mute .label-text")) === "Unmute");
    await page.run("small.close()");
    await until(() => page.run("small === null"));
    await sleep(1_000);
    assert.equal(ended(), undefined);
    assert.equal(await page.run("call.connected"), true);
    await click("small");
    await until(() => page.run("small !== null"));
    await pressed(".end");
    await shows("s-status", /Call ended/);
    assert.match(await inside(".word"), /Call ended/);
    assert.match(await until(ended), /You ended/);
  } finally {
    await clean();
  }
});

test("the window opens where it fits, and where the owner left it", { skip, timeout: 60_000 }, async () => {
  const { page, clean } = await setup();
  try {
    const at = (saved: object | null, area: object) => page.run(`place(${JSON.stringify(saved)}, ${JSON.stringify(area)})`);
    const big = { availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0 };
    assert.deepEqual(await at(null, big), { width: 900, height: 700, x: 1020, y: 170 });
    assert.deepEqual(await at(null, { availWidth: 800, availHeight: 560, availLeft: 0, availTop: 0 }), { width: 800, height: 560, x: 0, y: 0 });
    assert.deepEqual(await at({ x: 40, y: 50, width: 420, height: 760 }, big), { width: 420, height: 760, x: 40, y: 50 });
    assert.deepEqual(await at({ x: 5000, y: -900, width: 420, height: 760 }, big), { width: 420, height: 760, x: 1500, y: 0 });
  } finally {
    await clean();
  }
});
