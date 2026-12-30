// The microphone, read with ffmpeg from the sound server (under WSL, the one of WSLg).
import { accessSync, constants } from "node:fs";

const ffmpeg = "/usr/bin/ffmpeg";
export const sampleRate = 16_000;

export function microphoneProblem(): string | undefined {
  try {
    accessSync(ffmpeg, constants.X_OK);
  } catch {
    return "Dictation needs ffmpeg. Install it with: sudo apt install ffmpeg";
  }
}

// Raw sound, one channel of 16-bit samples, to stdout. The first options keep ffmpeg from waiting before it starts.
const input = ["-f", "pulse", "-probesize", "32", "-analyzeduration", "0", "-fragment_size", "960", "-i", "default"];
const output = ["-ar", String(sampleRate), "-ac", "1", "-flush_packets", "1", "-f", "s16le", "pipe:1"];
// setpriv: ffmpeg ends whenever the program that started it does, also after a crash.
export const recorder = ["/usr/bin/setpriv", "--pdeathsig", "KILL", ffmpeg, "-nostdin", "-loglevel", "quiet", ...input, ...output];
