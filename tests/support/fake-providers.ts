// A Pi extension: points the real providers at the local server in PI_FAKE_SERVER, with invented
// keys. Pi's own provider code then runs unchanged, so errors have the text they have in real use.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editFamilies } from "../../extensions/model-roles/edits.ts";
import { reviewModelFor } from "../../extensions/model-roles/roles.ts";

const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "invented" } };
const keys: Record<string, string> = {
  anthropic: "invented",
  "openai-codex": `x.${btoa(JSON.stringify(claims))}.x`, // Pi reads the account from the token
  google: "invented",
  "cloudflare-workers-ai": "invented",
};

export default function (pi: ExtensionAPI) {
  const signedOut = (process.env.PI_FAKE_SIGNED_OUT ?? "").split(",");
  for (const [provider, apiKey] of Object.entries(keys)) {
    const baseUrl = `${process.env.PI_FAKE_SERVER}/${provider}`;
    pi.registerProvider(provider, signedOut.includes(provider) ? { baseUrl } : { baseUrl, apiKey });
  }

  // What another extension might do: call a model directly.
  pi.registerCommand("ask", {
    description: "Ask one model directly",
    handler: async (args, ctx) => {
      const [provider, ...id] = args.split("/");
      const model = ctx.modelRegistry.find(provider, id.join("/"))!;
      const message = { role: "user" as const, content: "direct", timestamp: Date.now() };
      const answer = await ctx.modelRegistry.complete(model, { messages: [message] });
      ctx.ui.notify(`direct: ${answer.stopReason} ${answer.errorMessage ?? ""}`);
    },
  });

  // Tools from another extension. What they do is not known, whatever their names.
  for (const tool of process.env.PI_FAKE_TOOLS?.split(",") ?? []) {
    const parameters = { type: "object", properties: {} } as any;
    pi.registerTool({ name: tool, label: tool, description: tool, parameters, execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
  }

  // As when the user picks another model while a tool runs.
  const later = process.env.PI_FAKE_CHOOSE_LATER?.split("/");
  if (later) pi.on("tool_result", async (_event, ctx) => void (await pi.setModel(ctx.modelRegistry.find(later[0], later[1])!)));

  // What an extension that makes titles or summaries does: ask another role after every step.
  const side = process.env.PI_FAKE_SIDE_ASK?.split("/");
  if (side) {
    pi.on("turn_end", async (_event, ctx) => {
      const message = { role: "user" as const, content: "a title", timestamp: Date.now() };
      await ctx.modelRegistry.streamSimple(ctx.modelRegistry.find(side[0], side[1])!, { messages: [message] }).result();
    });
  }

  // Something that keeps changing the role, also after a failure.
  const roles = process.env.PI_FAKE_ALTERNATE?.split(",");
  if (roles) {
    pi.on("turn_end", async (_event, ctx) => {
      roles.push(roles.shift()!);
      await pi.setModel(ctx.modelRegistry.find("role", roles[0])!);
    });
  }

  // As /model does.
  pi.registerCommand("choose", {
    description: "Choose a model by hand",
    handler: async (args, ctx) => {
      const [provider, ...id] = args.split("/");
      await pi.setModel(ctx.modelRegistry.find(provider, id.join("/"))!);
    },
  });

  // As /fork and /tree do, back to before the last message.
  const lastTyped = (ctx: ExtensionContext) =>
    ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user")!.id;
  pi.registerCommand("branch-off", {
    description: "Fork before the last message",
    handler: async (_args, ctx) => void (await ctx.fork(lastTyped(ctx))),
  });
  pi.registerCommand("go-back", {
    description: "Go back in the same session",
    handler: async (_args, ctx) => void (await ctx.navigateTree(lastTyped(ctx))),
  });

  // What subagent code does before a review.
  pi.registerCommand("reviewer", {
    description: "Show who may have made changes, and who should review them",
    handler: async (_args, ctx) => {
      const families = editFamilies(ctx.sessionManager);
      ctx.ui.notify(JSON.stringify({ families, ...reviewModelFor(families) }));
    },
  });

  // As /compact does, but waits for the end.
  pi.registerCommand("shorten", {
    description: "Compact the session",
    handler: (_args, ctx) =>
      new Promise<void>((done) =>
        ctx.compact({
          onComplete: ({ summary }) => (ctx.ui.notify(`summary: ${summary}`), done()),
          onError: (error) => (ctx.ui.notify(`no summary: ${error.message}`), done()),
        }),
      ),
  });
}
