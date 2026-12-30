// The sandbox always lets commands write in one temporary folder, which all of them share. A subagent's commands
// get a folder of their own in its place, under the same short name: a socket's path may have 107 characters.
import { join } from "node:path";

export const sharedTemp = `/tmp/agents-${process.getuid!()}`;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

// `command` starts bwrap. The patched pi-sandbox passes every command through here. Throws rather than share.
export function ownTemp(command: string, env = process.env): string {
  if (!env.PI_SUBAGENT_RUN) return command;
  const folder = env.PI_SUBAGENT_FOLDER;
  const shared = `--bind ${sharedTemp} ${sharedTemp} `;
  // What comes after the first " -- " is the command itself.
  const [mounts] = command.split(" -- ", 1);
  if (!folder || mounts.split(shared).length !== 2) throw new Error("This subagent's temporary folder cannot be kept apart from the shared one.");
  return command.replace(shared, () => `--bind ${quote(join(folder, "temp"))} ${sharedTemp} `);
}
