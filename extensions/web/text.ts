// Turns HTML into plain text with headings, lists, code and links. Reads the page once from start to end, so
// that no page can keep Pi busy.
const skipped = new Set(["title", "script", "style", "svg", "noscript", "template", "iframe", "nav", "footer", "form", "button", "select"]);
const blocks = new Set(["p", "div", "section", "article", "main", "header", "aside", "ul", "ol", "dl", "dt", "dd", "table", "tr", "blockquote", "pre", "figure", "figcaption", "hr", "details", "summary"]);
const named: Record<string, string> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·" },
  ...{ lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", times: "×", deg: "°" },
  ...{ rarr: "→", larr: "←", euro: "€", pound: "£", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è" },
};

const unescape = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,8}));/gi, (all, decimal, hex, name) => {
    if (name) return named[name] ?? all;
    const code = decimal ? Number(decimal) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

// Without control characters, which could change what the terminal shows, and without invisible ones and those
// that change the direction of text, which could hide something from the owner.
export const clean = (text: string) => text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{DI}]/gu, "");

export function htmlToText(html: string, base: URL): { title: string; text: string } {
  const title = unescape(/<title[^>]{0,500}>([^<]{0,500})/i.exec(html.slice(0, 100_000))?.[1] ?? "").replace(/\s+/g, " ").trim();
  // Most pages mark their main part. If that is nearly empty, take everything.
  const start = html.search(/<(main|article)[\s>]/i);
  const main = start < 0 ? "" : convert(html.slice(start, endOf(html, start)), base);
  return { title: clean(title), text: clean(main.length > 200 ? main : convert(html, base)) };
}

function endOf(html: string, start: number): number {
  const last = Math.max(html.lastIndexOf("</main>"), html.lastIndexOf("</article>"));
  return last > start ? last : html.length;
}

function convert(html: string, base: URL): string {
  const out: string[] = [];
  let pre = 0;
  let link: { href: string; at: number } | undefined;
  const say = (raw: string) => {
    const text = unescape(raw);
    out.push(pre > 0 ? text : text.replace(/\s+/g, " "));
  };

  for (let at = 0; at < html.length; ) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      say(html.slice(at));
      break;
    }
    if (open > at) say(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      at = after(html, "-->", open + 4);
      continue;
    }
    const tag = /<(\/?)([a-z][a-z0-9]{0,20})/iy;
    tag.lastIndex = open;
    const match = tag.exec(html);
    if (!match && !/[!?\/]/.test(html[open + 1] ?? "")) {
      out.push("<"); // Not a tag.
      at = open + 1;
      continue;
    }
    at = after(html, ">", open);
    if (!match) continue;
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    if (skipped.has(name)) {
      if (!closing && html[at - 2] !== "/") at = endOfElement(html, name, at);
    } else if (/^h[1-6]$/.test(name)) out.push(closing ? "\n\n" : `\n\n${"#".repeat(Number(name[1]))} `);
    else if (name === "pre") {
      pre = Math.max(0, pre + (closing ? -1 : 1));
      out.push("\n```\n");
    } else if (name === "br") out.push("\n");
    else if (name === "li") out.push(closing ? "" : "\n- ");
    else if (name === "td" || name === "th") out.push(closing ? " | " : "");
    else if (name === "code" && pre === 0) out.push("`");
    else if (blocks.has(name)) out.push(name === "tr" ? "\n" : "\n\n");
    else if (name === "a" && !closing) {
      const href = /\shref\s*=\s*(?:"([^"]{1,1000})"|'([^']{1,1000})'|([^\s>"']{1,1000}))/i.exec(html.slice(open, Math.min(at, open + 3_000)));
      const url = href && URL.parse(unescape(href[1] ?? href[2] ?? href[3]).trim(), base);
      link = url && /^https?:$/.test(url.protocol) && url.href.split("#")[0] !== base.href ? { href: url.href, at: out.length } : undefined;
    } else if (name === "a" && link) {
      const text = out.splice(link.at).join("");
      out.push(text.trim() ? `[${text.trim()}](${link.href})` : text);
      link = undefined;
    }
  }
  const lines = out.join("").split("\n").map((line) => line.trimEnd());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// The place after the next `end`. Without one, the page ends here.
function after(html: string, end: string, from: number): number {
  const found = html.indexOf(end, from);
  return found < 0 ? html.length : found + end.length;
}

function endOfElement(html: string, name: string, from: number): number {
  const end = new RegExp(`</${name}\\b`, "gi");
  end.lastIndex = from;
  const found = end.exec(html);
  return found ? after(html, ">", found.index) : html.length;
}
