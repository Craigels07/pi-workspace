// Where the voice keeps its files, and how Pi talks to the bridge: one JSON message a line, over a
// Unix socket in a folder that only the owner can open and that the sandbox hides.
import type { Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

export function voicePaths(home: string) {
  const dir = join(home, ".local", "state", "pi-workspace", "voice");
  const run = join(dir, "run"); // only while voice is on; the Herdr panel watches it
  return {
    dir,
    run,
    spend: join(dir, "spend.json"),
    log: join(dir, "log.jsonl"),
    socket: join(run, "pi.sock"),
    piLink: join(run, "pi.json"), // { socket, token }
    panelLink: join(run, "panel.json"), // { port, token }
    keyFolder: join(home, ".config", "pi-workspace"),
    key: join(home, ".config", "pi-workspace", "openai-voice-key"),
  };
}

// A line of the conversation that goes to Pi with a request. size: how much of it. own: it is the request itself.
export type Used = { id: number; size: number; own: boolean };

export type FromPi =
  | { type: "hello"; token: string; project: string }
  | { type: "move" } // the owner wants voice in this session
  | { type: "off" }
  // What became of the words: a new request, an addition, joined to one that still waits for its click, dropped
  // with the request they belonged to, or unused (nothing says that they were meant for Pi). leftover: unused, and
  // said right after a stop, so the next request must not include them.
  | { type: "took"; id: string; as: "new" | "addition" | "joined" | "dropped" | "unused" | "leftover" }
  | { type: "given"; ids: number[] } // Pi has these lines with a typed message, so no request needs them
  | { type: "started"; id: string } // Pi has read this request
  | { type: "activity"; working: boolean; text: string }
  | { type: "subagents"; running: number; spoken: boolean } // spoken: a spoken request still waits for the report of one
  // id: "" for what Pi says about the reports of such subagents
  | { type: "result"; id: string; outcome: "done" | "failed" | "refused" | "ignored"; text: string }
  | { type: "stopped"; working: boolean; why?: string } // working: there was a task to stop
  | { type: "ask"; id: string; request?: string; text: string; kinds: string[]; stops: boolean } // stops: "no" also stops the running task
  | { type: "asked"; id: string }; // answered or no longer needed

export type ToPi =
  | { type: "linked" }
  | { type: "busy"; project: string }
  | { type: "moved" }
  | { type: "ended"; reason: string }
  // at: when these words began. handed: GPT-Live took them for a request.
  | { type: "request"; id: string; at: number; handed: boolean; text: string; earlier: string[]; lines: Used[]; image?: string; note?: string }
  | { type: "said"; id: number; who: "owner" | "voice"; text: string } // a finished turn that is not part of a request
  | { type: "stop" }
  | { type: "answer"; id: string; choice: Choice };

export type Choice = "yes" | "no" | "ignore"; // ignore: drop the addition, the task goes on

export function sendLine(socket: Socket, message: object): void {
  if (socket.writable) socket.write(`${JSON.stringify(message)}\n`);
}

export function readLines(socket: Socket, receive: (message: any) => void): void {
  createInterface({ input: socket })
    .on("line", (line) => {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        // Handled like any other nonsense.
      }
      if (typeof message?.type === "string") receive(message);
      else socket.destroy();
    })
    .on("error", () => {});
}
