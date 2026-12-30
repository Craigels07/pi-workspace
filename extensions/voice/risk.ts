// Which spoken requests and tool calls need the owner's click. Words and patterns only: this cannot
// know what a request means, so it is one of two nets, and neither is complete.
export type Kind = "destructive" | "outbound" | "money";

// English first, then German. A match only means that a click is needed.
const spoken: Record<Kind, string[]> = {
  destructive: [
    "delet\\w*", "eras(?:e|es|ing)", "wip(?:e|es|ing)", "destroy\\w*", "remov(?:e|es|ing|al)", "drop", "purge\\w*", "uninstall\\w*",
    "overwrit\\w*", "discard\\w*", "reset\\w*", "revert\\w*", "roll\\s?back", "trash", "clean (?:up|out)", "throw away", "get rid of", "force", "empty", "kill\\w*", "undo\\w*", "take down", "shut down",
    "lösch\\w*", "entfern\\w*", "verwerf\\w*", "überschreib\\w*", "zurücksetz\\w*", "rückgängig", "leer(?:e|en)",
  ],
  outbound: [
    "send\\w*", "e-?mail\\w*", "publish\\w*", "push\\w*", "deploy\\w*", "releas(?:e|es|ing)", "ship", "upload\\w*", "submit\\w*", "share",
    "tweet\\w*", "post", "reply", "respond to", "comment on", "merge\\w*", "invite", "announce",
    "put (?:it|this|that|them) (?:on|up)", "go(?:es|ing)? live", "message (?:him|her|them|the team)", "(?:open|create|file|raise|make) (?:an? |the )?(?:new )?(?:pull request|pr|merge request|issue|ticket)",
    "sende\\w*", "schick\\w*", "verschick\\w*", "veröffentlich\\w*", "hochlad\\w*",
  ],
  money: [
    "buy\\w*", "purchas\\w*", "(?<!in )order(?! to\\b|ed\\b|s? of\\b)", "pay", "payment\\w*", "subscri\\w*", "book (?:a|an|the|me)", "refund\\w*", "donat\\w*",
    "transfer", "top up", "credit card", "upgrade (?:the |my |our )?(?:plan|account)",
    "kauf\\w*", "bestell\\w*", "bezahl\\w*", "überweis\\w*", "abonnier\\w*",
  ],
};

// A program's name anywhere in the command, also after a path, a quote, `sudo` or `xargs`. This is no shell
// parser: it also matches a name that is only mentioned, and it misses what a script or a variable hides.
const name = "(?<![\\w.-])";
const rest = "[^\\n;|&]*";
// git, its own options, then the subcommand: "push" in a commit message is not one.
const git = `git(?:\\s+(?:(?:-[cC]|--(?:git-dir|work-tree|namespace|config-env|attr-source))\\s+(?!-)(?:"[^"]*"|'[^']*'|[^\\s"'])+|-\\S+))*\\s+`;
const shell: Record<Kind, string[]> = {
  destructive: [
    "(?:rm|rmdir|unlink|shred|truncate|mkfs\\S*|dd)\\s", `find\\s${rest}-delete`,
    `${git}(?:reset\\s${rest}--hard|clean\\s|restore\\s|(?:checkout|switch)\\s(?:${rest}\\s)?(?:\\.|--|-f|--force|--discard-changes)(?:[\\s;'"]|$)|branch\\s+${rest}-[dD]|stash\\s+(?:drop|clear))`,
    `(?:docker|kubectl|terraform)\\s+${rest}(?<=\\s)(?:prune|delete|destroy|rm)(?![\\w-])`,
  ],
  outbound: [
    `${git}push\\b`, `(?:npm|pnpm|yarn|cargo|bun)\\s${rest}\\bpublish\\b`, "twine\\s+upload", "docker\\s+push",
    `gh\\s${rest}\\b(?:pr|issue|release|repo|gist|workflow|run|label|discussion)\\s+(?!view|list|status|diff|checks|checkout|clone|download|watch)\\w+`,
    `gh\\s+api\\s${rest}(?:-X|--method|-f|-F|--field|--input)`,
    // Short options can be joined, as in -sd or -sXPOST.
    `curl\\s${rest}(?:(?<=\\s)-\\w*X\\s*(?!GET|HEAD)\\w|--request[\\s=]+(?!GET|HEAD)\\w|(?<=\\s)-[a-zA-Z]*[dFT]|--data|--json|--form|--upload-file)`,
    `wget\\s${rest}--post`, "(?:ssh|scp|sftp|sendmail|mail|mailx)\\s", `rsync\\s${rest}\\S:`, `(?:wrangler|vercel|netlify|flyctl|fly)\\s${rest}\\b(?:deploy|publish)\\b`,
  ],
  money: ["stripe\\s", `(?:hcloud|doctl)\\s${rest}create`, `terraform\\s${rest}\\bapply\\b`],
};

// Words in the names of tools that extensions add, such as linear_create_issue.
const toolWords: Record<Kind, RegExp> = {
  destructive: /_(delete|remove|archive|trash|drop|purge)(_|$)/,
  outbound: /_(create|update|save|send|post|publish|comment|reply|merge|upload|share|invite|submit)(_|$)/,
  money: /_(pay|buy|purchase|order|charge|refund|subscribe|transfer)(_|$)/,
};

const kinds = Object.keys(spoken) as Kind[];
const letter = "[\\p{L}\\p{N}_]";
const spokenPatterns = kinds.map((kind) => [kind, new RegExp(`(?<!${letter})(?:${spoken[kind].join("|").replaceAll("\\w", letter)})(?!${letter})`, "iu")] as const);
const shellPatterns = kinds.map((kind) => [kind, new RegExp(`${name}(?:${shell[kind].join("|")})`)] as const);
// Longer than this, checking could take long.
const MAX_LENGTH = 10_000;
const matching = (patterns: ReadonlyArray<readonly [Kind, RegExp]>, text: string) =>
  patterns.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);

export const spokenRisks = (text: string): Kind[] => matching(spokenPatterns, text);

export function toolRisks(tool: string, input: Record<string, unknown>, builtin: boolean): Kind[] {
  if (typeof input.command === "string" && input.command.length > MAX_LENGTH) return ["destructive"];
  if (typeof input.command === "string") return matching(shellPatterns, input.command.replaceAll("\\\n", " "));
  if (builtin) return [];
  const name = `_${tool.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}`;
  return kinds.filter((kind) => toolWords[kind].test(name));
}

// Text as it really is, on one line: a hidden line break could make a command look like a comment.
export const visible = (text: string): string =>
  text
    .replace(/ *\r?\n/g, " ⏎ ")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (character) => `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
