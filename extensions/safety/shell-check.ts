// The check that runs in front of every shell command, and what must hold before one may start.
import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { delimiter, join, relative, resolve, sep } from "node:path";

const refusal = "echo 'sandbox inactive: command refused' >&2; exit 97";

// `shellCommandPrefix` in settings.json. Pi puts it on a line of its own before every command,
// "!" commands too, after all extensions have had their say. Without our extension it refuses.
export const shellPrefix = `eval "\${PI_SAFETY_CHECK:-${refusal}}"`;

// pi-sandbox 0.9.2 with patches/pi-sandbox-0.9.2.patch applied, and the packages that its sandbox runs: the hash of
// these files together.
const sandboxFiles = [
  "package.json",
  "index.ts",
  ...["config", "extension", "policy", "sandbox-runtime", "ui"].map((name) => `src/${name}.ts`),
];
const runtimePackages = ["@carderne/sandbox-runtime", "@pondwader/socks5-server", "commander", "node-forge", "zod"];
const patchedHash = "64eddf4c2bb097d91d2dab7ad7b70548ca8e3b60dc264d103ef84982fec2c4dd";

// Programs the sandbox starts by name, and the package that holds each.
const programs = { bwrap: "bubblewrap", socat: "socat", which: "debianutils" };

// Variables that hold keys. Shell commands do not get them; Pi does.
export const keyNames = new RegExp(
  [
    "(^|_)(KEY|PAT|TOKEN|AUTHTOKEN|SECRET|PASS|PASSWD|PASSPHRASE|CREDENTIALS|DSN)$",
    "PASSWORD$",
    "_PWD$", // not PWD itself
    "(^|_)(SECRET|WEBHOOK)_", // SECRET_KEY_BASE, SLACK_WEBHOOK_URL
    "(^|_)((DATABASE|REDIS)_URL|CONNECTION_STRING)$",
    "^(AWS_ACCESS_KEY_ID|AWS_BEARER_TOKEN_BEDROCK)$",
  ].join("|"),
  "i",
);

export const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

// Refuse if the canary, which sandbox.json hides, can be read, or if the network is the host's.
export function wrapCommand(command: string, check: { canaryPath: string; hostNetwork: string }): string {
  return [
    `if [ -n "$({ echo "$(< ${quote(check.canaryPath)})"; } 2>/dev/null)" ]; then ${refusal}; fi`,
    `case "$(/usr/bin/readlink /proc/self/ns/net)" in '' | ${quote(check.hostNetwork)}) ${refusal};; esac`,
    command,
  ].join("\n");
}

// Start the command again as a new process without the keys, and with the owner's PATH, which
// bin/pi-next shortened for Pi. Unsetting keys is not enough: /proc/self/environ would still show them.
export function runWithoutKeys(env: NodeJS.ProcessEnv): string {
  const names = ["PI_SAFETY_CHECK", "PI_WORKSPACE_PATH", "PI_WORKSPACE_WEB", "PI_SUBAGENT_RUN", "PI_SUBAGENT_FOLDER", "PI_SUBAGENT_PERMISSIONS", ...Object.keys(env).filter((name) => keyNames.test(name))];
  const path = env.PI_WORKSPACE_PATH === undefined ? "" : quote(`PATH=${env.PI_WORKSPACE_PATH}`);
  return [
    // Bash holds the whole command in this variable. Drop our line from it.
    `case "$BASH_EXECUTION_STRING" in ${quote(shellPrefix)}$'\\n'*) ;; *) ${refusal};; esac`,
    `exec /usr/bin/env ${names.map((name) => `-u ${quote(name)}`).join(" ")} ${path} "$BASH" -c "\${BASH_EXECUTION_STRING#*$'\\n'}"`,
  ].join("\n");
}

// Throws if either cannot be read.
export function readCheck(workspace: string): { canaryPath: string; hostNetwork: string } {
  const canaryPath = join(workspace, "extensions", "safety", "canary");
  if (readFileSync(canaryPath, "utf8").trim() === "") throw new Error(`${canaryPath} is empty`);
  return { canaryPath, hostNetwork: readlinkSync("/proc/self/ns/net") };
}

// What Node loads from a package, and the program that the sandbox starts from it.
function runtimeFiles(packages: string, name: string): string[] {
  const files = readdirSync(join(packages, name), { recursive: true, withFileTypes: true });
  const paths = files.filter((file) => /\.([cm]?js|json)$|^apply-seccomp$/.test(file.name)).map((file) => join(file.parentPath, file.name));
  return paths.map((path) => relative(packages, path)).sort();
}

// Checked before each command. Reading everything takes 5 to 15 ms, so it is read again only if a file has another
// inode, size or time. No command can set the time of the last change. A file that is added later is not seen, but it
// is only used if one of these changes too.
const intact = new Map<string, { files: string[]; stamp: string }>();
const stampOf = (files: string[]) =>
  files.map((file) => statSync(file, { bigint: true })).map(({ ino, size, mtimeNs, ctimeNs }) => `${ino} ${size} ${mtimeNs} ${ctimeNs}`).join();

export function patchedFilesIntact(workspace: string): boolean {
  const packages = join(workspace, "npm", "node_modules");
  const known = intact.get(workspace);
  try {
    if (known && stampOf(known.files) === known.stamp) return true;
    intact.delete(workspace);
    const names = [...sandboxFiles.map((file) => join("pi-sandbox", file)), ...runtimePackages.flatMap((name) => runtimeFiles(packages, name))];
    const files = names.map((name) => join(packages, name));
    const stamp = stampOf(files);
    const hash = createHash("sha256");
    files.forEach((file, i) => {
      const content = readFileSync(file);
      hash.update(`${names[i]}\0${content.length}\0`).update(content);
    });
    if (hash.digest("hex") !== patchedHash) return false;
    intact.set(workspace, { files, stamp });
    return true;
  } catch {
    return false;
  }
}

// Pi looks in the workspace's bin/ first, then on the PATH.
export function programProblem(workspace: string, cwd: string): string | undefined {
  const folders = [join(workspace, "bin"), ...(process.env.PATH ?? "").split(delimiter)].map((dir) => resolve(cwd, dir));
  for (const [program, name] of Object.entries(programs)) {
    const folder = folders.find((dir) => isExecutable(join(dir, program)));
    if (!folder) return `The sandbox needs ${program}, which is not installed. Install it with: sudo apt install ${name}`;
    // It runs outside the sandbox, so a command must not be able to replace it.
    if ([workspace, cwd].some((dir) => contains(dir, folder))) {
      return `The sandbox would use ${join(folder, program)}, which shell commands can change. Remove it, or take its folder off the PATH.`;
    }
  }
}

export function contains(parent: string, path: string): boolean {
  return `${realpathSync(path)}${sep}`.startsWith(`${realpathSync(parent)}${sep}`);
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
