// Puts the panel into the owner's Herdr, or takes it out again:
//   node voice/herdr-panel/setup.ts install [layout]
//   node voice/herdr-panel/setup.ts remove
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { voicePaths } from "../link.ts";

const app = process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
const mod = join(app, "mods", "pi-voice");
const note = join(mod, "installed.json"); // { layout, before, after, made }: the layout file's text around the change, and the folders made for it
const layoutFile = (name: string) => join(app, "layouts", `${name}.json`);
const entry = { id: "pi-voice", content: { mod: "pi-voice" }, edge: "right", align: "end" };

function save(path: string, text: string): void {
  const file = existsSync(path) ? realpathSync(path) : path; // a link stays a link
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

// The layout that Herdr shows now.
function shownLayout(): string | undefined {
  try {
    const { layout } = JSON.parse(readFileSync(join(app, "shared.json"), "utf8"));
    return typeof layout === "string" ? layout : undefined;
  } catch {
    return;
  }
}

function install(name = shownLayout()): string {
  if (!name) throw new Error(`Say which layout to use: a name from ${join(app, "layouts")}, without .json.`);
  if (!/^[\w-]+$/.test(name) || !existsSync(layoutFile(name))) throw new Error(`No layout "${name}" in ${join(app, "layouts")}.`);
  if (["main", "terminals", "win98"].includes(name)) {
    throw new Error(`Herdr restores its own layout "${name}" at every start. Make a copy, then install into that:\n  herdr-app do layout.clone '{"name":"${name}","as":"my-${name}"}'`);
  }
  if (existsSync(mod)) {
    if (!existsSync(note)) throw new Error(`${mod} exists and was not made by this installer.`);
    remove();
  }
  const before = readFileSync(layoutFile(name), "utf8");
  const layout = JSON.parse(before);
  layout.floating = [...(layout.floating ?? []), entry];
  const after = `${JSON.stringify(layout, null, 2)}\n`;
  // The mod, and the folder that it watches.
  const made: string[] = [];
  for (const folder of [voicePaths(homedir()).run, mod]) {
    for (let path = folder; !existsSync(path); path = dirname(path)) made.push(path);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  save(note, JSON.stringify({ layout: name, before, after, made }));
  for (const file of ["mod.json", "main.js", "state.js"]) cpSync(join(import.meta.dirname, file), join(mod, file));
  save(layoutFile(name), after);
  return `The live call panel is in the layout "${name}". It shows itself when a live call is on.`;
}

function remove(): string {
  if (!existsSync(note)) throw new Error("The live call panel is not installed.");
  const { layout: name, before, after, made } = JSON.parse(readFileSync(note, "utf8"));
  const file = layoutFile(name);
  if (existsSync(file)) {
    const now = readFileSync(file, "utf8");
    if (now === after) save(file, before);
    else {
      // Changed since. Take out only our entry.
      const layout = JSON.parse(now);
      const others = (layout.floating ?? []).filter(({ id }: { id: string }) => id !== entry.id);
      if (others.length !== (layout.floating ?? []).length) save(file, `${JSON.stringify({ ...layout, floating: others }, null, 2)}\n`);
    }
  }
  rmSync(mod, { recursive: true, force: true });
  for (const folder of made) {
    try {
      rmdirSync(folder); // only if it is empty
    } catch {
      // In use, or already gone.
    }
  }
  return "The live call panel is removed.";
}

const [what, name] = process.argv.slice(2);
try {
  if (what === "install") console.log(install(name));
  else if (what === "remove") console.log(remove());
  else throw new Error("Use: setup.ts install [layout], or setup.ts remove");
} catch (error: any) {
  console.error(error.message);
  process.exitCode = 1;
}
