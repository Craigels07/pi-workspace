// Fetches one page from the public web, and nothing else: not this computer, not the local network. Pi runs
// outside the sandbox, and programs with the owner's logins listen here. Sends no cookies and no logins.
import { lookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const maxBytes = 5_000_000;
const maxMs = 20_000;
const maxRedirects = 5;

export type Page = { url: URL; type: string; text: string; cut: boolean };

// Everything that is not the public internet, from the registries of special addresses.
const special = new BlockList();
for (const range of [
  ...["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24"],
  ...["192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"],
  "168.63.129.16/32", // Azure's metadata
]) {
  const [net, bits] = range.split("/");
  special.addSubnet(net, Number(bits), "ipv4");
}
// Of IPv6, only 2000::/3 is public. In it, these are not, or hold an IPv4 address.
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(net, bits, "ipv6");

// This computer and its neighbours can have public addresses too.
function isNear(address: string, family: "ipv4" | "ipv6"): boolean {
  const near = new BlockList();
  for (const { cidr, family } of Object.values(networkInterfaces()).flatMap((list) => list ?? [])) {
    const [net, bits] = (cidr ?? "").split("/");
    if (bits) near.addSubnet(net, Number(bits), family === "IPv6" ? "ipv6" : "ipv4");
  }
  return near.check(address, family);
}

export function isPublic(address: string): boolean {
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  if (isIP(address) === 0 || special.check(address, family) || isNear(address, family)) return false;
  return family === "ipv4" || publicV6.check(address, family);
}

// `mayFollow` decides about a redirect to another site.
export async function fetchPage(address: URL, mayFollow: (to: URL) => boolean, signal?: AbortSignal): Promise<Page> {
  const limit = AbortSignal.timeout(maxMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  let url = address;
  try {
    for (let redirects = 0; ; redirects++) {
      const response = await request(url, stop);
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.destroy();
        if (redirects === maxRedirects) throw new Error("it redirects too often");
        const next = URL.parse(response.headers.location, url);
        if (!next) throw new Error("it redirects to something that is not an address");
        if (next.host !== url.host && !mayFollow(next)) throw new Error(`it redirects to ${next.href}. If you need that page, read that address`);
        url = next;
        continue;
      }
      const type = (response.headers["content-type"] ?? "text/plain").toLowerCase();
      const problem = status !== 200 ? `the site answered with status ${status}` : !readable(type) ? `it is not text but ${type.split(";")[0]}` : undefined;
      if (problem) {
        response.destroy();
        throw new Error(problem);
      }
      const { body, cut } = await read(response);
      return { url, type, text: decode(body, type), cut };
    }
  } catch (error) {
    if (limit.aborted && !signal?.aborted) throw new Error(`no answer within ${maxMs / 1000} seconds`);
    throw error;
  }
}

async function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) {
    throw new Error("only plain http and https addresses can be read, without a login or a port");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await unlessStopped(lookup(host, { all: true }), signal);
  if (found.length === 0 || !found.every(({ address }) => isPublic(address))) {
    throw new Error(`${host} leads to this computer or a private network, which web_read never opens`);
  }
  // Connect only to what was checked: a second look at the name could give another answer.
  const checked = (_host: string, options: { all?: boolean }, done: (...result: any[]) => void) =>
    options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  return new Promise((resolve, reject) => {
    const headers = { "user-agent": "Mozilla/5.0 (compatible; web_read)", accept: "text/html,text/*;q=0.9,application/json;q=0.8,*/*;q=0.1", "accept-encoding": "gzip" };
    // An agent of its own, so that no proxy and no open connection is used.
    (url.protocol === "https:" ? https : http).get(url, { agent: false, lookup: checked, headers, signal }, resolve).on("error", reject);
  });
}

function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    work.then(resolve, reject);
  });
}

const readable = (type: string) => /^(text\/|application\/([\w.-]+\+)?(json|xml|javascript|yaml|x-yaml|toml)\b)/.test(type);

async function read(response: IncomingMessage): Promise<{ body: Buffer; cut: boolean }> {
  const encoding = response.headers["content-encoding"]?.toLowerCase() ?? "identity";
  const unpack = { gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress }[encoding]?.();
  if (!unpack && encoding !== "identity") throw new Error(`it is packed as ${encoding}`);
  const source = unpack ? response.on("error", (error) => unpack.destroy(error)).pipe(unpack) : response;
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of source) {
      chunks.push(chunk);
      length += chunk.length;
      if (length > maxBytes) return { body: Buffer.concat(chunks).subarray(0, maxBytes), cut: true };
    }
  } finally {
    response.destroy();
  }
  return { body: Buffer.concat(chunks), cut: false };
}

function decode(body: Buffer, type: string): string {
  const named = /charset=["']?([\w-]+)/i;
  const charset = named.exec(type)?.[1] ?? named.exec(body.subarray(0, 2_000).toString("latin1"))?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString(); // a name that is not known
  }
}
