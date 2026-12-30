// Also run by .githooks/pre-commit, so it must not need installed packages.
// Private-looking strings are assembled at run time to keep this file clean.
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { findPrivateData, git, gitPaths, privateLines } from "./support/privacy.ts";

const root = resolve(import.meta.dirname, "..");
const x = (length: number) => "x1Y2".repeat(length).slice(0, length);
const name = "jdoe";

const detected: Record<string, string[]> = {
  email: [
    ["jane.doe", "example.org"].join("@"),
    ["git", "example.org"].join("@"),
    ["git", "github.com.example.org"].join("@"),
  ],
  "home-path": [
    `/home/${name}/notes`,
    `file:///home/${name}`,
    `cd /Users/${name}`,
    `/mnt/c/Users/${name}/Documents`,
    ["C:", "Users", name].join("\\"),
    ["C:", "Users", name].join("\\\\"), // as escaped in JSON
    ["d:", "users", name].join("/"),
    `//wsl.localhost/Ubuntu/home/${name}`,
    `\\\\wsl.localhost\\Ubuntu\\home\\${name}`,
    `\\\\wsl$\\Ubuntu\\home\\${name}`,
    `//wsl$/Ubuntu/home/${name}`,
    ["", "", "wsl$", "Ubuntu", "home", name].join("\\\\"), // as escaped in JSON
    `vscode-remote://wsl+Ubuntu/home/${name}`,
    `vscode-remote://wsl%2Bubuntu/home/${name}`,
    `gcc -I/home/${name}/include`,
    `../../mnt/c/Users/${name}/x`,
    `./mnt/c/Users/${name}`,
    `-I/mnt/c/Users/${name}`,
    `rootfs/mnt/c/Users/${name}`,
  ],
  token: [
    "sk-" + "ant-api03-" + x(40),
    "sk-" + "proj-" + x(40),
    "AIza" + x(35),
    "xai-" + x(40),
    "ghp_" + x(36),
    "github_" + "pat_" + x(60),
    "npm_" + x(36),
    "xoxb-" + "1234567890-" + x(24),
    "AKIA" + "ABCD1234".repeat(2),
    ["eyJ" + x(20), "eyJ" + x(30), x(43)].join("."),
  ],
  "private-key": ["", "RSA ", "OPENSSH ", "ENCRYPTED "].map((type) => `-----BEGIN ${type}PRIVATE` + " KEY-----"),
};

for (const [kind, samples] of Object.entries(detected)) {
  test(`detects ${kind}`, () => {
    for (const sample of samples) assert.deepEqual(findPrivateData(`a "${sample}" b`), [kind], sample);
  });
}

// A literal backslash-n, as in JSON, or a URL escape, as in a query string.
test("detects tokens and home paths straight after an escape", () => {
  const samples = {
    token: detected.token,
    "home-path": [`/home/${name}`, `/Users/${name}`, ["C:", "Users", name].join("\\"), `/c/Users/${name}`],
  };
  for (const escape of ["\\n", "\\r", "\\t", "%3D", "%0a"]) {
    for (const [kind, texts] of Object.entries(samples)) {
      for (const text of texts) {
        assert.deepEqual(findPrivateData(`"a${escape}${text}"`), [kind], `${escape} ${text}`);
      }
    }
  }
});

// Minified files have very long lines, and the hook must stay fast.
test("stays fast on long repetitive text", () => {
  for (const piece of ["wsl+", "eyJ"]) {
    const text = piece.repeat(Math.ceil(200_000 / piece.length));
    const start = performance.now();
    assert.deepEqual(findPrivateData(text), []);
    const took = performance.now() - start;
    assert.ok(took < 1000, `${piece}: ${Math.round(took)} ms`);
  }
});

test("returns every kind found", () => {
  const text = `${detected.email[0]}\n${detected.token[0]}`;
  assert.deepEqual(findPrivateData(text), ["email", "token"]);
});

test("allows GitHub addresses, generic paths, hashes and versions", () => {
  const allowed = [
    ["12345+someone", "users.noreply.github.com"].join("@"),
    ["git", "github.com:owner/repo.git"].join("@"),
    ["git", "github.com"].join("@"),
    "~/notes $HOME/notes /root/.cache /tmp/work",
    `clone from ${["git", "github.com"].join("@")}.`,
    "https://example.org/home/page",
    "https://users/settings",
    "https://example.org/a-b/home/page",
    "https://wsl.example.org/docs/home/page",
    "/home/<user>/notes",
    "npm:some-package@1.2.3",
    "sha512-" + "AbC+dEf/0123456789".repeat(5) + "==",
    "0123456789abcdef".repeat(3).slice(0, 40),
    "a-task-with-a-rather-long-hyphenated-name",
  ];
  for (const sample of allowed) assert.deepEqual(findPrivateData(sample), [], sample);
});

// The hook checks what is staged; otherwise check the files as they are now.
function content(file: string): Buffer | undefined {
  if (process.env.PRIVACY_STAGED) return git(root, "cat-file", "blob", `:0:${file}`);
  const path = join(root, file);
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return; // deleted
  return stats.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path);
}

test("tracked files and their names hold no private data", () => {
  const found = gitPaths(root, "ls-files", "-z").flatMap((file, index) => {
    const data = content(file);
    // Not the name itself: this is printed.
    const name = findPrivateData(file).map((kind) => `the name of a tracked file (number ${index + 1} of git ls-files): ${kind}`);
    return [...name, ...(data ? privateLines(file, data).map((line) => `${file}:${line}`) : [])];
  });
  assert.deepEqual(found, []);
});
