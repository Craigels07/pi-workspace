// A local stand-in for OpenAI. It imitates only documented endpoints and events.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const GOOD_KEY = "test-key-not-real-0001";
export const answerSdp = (video = "recvonly") =>
  ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendrecv",
    video === "rejected" ? "m=video 0 UDP/TLS/RTP/SAVPF 102" : "m=video 9 UDP/TLS/RTP/SAVPF 102",
    `a=${video === "rejected" ? "inactive" : video}`, ""].join("\r\n");

function frame(text: string) {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
  return Buffer.concat([head, data]);
}
function unframe(buffer: any, onText: (text: string) => void, onClose: () => void) {
  for (;;) {
    if (buffer.length < 6) return buffer;
    let length = buffer[1] & 127, at = 2;
    if (length === 126) { length = buffer.readUInt16BE(2); at = 4; }
    if (buffer.length < at + 4 + length) return buffer;
    const mask = buffer.subarray(at, at + 4);
    const data = Buffer.from(buffer.subarray(at + 4, at + 4 + length)).map((b: number, i: number) => b ^ mask[i % 4]);
    if ((buffer[0] & 15) === 8) onClose();
    else if ((buffer[0] & 15) === 1) onText(data.toString());
    buffer = buffer.subarray(at + 4 + length);
  }
}

export async function fakeOpenAI() {
  const fake: any = {
    requests: [], commands: [], sockets: new Set(), created: 0, closed: 0, hangups: 0,
    // Switches the tests change:
    status: 201, errorBody: null, video: "recvonly", delayMs: 0, refuseAttach: false, answerClose: true, hangupStatus: 200, hangupDelayMs: 0, answer: null,
    onCommand: null,
    emit(event: object) {
      const text = JSON.stringify({ event_id: `evt_${randomUUID()}`, ...event });
      for (const s of fake.sockets) s.write(frame(text));
    },
    drop() { for (const s of fake.sockets) s.destroy(); },
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    if (fake.extra?.(request, response, body)) return;
    const json = (status: number, value?: object) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(value ? JSON.stringify(value) : ""); };
    fake.requests.push({ path: request.url, body: body && JSON.parse(body) });
    if (request.headers.authorization !== `Bearer ${GOOD_KEY}`) {
      return json(401, { error: { type: "invalid_request_error", code: "invalid_api_key", message: `Incorrect API key provided: ${request.headers.authorization}` } });
    }
    if (request.url === "/v1/live/sessions") {
      await new Promise((r) => setTimeout(r, fake.delayMs));
      if (fake.status !== 201) return json(fake.status, fake.errorBody ?? { error: { type: "server_error", code: "server_error", message: "x" } });
      fake.created++;
      fake.sessionId = `live_${fake.created}`;
      return json(201, { session: { id: fake.sessionId }, transport: { type: "webrtc", sdp: fake.answer ? await fake.answer(JSON.parse(body).transport.sdp) : answerSdp(fake.video) } });
    }
    if (/^\/v1\/live\/sessions\/[^/]+\/hangup$/.test(request.url)) {
      await new Promise((r) => setTimeout(r, fake.hangupDelayMs));
      fake.hangups++;
      return json(fake.hangupStatus);
    }
    json(404, { error: { code: "not_found" } });
  });
  server.on("upgrade", (request, socket) => {
    socket.on("error", () => {});
    if (fake.refuseAttach || request.headers.authorization !== `Bearer ${GOOD_KEY}` || request.url !== `/v1/live/sessions/${fake.sessionId}/attach`) {
      return socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
    }
    const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    fake.sockets.add(socket);
    socket.on("close", () => fake.sockets.delete(socket));
    let rest: any = Buffer.alloc(0);
    socket.on("data", (data) => {
      rest = unframe(Buffer.concat([rest, data]), (text) => {
        const command = JSON.parse(text);
        fake.commands.push(command);
        fake.onCommand?.(command);
        if (command.type === "session.close" && fake.answerClose) {
          fake.closed++;
          fake.emit({ type: "session.closed", reason: "close_requested", usage: fake.finalUsage ?? { seconds: 15 }, session: { id: fake.sessionId } });
        }
      }, () => socket.end());
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fake.port = (server.address() as AddressInfo).port;
  fake.base = `http://127.0.0.1:${fake.port}`;
  fake.stop = () => { fake.drop(); server.close(); server.closeAllConnections(); };
  return fake;
}
