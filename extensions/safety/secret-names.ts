// The one list of names that secret files have: for commands, file tools and the private copies of subagents.

// Copies of secret files and keys often get a suffix. Public keys and templates are fine.
const harmlessName = /\.(pub|example|sample|template|dist|defaults)$/i;
const secretName = new RegExp(
  `^(${[
    String.raw`\.env(\..*|rc)?|.+\.env|\.dev\.vars.*`,
    String.raw`.*\.(pem|key|ppk|p12|pfx|jks|keystore|tfvars|tfvars\.json)`,
    String.raw`id_(rsa|dsa|ecdsa|ed25519).*`,
    String.raw`(mcp-)?auth\.json|credentials(\.json)?|service[-_]?account.*\.json|secrets?\.(ya?ml|json|toml|ini|txt|properties)`,
    String.raw`\.(netrc|npmrc|pypirc|pgpass|git-credentials)`,
  ].join("|")})(~|\.(bak|backup|old|orig|save|copy|swp|[0-9]+))*$`,
  "is", // a name can hold a line break
);
export const secretFolder = /^(.*\/)?\.(env|ssh|aws|gnupg|docker|kube)\//is;

export const isSecret = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return secretFolder.test(path) || (secretName.test(name) && !harmlessName.test(name));
};

// Folders of installed and built files, with more files than can be looked through before each command. In a build
// folder itself secret files are looked for, but not in the folders below it.
const skipped = ["node_modules", ".git", "site-packages", ".venv", "venv", "__pycache__", ".tox"];
const built = ["dist", "build", "out", "target", ".next", ".nuxt", ".gradle", ".turbo"];

// Whether secret files are looked for in the folder with these names below the project.
export function isSearched(folders: string[]): boolean {
  const names = folders.map((name) => name.toLowerCase());
  return !names.some((name) => skipped.includes(name)) && !names.slice(0, -1).some((name) => built.includes(name));
}

// The same for a path below the project.
export const isSecretInProject = (path: string) => isSecret(path) && isSearched(path.split("/").slice(0, -1));
