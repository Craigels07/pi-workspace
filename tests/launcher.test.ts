// Run bin/setup first: these tests start the Pi installed in this repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { copyWorkspace } from "./support/workspace.ts";

const root = resolve(import.meta.dirname, "..");
const launcher = join(root, "bin", "pi-next");
const settingsPath = join(root, "settings.json");
const temps: string[] = [];

// Spaces in the name catch unquoted paths in the launcher.
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi next "));
  temps.push(dir);
  return dir;
}

after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// Only PATH is inherited, so no key from the environment reaches Pi. Pi can still
// read the repository's auth.json once signed in, so never make model calls here.
function run(args: string[], { home = tempDir(), command = launcher, env = {} } = {}) {
  const result = spawnSync(command, args, {
    cwd: tempDir(),
    env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: "1", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

// Nothing listens there, so no request can leave the machine.
const deadProxy = { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9" };

const readJson = (...path: string[]) => JSON.parse(readFileSync(join(root, ...path), "utf8"));
type Entry = string | { source: string };
const entries = (): Entry[] => readJson("settings.json").packages;
const packages = (): string[] => entries().map((entry) => (typeof entry === "string" ? entry : entry.source));

// { name: version } from the "npm:name@version" entries in settings.json.
function pins(): Record<string, string> {
  return Object.fromEntries(
    packages().map((source) => {
      const at = source.lastIndexOf("@");
      return [source.slice("npm:".length, at), source.slice(at + 1)];
    }),
  );
}

test("runs the workspace Pi from another directory", () => {
  assert.equal(run(["--version"]).stdout.trim(), "1.12.0");
});

test("runs through a symlink", () => {
  const link = join(tempDir(), "pi-link");
  symlinkSync(launcher, link);
  assert.equal(run(["--version"], { command: link }).stdout.trim(), "1.12.0");
});

test("a start creates nothing in $HOME/.pi and leaves settings alone", () => {
  const home = tempDir();
  // A copy, so that listing models cannot use the owner's sign-in.
  const workspace = copyWorkspace(join(tempDir(), "workspace"));
  run(["--list-models"], { home, command: join(workspace, "bin", "pi-next") });
  assert.equal(existsSync(join(home, ".pi")), false);
  assert.equal(readFileSync(join(workspace, "settings.json"), "utf8"), readFileSync(settingsPath, "utf8"));
});

// Without offline mode Pi installs what is missing. npm is replaced by a program that only leaves a file.
test("a start installs nothing and changes no package", () => {
  const dir = tempDir();
  const workspace = copyWorkspace(join(dir, "workspace"));
  const settings = join(workspace, "settings.json");
  const fakeNpm = join(dir, "npm");
  writeFileSync(fakeNpm, `#!/bin/sh\necho "$@" >> '${dir}/npm-calls'\n`, { mode: 0o755 });
  const start = (command: string, ...npmCommand: string[]) => {
    writeFileSync(settings, JSON.stringify({ ...readJson("settings.json"), npmCommand }));
    const before = readFileSync(settings, "utf8");
    const { stderr } = run(["--list-models"], { command, env: { PI_OFFLINE: "", PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: workspace, ...deadProxy } });
    assert.doesNotMatch(stderr, /not listed/);
    assert.equal(readFileSync(settings, "utf8"), before);
  };
  const installed = join(workspace, "npm", "node_modules");
  // What an older version of this workspace left behind stays, and stays unused.
  rmSync(join(installed, "pi-subagents"), { recursive: true, force: true });
  mkdirSync(join(installed, "pi-subagents"));
  const leftover = { name: "pi-subagents", version: "0.91.0", type: "module", pi: { extensions: ["./index.js"] } };
  writeFileSync(join(installed, "pi-subagents", "package.json"), JSON.stringify(leftover));
  writeFileSync(join(installed, "pi-subagents", "index.js"), `throw new Error("loaded a package that is not listed");\n`);
  const names = readdirSync(installed);
  start(join(workspace, "bin", "pi-next"), fakeNpm);
  assert.equal(existsSync(join(dir, "npm-calls")), false);
  assert.deepEqual(readdirSync(installed), names);

  // The file does appear when a package is missing and Pi starts without the launcher, so this test can fail.
  rmSync(join(installed, "cc-safety-net"));
  start(join(workspace, "node_modules", ".bin", "pi"), fakeNpm);
  const calls = readFileSync(join(dir, "npm-calls"), "utf8");
  assert.match(calls, /cc-safety-net@2\.12\.7/);
  assert.doesNotMatch(calls, /pi-subagents/);
});

test("a missing package, or another version of it, stops the start and names bin/setup", () => {
  const workspace = copyWorkspace(join(tempDir(), "workspace"));
  const start = () =>
    spawnSync(join(workspace, "bin", "pi-next"), ["--version"], {
      cwd: tempDir(),
      env: { HOME: tempDir(), PATH: process.env.PATH, PI_OFFLINE: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
  assert.equal(start().status, 0);
  // Both forms that settings.json allows, and a name with a scope.
  const settings = { ...readJson("settings.json"), packages: ["npm:@some/tool@1.2.3", { source: "npm:pi-sandbox@0.9.2", skills: [] }] };
  writeFileSync(join(workspace, "settings.json"), JSON.stringify(settings, null, 2));
  const refused = (name: string) => {
    const { status, stdout, stderr } = start();
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.ok(stderr.includes(name) && /bin\/setup/.test(stderr), stderr);
  };
  refused("@some/tool");
  const manifest = join(workspace, "npm", "node_modules", "@some", "tool", "package.json");
  mkdirSync(dirname(manifest), { recursive: true });
  refused("@some/tool");
  writeFileSync(manifest, JSON.stringify({ name: "@some/tool", version: "1.2.4" }));
  refused("@some/tool");
  writeFileSync(manifest, JSON.stringify({ name: "@some/tool", version: "1.2.3" }));
  assert.equal(start().status, 0);
  rmSync(join(workspace, "npm", "node_modules", "pi-sandbox"), { recursive: true });
  refused("pi-sandbox");
});

test("pi-subagents is no longer installed", () => {
  for (const file of ["settings.json", "npm/package.json", "npm/package-lock.json"]) {
    assert.ok(!readFileSync(join(root, file), "utf8").includes("pi-subagents"), file);
  }
});

test("every package is pinned to an exact version", () => {
  assert.ok(packages().length > 0);
  for (const source of packages()) assert.match(source, /^npm:.+@\d+\.\d+\.\d+$/);
});

test("uses this repository as the config directory, with its packages installed", () => {
  const { stdout } = run(["list"]);
  for (const [name, version] of Object.entries(pins())) {
    assert.ok(stdout.includes(join(root, "npm", "node_modules", name)), stdout);
    assert.equal(readJson("npm", "node_modules", name, "package.json").version, version, name);
  }
});

test("settings.json, npm/package.json and its lockfile pin the same versions", () => {
  const lock = readJson("npm", "package-lock.json").packages;
  assert.deepEqual(readJson("npm", "package.json").dependencies, pins());
  assert.deepEqual(lock[""].dependencies, pins());
  for (const [name, version] of Object.entries(pins())) {
    assert.equal(lock[`node_modules/${name}`].version, version, name);
  }
});

test("every downloaded lockfile entry has an integrity hash", () => {
  for (const file of ["package-lock.json", "npm/package-lock.json"]) {
    for (const [path, entry] of Object.entries<any>(readJson(file).packages)) {
      // The root is this project; bundled entries arrive inside their parent's archive.
      if (path === "" || entry.inBundle) continue;
      assert.ok(entry.integrity, `${file}: ${path}`);
    }
  }
});

test("packages bring no second copy of Pi", () => {
  const paths = Object.keys(readJson("npm", "package-lock.json").packages);
  assert.deepEqual(paths.filter((path) => path.includes("@earendil-works/pi-")), []);
});

test("warns about shared skills", () => {
  const home = tempDir();
  mkdirSync(join(home, ".agents", "skills", "example"), { recursive: true });
  assert.match(run(["--version"], { home }).stderr, /\.agents\/skills/);
});

test("stays quiet without shared skills", () => {
  const home = tempDir();
  mkdirSync(join(home, ".agents", "skills"), { recursive: true });
  assert.equal(run(["--version"], { home }).stderr, "");
});

// A workspace whose "Pi" only prints its PATH.
function pathPrinter({ allowWrite = ["."] } = {}) {
  const base = realpathSync(tempDir());
  const workspace = join(base, "workspace");
  for (const dir of ["workspace/bin", "workspace/node_modules/.bin", "project/bin", "it's kept/bin"]) {
    mkdirSync(join(base, dir), { recursive: true });
  }
  copyFileSync(launcher, join(workspace, "bin", "pi-next"));
  writeFileSync(join(workspace, "sandbox.json"), JSON.stringify({ filesystem: { denyRead: ["/x"], allowWrite } }, null, 2));
  writeFileSync(join(workspace, "settings.json"), "{}");
  writeFileSync(join(workspace, "node_modules", ".bin", "pi"), `#!/bin/sh\nprintf %s "$PATH"\n`, { mode: 0o755 });
  const start = (path: string[], cwd = join(base, "project")) =>
    spawnSync(join(workspace, "bin", "pi-next"), [], {
      cwd,
      env: { HOME: join(base, "home"), PATH: path.join(delimiter) },
      encoding: "utf8",
    });
  return { base, workspace, project: join(base, "project"), start };
}

const nodeDir = dirname(realpathSync(process.execPath));

test("folders that commands can write to are not on Pi's PATH", () => {
  const { base, project, workspace, start } = pathPrinter({ allowWrite: [".", "~/cache", "/opt/shared/*/bin"] });
  const outside = join(base, "it's kept", "bin");
  mkdirSync(join(base, "home", "cache", "bin"), { recursive: true });
  mkdirSync(join(base, "saved", "bin"), { recursive: true });
  const intoProject = join(base, "into-project");
  symlinkSync(join(project, "bin"), intoProject);
  // A command could point this one somewhere else later, so Pi gets the folder behind it.
  const outOfProject = join(project, "out-of-project");
  symlinkSync(outside, outOfProject);
  const saved = join(workspace, "sandbox-projects", `${createHash("sha256").update(project).digest("hex")}.json`);
  mkdirSync(dirname(saved));
  writeFileSync(saved, JSON.stringify({ filesystem: { allowWrite: [join(base, "saved")] } }));

  const writable = [project, join(project, "bin"), intoProject, join(base, "home", "cache", "bin"), join(base, "saved", "bin")];
  const { stdout, stderr } = start(["", ".", "bin", ...writable, outOfProject, nodeDir, ""]);
  assert.equal(stdout, [outside, nodeDir].join(delimiter), stderr);
});

test("a folder that only shares the start of its name with the project stays", () => {
  const { base, start } = pathPrinter();
  const similar = join(base, "project-tools");
  mkdirSync(similar);
  assert.equal(start([similar, nodeDir]).stdout, [similar, nodeDir].join(delimiter));
});

test("a missing node is named, with the folders that were left out", () => {
  const { project, start } = pathPrinter();
  const { status, stdout, stderr } = start([join(project, "bin")]);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /node was not found/);
  assert.ok(stderr.includes(join(project, "bin")), stderr);
});

test("a Node that is too old is named, with what to do", () => {
  const { base, start } = pathPrinter();
  const node = (version: string) => {
    const dir = join(base, "nodes", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "node"), `#!/bin/sh\n[ "$1" = --version ] && echo ${version} || exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    return start([dir, nodeDir]);
  };
  for (const version of ["v12.22.9", "v18.19.1", "v22.18.0"]) {
    const { status, stdout, stderr } = node(version);
    assert.equal(status, 1, version);
    assert.equal(stdout, "");
    assert.match(stderr, new RegExp(`Node 22\\.19 or later, and this is ${version}.*https://nodejs\\.org`));
  }
  for (const version of ["v22.19.0", "v24.0.0"]) assert.equal(node(version).status, 0, version);
});

test("an allowWrite list the launcher cannot read stops the start", () => {
  const { start } = pathPrinter({ allowWrite: [".", '/odd"path'] });
  const { status, stdout, stderr } = start([nodeDir]);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /allowWrite.*sandbox\.json/);
});

test("an approved path with brackets does not stop the start, and stays off the PATH", () => {
  const { base, project, workspace, start } = pathPrinter();
  const approved = join(base, "app", "[id]");
  mkdirSync(join(approved, "bin"), { recursive: true });
  const saved = join(workspace, "sandbox-projects", `${createHash("sha256").update(project).digest("hex")}.json`);
  mkdirSync(dirname(saved));
  writeFileSync(saved, JSON.stringify({ filesystem: { allowWrite: ["/a]b", approved], allowRead: ["/c"] } }, null, 2));
  const { status, stdout, stderr } = start([join(approved, "bin"), nodeDir]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, nodeDir);
});

test("with every folder left out, node is not taken from the current folder", () => {
  const { project, start } = pathPrinter();
  const marker = join(project, "ran");
  writeFileSync(join(project, "node"), `#!/bin/sh\ntouch '${marker.replaceAll("'", `'\\''`)}'\n`, { mode: 0o755 });
  const { status, stdout, stderr } = start([project, join(project, "bin")]);
  assert.equal(status, 1, stdout);
  assert.match(stderr, /node was not found/);
  assert.equal(existsSync(marker), false);
});

test("extensions cannot be left out, except after --unsafe", () => {
  const start = (args: string[]) =>
    spawnSync(launcher, args, { cwd: tempDir(), env: { HOME: tempDir(), PATH: process.env.PATH, PI_OFFLINE: "1" }, encoding: "utf8", timeout: 60_000 });
  for (const args of [["-ne"], ["--no-extensions"], ["-p", "hello", "-ne"], ["--model", "--", "-ne"], ["-ne", "--unsafe"]]) {
    const { status, stdout, stderr } = start([...args, "--version"]);
    assert.equal(status, 1, args.join(" "));
    assert.equal(stdout, "");
    assert.match(stderr, /turns off the safety checks/);
  }
  assert.equal(start(["--unsafe", "-ne", "--version"]).status, 0);
});
