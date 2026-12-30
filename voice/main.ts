// The bridge as a program. /live starts it and reads one line of JSON: ready, or what went wrong.
import { homedir } from "node:os";
import { createBridge } from "./bridge.ts";
import { openEdge } from "./edge.ts";

const say = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
// Nobody reads after the first line, and a closed pipe must not end a call without its accounting.
process.stdout.on("error", () => {});

const bridge = createBridge({
  home: homedir(),
  port: 47841, // always the same, so that Edge remembers the permission for the microphone
  apiBase: "https://api.openai.com",
  openWindow: openEdge,
  onEnd: () => process.exit(0),
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void bridge.stop("The bridge was stopped."));
for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, () => void bridge.stop("The bridge failed."));

try {
  await bridge.start();
  say({ ready: true });
} catch (error: any) {
  say({ error: error.message });
  process.exit(1);
}
