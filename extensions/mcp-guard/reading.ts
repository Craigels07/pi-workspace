// Which MCP tools only read. A server's own word is not enough, and neither is a name.
type Tool = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

const reading = ["list", "get", "search", "read", "find", "fetch", "query", "retrieve", "describe", "view", "count", "aggregate"];
// As a whole word anywhere in the name. So get_update asks, but list_updates does not.
const changing = [
  ...["create", "update", "delete", "save", "replace", "archive", "unarchive", "send", "add", "remove", "set", "unset", "merge", "run", "write", "edit"],
  ...["modify", "change", "move", "rename", "copy", "insert", "append", "put", "patch", "upsert", "post", "publish", "upload", "import", "submit"],
  ...["execute", "exec", "start", "stop", "restart", "cancel", "trigger", "schedule", "close", "open", "reopen", "resolve", "assign", "unassign"],
  ...["share", "invite", "approve", "reject", "accept", "reset", "restore", "revoke", "enable", "disable", "install", "uninstall", "apply", "sync"],
  ...["purge", "clear", "drop", "destroy", "mark", "pin", "unpin", "link", "unlink", "deploy", "pay", "buy", "order", "book"],
  ...["notify", "comment", "push", "transfer", "make", "clone", "attach", "lock", "unlock", "toggle", "subscribe", "unsubscribe", "commit"],
];
// Pi's own, for the resources that a server offers.
const resourceTools = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

export const isMcp = (tool: string) => tool.startsWith("mcp__") || resourceTools.includes(tool);

// mcp__<server>__<tool>. With "__" in a server's name, this is too long, so the tool counts as a write.
export const nameOf = (tool: string) => tool.split("__").slice(2).join("__");

// list_issues, list-issues, ListIssues and listIssues are all "list", "issues".
function nameReads(name: string): boolean {
  if (!/^[\w.-]+$/.test(name)) return false;
  const words = (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).map((word) => word.toLowerCase());
  return reading.includes(words[0]) && !words.some((word) => changing.includes(word));
}

export function onlyReads(tool: string, all: Tool[]): boolean {
  if (resourceTools.includes(tool)) return true;
  const hints = all.find(({ name }) => name === tool)?.annotations;
  return hints?.readOnlyHint === true && hints.destructiveHint !== true && nameReads(nameOf(tool));
}
