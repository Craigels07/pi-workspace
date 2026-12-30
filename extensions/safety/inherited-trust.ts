// Pi's trust in a project also covers every folder below it, and a sandboxed command can write a .pi folder there.
// Only Node's own modules here: bin/pi-next runs this before each start.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

// The trusted folder above `cwd`, if the owner never decided about `cwd` itself and something below that folder holds
// files that Pi would load.
export function inheritedTrust(workspace: string, cwd: string): string | undefined {
  const file = join(workspace, "trust.json");
  if (!existsSync(file)) return;
  const decisions = JSON.parse(readFileSync(file, "utf8"));
  const start = realpathSync(cwd);
  const config = join(start, ".pi");
  let holdsSome = existsSync(config) && readdirSync(config).length > 0;
  for (let folder = start; typeof decisions[folder] !== "boolean"; folder = dirname(folder)) {
    // Pi looks for skills in every folder on the way up.
    holdsSome ||= existsSync(join(folder, ".agents", "skills"));
    const above = dirname(folder);
    if (above === folder) return;
    if (decisions[above] === true && holdsSome) return above;
  }
}
