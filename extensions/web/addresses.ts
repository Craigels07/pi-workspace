// Which web addresses may be read without asking. An address can carry data to its site, so a model that a
// hostile text has tricked must not make up its own. Free are only those that the owner typed, that a search
// found, or that shell commands can reach anyway.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// How a subagent learns what is free in the main session. extensions/safety keeps it from commands.
const variable = "PI_WORKSPACE_WEB";
const maxPassedOn = 300; // the newest ones
const maxLength = 300;

// As it would be sent, without the part after "#". Undefined for anything but a plain web address.
export function webAddress(text: string): URL | undefined {
  const url = URL.parse(text.trim());
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return;
  url.hash = "";
  return url;
}

// The same page with http or https, and with or without a slash at the end.
const keyOf = (url: URL) => `${url.host}${url.pathname.replace(/\/$/, "")}${url.search}`;

// Every address in a text of the owner's, also without "https://".
export function addressesIn(text: string): URL[] {
  const typed = text.replace(/<file name="[^"]*">.*?<\/file>/gs, " "); // the content of @files is not typed
  const found = typed.match(/https?:\/\/[^\s<>"`]+|(?<![\w@.\/:-])(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}(?![\w@.-])(?:\/[^\s<>"`]*)?/gi) ?? [];
  return found
    .flatMap((address) => [address, address.replace(/[.,;:!?'*_)\]}]+$/, "")]) // it can end a sentence
    .map((address) => webAddress(/^https?:/i.test(address) ? address : `https://${address}`))
    .filter((url) => url !== undefined);
}

export function knownAddresses() {
  const pages = new Set<string>();
  const sites = new Set<string>();

  // One byte for each Gemini search of the session and its subagents.
  const newCounter = () => join(tmpdir(), `pi-gemini-${randomBytes(12).toString("hex")}`);
  let counter = newCounter();

  function passOn() {
    const short = [...pages].filter((key) => key.length <= maxLength).slice(-maxPassedOn);
    process.env[variable] = JSON.stringify({ pages: short, sites: [...sites], counter });
  }

  return {
    // The addresses that are new.
    add(urls: URL[]): string[] {
      const added = [...new Set(urls.map(keyOf))].filter((key) => !pages.has(key));
      added.forEach((key) => pages.add(key));
      passOn();
      return added;
    },
    addSite(url: URL) {
      sites.add(url.host);
      passOn();
    },
    restore(keys: string[]) {
      keys.forEach((key) => pages.add(key));
      passOn();
    },
    // In a subagent.
    takeOver() {
      const given = JSON.parse(process.env[variable] ?? "{}");
      given.pages?.forEach((key: string) => pages.add(key));
      given.sites?.forEach((site: string) => sites.add(site));
      counter = given.counter ?? counter;
    },
    counter: () => counter,
    newCounter,
    keepCounter(file: string) {
      counter = file;
      passOn();
    },
    isPage: (url: URL) => pages.has(keyOf(url)),
    isSite: (url: URL) => sites.has(url.host) || commandsReach(url.host),
  };
}

// The sites in sandbox.json, not those that the owner allowed for one project.
function commandsReach(host: string): boolean {
  const domains: string[] = JSON.parse(readFileSync(join(getAgentDir(), "sandbox.json"), "utf8")).network?.allowedDomains ?? [];
  return domains.some((domain) => (domain.startsWith("*.") ? host.endsWith(domain.slice(1)) : host === domain));
}
