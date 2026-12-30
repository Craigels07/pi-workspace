// A local server that answers like Anthropic, the ChatGPT backend, Google and Cloudflare.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";

export type Reply = {
  status?: number; // with `body`: an error before the answer starts
  body?: unknown;
  text?: string;
  tool?: { name: string; input: object };
  breaks?: object | "drop"; // after the text or tool call: an error event, or a lost connection
  waitMs?: number;
  sources?: Array<{ url: string; title?: string }>; // what the provider's own web search found
};
export type Request = { model: string; body: string };

export async function fakeServer() {
  const replies = new Map<string, Reply[]>();
  const requests: Request[] = [];

  const server = createServer(async (request, response) => {
    const { model, body } = await read(request);
    // Pi asks for model lists and the like too.
    if (!model) return void response.writeHead(404).end();
    requests.push({ model, body });
    const queue = replies.get(model) ?? [];
    // The last reply repeats.
    const reply = (queue.length > 1 ? queue.shift() : queue[0]) ?? { text: `answer from ${model}` };
    if (reply.waitMs) await sleep(reply.waitMs);
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      return void response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    }
    stream(request.url!, response, reply);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    models: () => requests.map(({ model }) => model),
    reply: (model: string, ...list: Reply[]) => void replies.set(model, list),
    reset() {
      replies.clear();
      requests.length = 0;
    },
    close: () => (server.closeAllConnections(), server.close()),
  };
}

async function read(request: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  let raw = Buffer.concat(chunks);
  if (request.headers["content-encoding"] === "zstd") raw = zstdDecompressSync(raw);
  const body = raw.toString();
  const inPath = /models\/([^:]+):/.exec(request.url!)?.[1];
  return { model: inPath ?? (body ? JSON.parse(body).model : ""), body };
}

function stream(url: string, response: ServerResponse, reply: Reply) {
  const { text, tool, breaks, sources } = reply;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: any) => response.write(`${data.type ? `event: ${data.type}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  const events = url.startsWith("/anthropic") ? anthropic(text, tool) : url.startsWith("/openai-codex") ? codex(text, tool, sources) : sources ? google(text, sources) : completions(text);
  // The last events close the answer.
  for (const event of breaks ? events.slice(0, -2) : events) send(event);
  if (breaks === "drop") return void setTimeout(() => response.destroy(), 50);
  if (breaks) send(breaks);
  response.end();
}

function anthropic(text?: string, tool?: Reply["tool"]) {
  const block = tool ? { type: "tool_use", id: "toolu_1", name: tool.name, input: {} } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text };
  const message = { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
  return [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

function codex(text?: string, tool?: Reply["tool"], sources: Reply["sources"] = []) {
  const annotations = sources.filter(({ title }) => title).map((source) => ({ type: "url_citation", ...source }));
  const searched = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", sources: sources.map(({ url }) => ({ type: "url", url })) } };
  const item = tool
    ? { type: "function_call", id: "fc_1", call_id: "call_1", name: tool.name, arguments: JSON.stringify(tool.input) }
    : { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations }] };
  const start = tool ? { ...item, arguments: "" } : { ...item, status: "in_progress", content: [] };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
  return [
    { type: "response.created", response: { id: "resp_1" } },
    ...(sources.length > 0 ? [{ type: "response.output_item.done", output_index: 0, item: searched }] : []),
    { type: "response.output_item.added", output_index: 0, item: start },
    ...(tool
      ? [{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: JSON.stringify(tool.input) }]
      : [
          { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage } },
  ];
}

const google = (text: string | undefined, sources: Reply["sources"] = []) => [
  { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", groundingMetadata: { groundingChunks: sources.map(({ url, title }) => ({ web: { uri: url, title } })) } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } },
];

const completions = (text?: string) => [
  { id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
  { id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
];
