// A Pi extension: a small invented internet. Names that end in .test get invented addresses, and connections to
// their public ones go to the local server on port PI_FAKE_SITE. Other connections stay as they are.
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const site = "93.184.215.14";
const names: Record<string, string[]> = { "inside.test": ["127.0.0.1"], "mixed.test": [site, "192.168.1.1"] };
let asked = 0;

export default function () {
  dns.lookup = (async (host: string) => {
    if (host === "rebind.test") return [{ address: asked++ === 0 ? site : "127.0.0.1", family: 4 }];
    if (!/\.test$|\.github\.com$/.test(host)) throw new Error(`the test asked for ${host}`);
    return (names[host] ?? [site]).map((address) => ({ address, family: 4 }));
  }) as any;
  syncBuiltinESMExports();

  // Ask the connection's own lookup for the address, as Node does.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...given: any[]) {
    const options = Array.isArray(given[0]) ? given[0][0] : given[0];
    if (!options?.lookup || !options.host) return connect.apply(this, given as any);
    options.lookup(options.host, { all: true }, (_error: unknown, found: any) => {
      const port = found[0].address === site ? Number(process.env.PI_FAKE_SITE) : options.port;
      connect.call(this, { host: "127.0.0.1", port } as any);
    });
    return this;
  } as any;
}
