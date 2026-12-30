// What the panel shows, and when it looks. Without Herdr's own modules, so that tests can run it.

// Calls show(state) for each change, and show(null) when voice is off. While voice is off nothing runs:
// Herdr wakes this up when the bridge puts its file into the folder. While it is on, one request waits
// at the bridge until something changes, for up to 25 seconds.
export async function listen(folder, { fetch, readTextFile, watchFolder, sleep }, show) {
  for (;;) {
    let watch;
    let change;
    try {
      watch = watchFolder(folder); // before reading, so that no change is missed
      change = watch.then(() => true, () => false);
    } catch {
      change = Promise.resolve(false);
    }
    const link = await readLink(folder, readTextFile);
    if (link && (await follow(link, fetch, sleep, show))) {
      watch?.cancel();
      continue;
    }
    // No folder to watch, or too many watches in Herdr.
    if (!(await change)) await sleep(60_000);
  }
}

async function readLink(folder, readTextFile) {
  try {
    const link = JSON.parse(await readTextFile(`${folder}/panel.json`));
    return link?.port && link.token ? link : null;
  } catch {
    return null;
  }
}

// Until the bridge is gone. Returns whether it ever answered.
async function follow(link, fetch, sleep, show) {
  let since = -1;
  let answered = false;
  for (let failures = 0; failures < 3; ) {
    try {
      const response = await fetch(`http://127.0.0.1:${link.port}/panel/state?since=${since}`, { headers: { "X-Voice-Token": link.token } });
      if (!response.ok) break;
      const state = await response.json();
      if (!state.on) break;
      failures = 0;
      answered = true;
      if (state.rev !== since) show(state, link);
      since = state.rev;
    } catch {
      failures++;
      await sleep(500);
    }
  }
  if (answered) show(null);
  return answered;
}

export function act(link, fetch, action) {
  return fetch(`http://127.0.0.1:${link.port}/panel/do`, { method: "POST", headers: { "X-Voice-Token": link.token }, body: JSON.stringify(action) });
}

const modes = {
  waiting: "Click Start in the call window",
  connecting: "Connecting",
  listening: "Listening",
  speaking: "Speaking",
  standby: "Standby",
  muted: "Muted",
  ending: "Ending",
};

const surfaces = { monitor: "Your whole screen", window: "One window", browser: "One browser tab" };

export function view(state) {
  if (!state) return null;
  const { mode, project, muted, screen, surface, working, activity, subagents, result, finished, ask, callUsd, todayUsd, limitUsd } = state;
  return {
    // OpenAI wakes only on speech, so a result that comes in standby has to be seen here.
    status: finished ? "Pi has finished. Say something to hear it" : (modes[mode] ?? mode),
    active: finished || mode === "listening" || mode === "speaking",
    finished: Boolean(finished),
    project: project ?? "",
    pi: `${working ? `Pi is ${activity || "working"}` : "Pi is idle"}${subagents ? `, ${subagents} ${subagents === 1 ? "subagent" : "subagents"} running` : ""}`,
    result,
    screen: screen === "on" ? `${surfaces[surface] ?? "The screen"} is shared` : `The screen is ${screen === "paused" ? "paused" : "not shared"}`,
    cost: `This call $${callUsd.toFixed(2)}, today $${todayUsd.toFixed(2)} of $${limitUsd}`,
    ask: ask && {
      title: `Needs your click: this ${ask.stops ? "addition to the running task " : ""}${ask.kinds.join(", and ")}`,
      text: ask.cut ? `${ask.text} ...` : ask.text,
      note: ask.cut ? "It is longer than this. Read all of it and approve it in Pi." : undefined,
      buttons: [
        { label: ask.stops ? "Do not do it, stop the task" : "Do not do it", action: { do: "answer", id: ask.id, choice: "no" } },
        ask.stops && { label: "Ignore this, go on", action: { do: "answer", id: ask.id, choice: "ignore" } },
        !ask.cut && { label: "Do it", action: { do: "answer", id: ask.id, choice: "yes" } },
      ].filter(Boolean),
    },
    buttons: [
      { label: muted ? "Unmute" : "Mute", action: { do: "mute", on: !muted } },
      screen !== "off" && { label: screen === "paused" ? "Resume screen" : "Pause screen", action: { do: "screen", on: screen === "paused" } },
      working && { label: "Stop the task", action: { do: "stop" } },
      { label: "End the call", action: { do: "end" } },
    ].filter(Boolean),
  };
}
