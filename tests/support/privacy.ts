// What must never be committed here. Used by the privacy test and the Git hooks.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Text straight after a literal \n or a URL escape such as %3D starts afresh.
const afterEscape = /(?<=\\[nrt]|%[0-9A-Fa-f]{2})/.source;

// A match of `source` that does not carry on from a preceding character in `before`.
function startingAt(before: string, source: string, flags = ""): RegExp {
  return new RegExp(`(?:(?<!${before})|${afterEscape})(?:${source})`, flags);
}

const word = "[A-Za-z0-9]";
// Not below ~ or $HOME, or inside a URL. A compiler option such as -I may come first.
const pathStart = /[\w.~}-](?<!(?<![\w-])-[A-Za-z])/.source;
const slashes = /[\\\/]+/.source;
const userName = /[\p{L}\p{N}_]/u.source;

const patterns: Record<string, RegExp[]> = {
  email: [
    // GitHub's no-reply addresses and the user in its SSH remotes are fine.
    /(?!git@github\.com(?![\w-]|\.\w))(?<![\w.%+-])[\w.%+-]+@(?!users\.noreply\.github\.com(?![\w-]|\.\w))[\w-]+(\.[\w-]+)*\.[a-z]{2,}/i,
  ],
  "home-path": [
    // Linux and macOS.
    startingAt(pathStart, `/(home|Users)/${userName}`, "u"),
    // Windows, and WSL or Git Bash mounts of it.
    startingAt("[a-z]", `[a-z]:${slashes}users${slashes}(?!public\\b)${userName}`, "iu"),
    new RegExp(`/mnt/[a-z]${slashes}users${slashes}(?!public\\b)${userName}`, "iu"),
    startingAt("[\\w.]", `/[a-z]${slashes}users${slashes}(?!public\\b)${userName}`, "iu"),
    // A WSL home seen from Windows or an editor.
    new RegExp(
      `wsl((\\.localhost|\\$)${slashes}|\\+|%2B)[^\\\\/\\s"']{1,64}${slashes}home${slashes}${userName}`,
      "iu",
    ),
  ],
  token: [
    // Anthropic and OpenAI, Google, xAI, GitHub, npm, Slack, AWS, then JWTs.
    startingAt("[A-Za-z0-9_-]", "sk-[A-Za-z0-9_-]{20,}"),
    startingAt(word, "AIza[\\w-]{35}|GOCSPX-[\\w-]{20,}"),
    startingAt(word, "xai-[A-Za-z0-9]{20,}"),
    startingAt(word, "gh[pousr]_[A-Za-z0-9]{36}|github_pat_\\w{22,}"),
    startingAt(word, "npm_[A-Za-z0-9]{36}"),
    startingAt(word, "(xox[a-z]|xapp)-[A-Za-z0-9-]{10,}"),
    startingAt(word, "(AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])"),
    // Looks back from the first dot, so that a long run of "eyJ" is only read once.
    /\.(?<=eyJ[\w-]{8,}\.)eyJ[\w-]{4,}\.[\w-]{8,}/,
  ],
  "private-key": [/-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----/],
};

export function findPrivateData(text: string): string[] {
  return Object.keys(patterns).filter((kind) => patterns[kind].some((pattern) => pattern.test(text)));
}

export function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", args, { cwd, maxBuffer: 1024 ** 3 });
}

// For commands run with -z, so that any file name survives.
export function gitPaths(cwd: string, ...args: string[]): string[] {
  return git(cwd, ...args).toString("utf8").split("\0").filter(Boolean);
}

// Every way to read a file as text. A NUL byte ends no line and hides nothing: once each is a space, and once they are
// left out, which is how UTF-16 becomes readable.
export function textsOf(content: Buffer): string[] {
  const text = content.toString("utf8");
  return content.includes(0) ? [text.replaceAll("\0", " "), text.replaceAll("\0", "")] : [text];
}

// Lockfiles are full of maintainers' addresses, so only look for secrets there.
const lockfiles = ["package-lock.json", "npm/package-lock.json"];

// "line kind" for all that is found in a file.
export function privateLines(file: string, content: Buffer): string[] {
  const found = textsOf(content).flatMap((text) =>
    text.split("\n").flatMap((line, index) =>
      findPrivateData(line)
        .filter((kind) => !lockfiles.includes(file) || kind === "token" || kind === "private-key")
        .map((kind) => `${index + 1} ${kind}`),
    ),
  );
  return [...new Set(found)];
}

export const wordList = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-workspace", "private-words");

// The same accent can be one character or two, so compare in one form.
const plain = (text: string) => text.normalize("NFC").toLowerCase();

// The private words, or nothing if there is no list.
export function privateWords(): string[] | undefined {
  let content: string;
  try {
    content = readFileSync(wordList, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
  // UTF-16 would match nothing and pass every commit.
  if (content.includes("\0")) {
    console.error("error: the private word list is not plain text. Save it as UTF-8.");
    process.exit(1);
  }
  return plain(content)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export const holdsWord = (words: string[], content: Buffer | string) =>
  textsOf(Buffer.from(content)).some((text) => words.some((word) => plain(text).includes(word)));
