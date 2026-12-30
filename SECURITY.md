# Security

This is a young personal project. It has had no independent security audit, and it comes without a guarantee. The aim is to stop mistakes, and to limit the harm from hostile text in files and web pages. It does not replace a separate computer or a virtual machine for code that you do not trust.

## What is protected

- **Shell commands** run in a sandbox. They can change only the project and folders that you allow, and reach only the websites in `sandbox.json` and those that you allow. Your home folder is hidden from them, except for some folders with installed tools and Git's settings. Variables that hold keys are removed.
- **If the sandbox cannot start,** commands are refused. If one of its programs is missing, changes to files are refused too.
- **Files with secret names,** such as `.env`, `auth.json`, `*.pem` or `*.key`, are hidden from commands and file tools in the folders of the project. `/sandbox-allow read <file>` opens one.
- **Pi's file tools** follow the same limits.
- **Subagents** have the same limits. They cannot ask for more.
- **The limits themselves** cannot be changed by a command, by the agent's file tools or by a project that you do not trust.
- **Git settings, hooks and `.pi`** of the project are read-only for commands, or a change to them is reported.
- **Outside the sandbox,** a command that the agent asks for runs only after your yes to exactly that command.

## What is not protected

- **Pi, its extensions and its packages** run outside the sandbox, with your permissions.
- **A project that you trust** can run its extensions, packages and MCP servers with your permissions. They can also remove the limits, for later sessions too.
- **The project's own code** can be changed by the agent. If you run it yourself, commit it or start its hooks, it runs with your permissions. Read changes first.
- **Some secrets inside the project.** Files with secret names are hidden, but not in installed packages, virtual environments and folders below build folders, and not in other folders that you allow. A secret under an ordinary name, a second name made earlier with a hard link, a copy that a command made of a file it created, and anything that is or was in Git can be read. On a Windows drive, a command that mixes upper and lower case, as in `sUB/.env`, can still read a hidden file, and a new file can stay visible for a few seconds. If looking through the project takes more than 5 seconds, files that were not reached are not hidden, and Pi says so once. Keep secrets out of the project, or in your home folder.
- **Other files on the computer.** Commands can read what is outside the hidden folders, such as `/etc` and `/tmp`.
- **Data can leave** through any website that is allowed. GitHub, npm and PyPI are allowed from the start. What the models read goes to their providers. A service that you add through MCP gets what the agent sends it, also in searches that need no yes.
- **A command that you allow outside the sandbox** has your full access, also to your logins.
- **`--unsafe`** turns the sandbox checks off for a session.
- **The live call** sends your voice and the pictures of your screen to OpenAI while it is on.
- **Flaws in the parts it is built on,** such as the Linux kernel, `bubblewrap`, Pi and its packages.

More detail is in the [guide](docs/guide.md#what-is-protected).

## Reporting a problem

Please report it privately on GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for it. Say what an attacker could do and how to repeat it, and leave out real secrets.

One person looks after this in their free time, so an answer can take a while. Only the newest version gets fixes.
