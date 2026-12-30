// A local MCP server over HTTP with a few tools like Linear's. Records the calls that reach it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const reading = { readOnlyHint: true };
const tools: Record<string, object | undefined> = {
  list_issues: reading,
  save_issue: { readOnlyHint: false },
  get_unmarked: undefined, // only its name says that it reads
  archive_issue: reading, // only the server says that it reads
};

export async function fakeMcp(extra: Record<string, object | undefined> = {}) {
  const calls: Array<{ name: string; arguments: any }> = [];
  const all = { ...tools, ...extra };
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { id, method, params } = text ? JSON.parse(text) : ({} as any);
    if (request.method !== "POST") return void response.writeHead(405).end();
    if (id === undefined) return void response.writeHead(202).end();
    const inputSchema = { type: "object", properties: { title: { type: "string" }, query: { type: "string" } } };
    const results: Record<string, () => object> = {
      initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }),
      "tools/list": () => ({ tools: Object.entries(all).map(([name, annotations]) => ({ name, description: `${name} of the tracker`, inputSchema, annotations })) }),
      "tools/call": () => (calls.push(params), { content: [{ type: "text", text: `ran ${params.name}` }] }),
    };
    const result = results[method]?.();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    calls,
    names: () => calls.map(({ name }) => name),
    close: () => (server.closeAllConnections(), server.close()),
  };
}
