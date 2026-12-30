// No project becomes trusted without the owner's answer. Pi trusts a project that holds nothing to trust, and keeps
// that trust if something appears during the session: /reload then loads it, and saves the trust for later. Pi has no
// hook for either, so this changes methods of Pi 1.12.0. The tests with /reload show whether that still works.
import {
  ExtensionSelectorComponent,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { askOwner } from "../questions/ask.ts";
import { inheritedTrust } from "./inherited-trust.ts";

function inherited(cwd: string): boolean {
  try {
    return inheritedTrust(getAgentDir(), cwd) !== undefined;
  } catch {
    return true;
  }
}

function undecided(cwd: string): boolean {
  try {
    return new ProjectTrustStore(getAgentDir()).get(cwd) === null;
  } catch {
    return true;
  }
}

export function trustNeedsAnAnswer(pi: ExtensionAPI) {
  // Without one of them, Pi would decide about trust by itself again. An error here ends Pi.
  const changed = { ProjectTrustStore: [ProjectTrustStore, "get", "set"], SettingsManager: [SettingsManager, "reload"], ExtensionSelectorComponent: [ExtensionSelectorComponent, "handleInput"] } as const;
  for (const [name, [{ prototype }, ...methods]] of Object.entries(changed)) {
    for (const method of methods) {
      if (typeof (prototype as any)[method] !== "function") throw new Error(`this Pi has no ${name}.${method}, which the question about trust needs. Install Pi 1.12.0 again with bin/setup, or adapt extensions/safety/trust.ts.`);
    }
  }

  // /trust and Pi's question at the start save with another method. Only what Pi decides itself comes through here.
  ProjectTrustStore.prototype.set = () => {
    throw new Error("only your own answer is saved, with /trust");
  };

  // Pi loads nothing from a folder that holds only files it does not know, so it does not ask, and takes the trust in the
  // folder above. The check gate looks here before it runs .pi/checks.json, and so must whatever reads such files later.
  const { get } = ProjectTrustStore.prototype;
  ProjectTrustStore.prototype.get = function (cwd) {
    return inherited(cwd) ? false : get.call(this, cwd);
  };

  const approved = process.argv.some((arg) => arg === "--approve" || arg === "-a");
  let startedEmpty = false;

  pi.on("project_trust", async ({ cwd }, ctx) => {
    // For a session of another folder, with --session or /resume. For the start folder, bin/pi-next has done the same.
    if (inherited(cwd)) return { trusted: "no" };
    const asks = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false }).getDefaultProjectTrust() === "ask";
    if (!undecided(cwd) || !asks || !ctx.hasUI) return { trusted: "undecided" };
    // Pi's own question has "Trust" first, and Enter from a request that is typed while Pi starts would choose it.
    const [notNow, never, now, always] = ["Do not trust (this session only)", "Do not trust", "Trust (this session only)", "Trust"];
    const question = `Trust project folder?\n${cwd}\n\nPi then loads its settings and skills, and runs its extensions outside the sandbox.`;
    const answer = await askOwner(ctx, question, [notNow, never, now, always]);
    if (answer === never || answer === always) new ProjectTrustStore(getAgentDir()).setMany([{ path: cwd, decision: answer === always }]);
    return { trusted: answer === now || answer === always ? "yes" : "no" };
  });

  pi.on("session_start", (event, ctx) => {
    const holdsSome = hasTrustRequiringProjectResources(ctx.cwd);
    startedEmpty = !holdsSome;
    if (ctx.isProjectTrusted() || process.env.PI_SUBAGENT_RUN) return;
    const below = inherited(ctx.cwd);
    if (!below && (event.reason !== "reload" || !holdsSome || !undecided(ctx.cwd))) return;
    const what = below ? "You trust a folder above this one, but this one has its own files" : "This project now has files";
    const text = `${what} that need your trust, in .pi or .agents/skills. They were not loaded. If you want them, look at them, then use /trust and restart Pi.`;
    if (ctx.hasUI) ctx.ui.notify(text, "warning");
    else console.error(`safety: ${text}`);
  });

  // The last moment before Pi loads the project's files again.
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason !== "reload" || approved || !hasTrustRequiringProjectResources(ctx.cwd)) return;
    if (!inherited(ctx.cwd) && !(startedEmpty && undecided(ctx.cwd))) return;
    const { reload } = SettingsManager.prototype;
    SettingsManager.prototype.reload = function () {
      SettingsManager.prototype.reload = reload;
      this.setProjectTrusted(false);
      return reload.call(this);
    };
  });
}
