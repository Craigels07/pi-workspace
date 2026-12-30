# Guide

How each part works, and its limits. For a first look, see the [README](../README.md). Why it is built this way is in the [design](design.md).

[First start](#first-start) · [Everyday use](#everyday-use) · [What is protected](#what-is-protected) · [Trusting a project](#trusting-a-project) · [Subagents](#subagents) · [Plan mode](#plan-mode) · [Web and other services](#web-and-other-services) · [Questions](#questions) · [Checks](#checks) · [Dictation](#dictation) · [Live call](#live-call) · [Changing this workspace](#changing-this-workspace)

## First start

Start Pi in a project folder, not in your home folder: there, commands and subagents are refused. Type `/login` and choose an account or an API key. For Claude and ChatGPT, that can be a subscription or an API key. An OpenAI API key and a ChatGPT login are two different providers here, `openai` and `openai-codex`.

### With one provider

`roles.json` in the workspace folder holds an ordered list of models for each role. If you have no login for the first model of a role, that role stops and says so. Later models without a login are skipped. So put a model that you can use first, then type `/reload`. `pi-next --list-models` shows the names of those that you can use.

For example, with Claude only:

```json
{
  "main": ["anthropic/claude-opus-5-6"],
  "build": ["anthropic/claude-sonnet-5-6"],
  "review": ["anthropic/claude-opus-5-6"],
  "explore": ["anthropic/claude-haiku-5-5"],
  "strong": ["anthropic/claude-fable-5-2"],
  "open": [],
  "eu": []
}
```

With a ChatGPT login only, use `openai-codex/gpt-6.2-sol` for `main`, `build` and `review`, `openai-codex/gpt-6-luna` for `explore` and `openai-codex/gpt-6.3-astra` for `strong`.

- Keep all seven names. A list can be empty; that role then cannot be used.
- With one provider, a review cannot come from another model family. The report says so. `/panel` asks three roles, so it has fewer different opinions.
- Web search needs the ChatGPT login or a Gemini key, and one of that provider's models in `roles.json`. With Claude only, there is none.
- A changed `roles.json` or `mcp.json` can be in the way of `git pull`. Then use `git stash`, `git pull` and `git stash pop`.

### If the sandbox does not start

`bin/setup` tries it and says what is wrong. If programs are missing, run `sudo apt install bubblewrap socat ripgrep`.

If a command ends with `bwrap: setting up uid map: Permission denied`, the system does not let `bubblewrap` make a sandbox. Ubuntu 24.04 does this outside WSL. You can allow it for this one program with a file `/etc/apparmor.d/bwrap`:

```
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
```

Then run `sudo systemctl reload apparmor`. Every program on the computer can then use `bubblewrap` in this way. That takes away a protection that Ubuntu added against flaws in the kernel, so do it only on a computer where you accept that. This step was not tested here.

The sandbox also does not start if the path in `TMPDIR` holds a quote.

## Everyday use

- **Just ask.** Say "in parallel" or "use subagents" and the agent splits the work. You can keep talking while they run.
- **Plan mode:** Shift+Tab or `/plan` switches it on and off. Pi then only looks around, and shows you a plan to approve before it changes anything.
- **The web:** ask for something, or paste an address.
- **Services such as Linear:** [add them](#web-and-other-services), then sign in once with `/mcp`. Pi reads freely and asks before each write.
- **`/voice`** turns dictation on or off: hold the space bar and talk, and the words are in the input box. It needs `bin/setup-voice` once.
- **`/live`** starts a spoken call in which you can share your screen. `/live off` ends it.
- **Models** are chosen by role, such as `main`, `build`, `review` and `explore`. If one model is at its limit, the next in `roles.json` takes over, and Pi tells you. That can be one that costs money for each request. The first is tried again after 10 minutes. Ctrl+P changes the role, and `/model` picks any model by hand.
- **Second opinions:** `/review` looks at your changes, `/second-opinion` asks the strongest model from another family, and `/panel` asks three.
- **Permissions:** Pi asks when a command needs a new website or folder. You can also type `/sandbox-allow domain example.com`, or `read` or `write` with a folder. `/sandbox` shows what is allowed. "Allow for all projects" changes `sandbox.json` in the workspace folder.
- **`/safety-accept`** allows shell commands again after Pi has reported a suspicious change. Look at the change first.

When something is refused, read the reason. It says what to do: allow the folder or website, answer a question, or run the command yourself.

### Outside the sandbox

`git push`, fetching private repositories, `gh`, `docker` and similar need your logins or programs outside the sandbox, so they cannot run there, not even with `!`. Ask the agent for one, and Pi shows you the exact command. After your yes it runs once, outside the sandbox. Pi asks every time, and "No" is selected first.

- Such a command has your full access, also to your logins and Pi's model keys, and so has any code of the project that it starts, such as npm scripts, Git hooks or a Docker build. Pi may have written that code, so look at it first.
- It runs in the project folder with your logins, but model keys and other variables that hold secrets are not passed to it. That prevents accidents only, since it could read them from the running Pi. Only `GH_TOKEN`, `GITHUB_TOKEN` and their Enterprise forms stay, for `gh`. Folders that sandboxed commands can write to are left out of its `PATH`.
- It must be one line that fits on the screen whole, without characters that could be invisible or misleading. Anything else is refused.
- It cannot ask you for a password and stops after 10 minutes. Escape stops it too, with what it left in the background. Containers and programs with a session of their own go on, and the agent is told to name them. Run a command that needs input in your own terminal.
- Subagents, plan mode, European mode and sessions without a terminal never run one.

## What is protected

[SECURITY.md](../SECURITY.md) has the short list of what is protected and what is not. This is the detail.

Shell commands run in a sandbox. They can change only the project, and reach only allowed servers. Your home folder is hidden, with your logins and keys. They cannot change `.pi` or the settings and hooks of the project's Git repository, its submodules and its worktrees. If one makes Git start something new from inside the project, Pi reports it and refuses further commands until you have looked.

Not protected:

- **The project's own code,** including tracked hook scripts. Read changes before you run or commit them.
- **Some secret files in the project.** Files with secret names are hidden in its folders, with the exceptions in [SECURITY.md](../SECURITY.md#what-is-not-protected).
- **Another repository inside the project,** such as a clone that is not a submodule. It is not watched, so look at it before you run Git in it. That holds also for a folder that one of your older branches names as a submodule and that is not one in the files you have now.
- **Git's stored objects.** A command can write them, and Git does not check all of them when it reads them. `git fsck` shows whether a stored commit was altered.
- **What is outside the hidden folders,** such as `/etc` and `/tmp`. Commands can read it.

What may surprise you:

- A program that loads a hidden file, such as `npm start` with a `.env`, gets "Permission denied". `/sandbox-allow read <file>` opens that file. Git commands that have to read such a file, for example `git add -A` with a changed one, fail in the same way until you open it. `cc-safety-net` still refuses the `read` tool and commands that name some of them, such as `.env`. To allow that as well, name the file under `secret_protection.allow_paths` in that package's own settings.
- Commands seem to write to your home folder, but this goes to a temporary copy that lasts for one command. Only `~/.npm/_logs` and `~/.claude/debug`, if they exist, are really written to.
- If you start Pi in a subfolder of a repository, its `.git` folder is outside the project.
- On a Windows drive, each branch or tag that Git keeps as a file of its own makes every command a little slower. With hundreds of them, run `git pack-refs --all`.
- In a partial clone made without folders (`--filter=tree:0`), a fetch brings commits that cannot be checked without the network, so commands are refused until you accept it.
- If Pi is killed, an idle `socat` process of its sandbox can stay behind.

## Trusting a project

Pi asks before it uses a project's `.pi` folder. Saying yes lets that project's extensions, packages and MCP servers run as programs on your machine, outside the sandbox and with your permissions. Say yes only to projects whose code you would run yourself.

- The answer does not cover a folder further down that has a `.pi` folder of its own: use `/trust` there.
- A project's settings alone cannot loosen the sandbox, but a trusted project's code has your full access: it can change or remove the limits, also for later sessions.
- `AGENTS.md` and similar files are read without asking.
- Subagents never use a project's `.pi` folder, even in a trusted project.

## Subagents

Ask for work "in parallel" or "with subagents", and keep talking meanwhile. At most six run at once, the rest wait. Their reports arrive by themselves. `/subagents` lists them, opens a report, or stops one or all. Closing, reloading or switching the session stops them.

- `explore` reads the project. `build` and `review` work in a private copy: a build comes back as a patch, a review's changes are thrown away.
- Reports and patches are in `~/.local/state/pi-workspace/subagents/`, for 7 days after the session last used them. Only the session that started a subagent can read its report.
- What you allow the main session to read, and the websites you allow, also count for subagents that start later. Allowed writing never does, and neither does reading a protected file, or a folder that holds the project itself. The report says what was not passed on. What a project's saved settings refuse is refused for its subagents too.
- Each subagent has a temporary folder of its own. The full output of a long command can be read only by the session or subagent that ran it, until that ends.
- `/review` gives the reviewer a diff, without secret files and others that its copy leaves out. The report names them. A diff is not possible if the project uses Git filters, such as Git LFS, or submodules.
- A session in print or JSON mode waits for its subagents.
- `agents/*.md` sets each agent's role, time limit and tools. Name every tool there in full, MCP tools too: wildcards are refused.

## Plan mode

A line below the input box says that it is on. Commands see the project read-only, and only `explore` and `review` subagents start. `/plan <request>` switches it on and puts the request into the input box, `pi-next --plan` starts in it, and `/new` keeps it. Alt+T now changes the thinking level.

What already runs goes on. The line says if a command can still change files, and Esc stops it. A command that you started with `!` is not named there. A build subagent goes on too, but its changes wait until you approve. A second Pi in the same project is not covered.

## Web and other services

- Searches use your ChatGPT login and count towards its limits. If that does not work, they use your Gemini key, which can cost money: about 1.4 cents a search after the free ones. Pi says so at the first one and asks after 30 in a session, subagents included.
- Pi reads the addresses that you typed or that a search found. For any other it asks, because an address can carry data to its site. Subagents report it instead. Pi never opens anything on this computer or your network, and sends no cookies or logins.
- European mode (`--eu`) has no web access and no MCP.

Pi can use other services through their MCP servers. None is set up at first. To add Linear, put this into `mcp.json` in the workspace folder, start Pi again and sign in with `/mcp`:

```json
{
  "mcpServers": {
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "exposure": "deferred",
      "description": "Linear issues, projects and documents"
    }
  }
}
```

- `deferred` means that Pi searches for the service's tools when it needs them, so they do not make each request larger.
- Add another service in the same way, without any key in the file.
- Pi reads freely and asks before each write. In plan mode it can only read, and subagents cannot use these services at all.
- At each start, Pi greets the server, also before you have signed in. It sends only its own name and version.

## Questions

Only one question is open at a time. Its first answer changes nothing. Choose with the arrow keys and Enter, or press Esc for no. Text that you are typing never answers a question, and other keys count only after half a second without typing.

## Checks

A project can list its own checks in `.pi/checks.json`:

```json
[
  { "name": "tests", "command": "npm test", "timeoutMinutes": 10 },
  { "name": "types", "command": "npx tsc --noEmit" }
]
```

They run in the sandbox when the agent finishes and files have changed. A failure goes back to the agent, at most twice, and is then shown to you. The time limit is 5 minutes unless you set one, and at most 60. They have the permissions that you saved for the project, not those for one session.

- They run only with your saved trust. If Pi has not asked, or you trusted the project for one session, use `/trust`, then `/reload`.
- If the agent does nothing about a failure, it stops and you see the failure at once.
- The file is read when a session starts. If it changes later, you are told, and `/reload` applies it.
- Changes are found by name, size and time of the files, without those Git ignores. If that takes too long, you are told once, and the checks then run whenever the agent used a tool that can change files. Without Git, or below a repository's top folder, every file counts except those in `node_modules`.

## Dictation

Hold the space bar, talk, and let go: the words are in the input box at the cursor. Nothing is sent until you press Enter. If you press it while the words are still being written, press it again when they are there.

```sh
bin/setup-voice   # once, in the workspace folder, in a terminal outside Pi: download the speech model, about 660 MB, into dictation/; run it again if it stopped or broke
```

`/voice` in Pi turns dictation on or off, and that is remembered. A tap still types a space. Esc or Ctrl+C throws a recording away, and it ends by itself after two minutes. Ctrl+C clears the box, but words that are still waiting appear in it afterwards. Words that wait while you type `/voice off` land behind the command. While a question is open, words wait and go in after it.

- English only. The speech is turned into text on this computer by NVIDIA Parakeet TDT 0.6b v2 (CC BY 4.0). No sound is stored or sent. The model uses 1 to 1.5 GB of memory, 1 GB more after it had to listen a second time because words were missing, and leaves it after five minutes without dictation.
- It needs `ffmpeg`, a keyboard that repeats a held key, and under WSL the sound of WSLg. Windows may show its microphone sign for about 5 seconds longer.
- Names that it often gets wrong can go into `extensions/dictate/words.txt`, with a weight from 1 to 3.

## Live call

Type `/live` in an open Pi session to talk to it with GPT-Live and share your screen. Choose the whole screen or one window in the call window each time. `/live off`, closing Pi or closing that window ends the call. It needs WSL, Microsoft Edge and an OpenAI API key in `~/.config/pi-workspace/openai-voice-key` (`chmod 600`). Calls are paid; the limits are in `voice/limits.ts`.

What was said appears in the Pi session, one short line for each turn. Whatever is about your project, code, files or research goes to that session as a request, shown as "spoken: ..."; the voice itself answers only ordinary talk and what the visible screen answers. When the call ends, the session gets what was said as one message, at most the newest 8000 characters, so that you can refer to it later. It starts nothing. If you type a message during the call, it gets what was said until then in the same way, so "do that" works. Commands with `/` or `!` do not.

These words are saved in Pi's session file, like everything you type, and go to the provider of Pi's model with your next question. A screenshot that belongs to a request is saved there, too. Sound and other pictures are not saved. With `--no-session` nothing of the call is written to a session file.

Longer work that you ask for goes to subagents, so you can keep talking. Each result is spoken when it arrives, and the Herdr panel shows how many run. "Stop the task", also in German, stops Pi itself; ask Pi to stop its subagents. The call stays open, with the microphone on, while a subagent works on something you asked for by voice, but never beyond the subagent's own time limit, 60 minutes for the call and the day's spending limit. Pi's short answer about each result goes to OpenAI to be spoken, without a new request from you.

It asks for a click before steps that it recognises as risky, such as deleting, pushing or sending. It goes by words and patterns, so this is a help and not a guarantee.

```sh
node voice/herdr-panel/setup.ts install   # add the status panel to Herdr; `remove` takes it out
```

Another extension that uses the microphone can ask whether a live call runs in any session, and hear when one starts or ends in its own:

```ts
pi.events.emit("live-call:ask", (on: boolean) => { /* true: leave the microphone alone */ });
pi.events.on("live-call", ({ on }) => { /* on: stop recording */ });
```

## Changing this workspace

Make changes in a separate clone, test them there, then pull them in here. The running Pi loads its limits and extensions from this folder, so an agent should not edit them while it depends on them. Commands in this folder cannot change them either.

`npm test` runs the tests. They need the sandbox programs, and take many minutes. They use no login and no paid model. Some are skipped without WSL, Edge or the speech model.

`bin/setup` turns on Git hooks for this clone. They look for email addresses, home folders and keys in commits and pushes. They can also look for words of your own, such as a company name: put them into `~/.config/pi-workspace/private-words`, one on each line. A push needs this file. An empty one means that there are no such words. If you do not want these checks, run `git config --unset core.hooksPath`; the next `bin/setup` turns them on again.
