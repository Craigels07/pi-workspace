// What an owner may still be typing while a question is open. None of it may answer the question.
import { setTimeout as sleep } from "node:timers/promises";

export const hint = /Keys count after a short pause/;
type Write = (keys: string) => unknown;
async function byHand(write: Write, text: string) {
  for (const key of text) {
    write(key);
    await sleep(30);
  }
}

export const typedText: Record<string, (write: Write) => Promise<void>> = {
  "text after three seconds": async (write) => {
    await sleep(3_000);
    await byHand(write, "just adjust paths\r");
  },
  "text with a pause in it": async (write) => {
    await sleep(600);
    await byHand(write, "yes, ad");
    await sleep(700);
    await byHand(write, "just the paths\r");
  },
  "text and Enter in one piece": async (write) => {
    await sleep(1_000);
    write("just adjust paths\r");
  },
  "a paste, then Enter": async (write) => {
    await sleep(1_000);
    write("\x1b[200~just adjust paths\r\x1b[201~");
    await sleep(200);
    write("\r");
  },
};

export async function typeAll(write: Write) {
  for (const type of Object.values(typedText)) await type(write);
  await sleep(1_000);
}
