// European mode: Pi sends requests only to the models on the "eu" list. It controls where model
// requests go, and makes no legal claim.
import { ModelRuntime, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Check on each update of Pi that every request still goes through prepareRequest, then change this.
const checkedVersion = "1.12.0";

type Named = { provider: string; id: string };

export function onlyEuropean(pi: ExtensionAPI, allowed: string[]): void {
  // Pi does not start if an extension cannot load.
  if (allowed.length === 0) throw new Error('European mode needs a model, but the "eu" list in roles.json is empty.');

  if (VERSION !== checkedVersion) {
    throw new Error(`European mode was checked with Pi ${checkedVersion} only, and this is ${VERSION}`);
  }

  // Every request goes through this method of Pi: answers, summaries, images, and calls by
  // extensions. Pi has no hook that can refuse one.
  const runtime = ModelRuntime.prototype as unknown as { prepareRequest(model: Named, options: unknown): Promise<unknown> };
  const prepare = runtime.prepareRequest;
  runtime.prepareRequest = async function (model, options) {
    const name = `${model.provider}/${model.id}`;
    if (!allowed.includes(name)) throw new Error(`European mode: ${name} is not on the "eu" list in roles.json`);
    return prepare.call(this, model, options);
  };

  // Every role already uses the "eu" list. Put any other choice back, so that work can go on.
  async function check(model: Named | undefined, ctx: ExtensionContext) {
    if (!model || model.provider === "role" || allowed.includes(`${model.provider}/${model.id}`)) return;
    const line = `European mode: ${model.provider}/${model.id} is refused, now role/eu`;
    if (ctx.hasUI) ctx.ui.notify(line, "warning");
    else console.error(line);
    await pi.setModel(ctx.modelRegistry.find("role", "eu")!);
  }
  // From --model, the settings or a resumed session, and then from /model or Ctrl+P.
  pi.on("session_start", (_event, ctx) => check(ctx.model, ctx));
  pi.on("model_select", (event, ctx) => check(event.model, ctx));
}
