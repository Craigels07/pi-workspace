# Design

For readers who want to understand this project or change it. How to use it is in the [guide](guide.md), and what the limits protect is in [SECURITY.md](../SECURITY.md).

## What it is

A configuration folder for the [Pi coding agent](https://github.com/earendil-works/pi), with extensions of its own. You talk to one main agent. It plans, hands work to subagents that run in parallel, and reports back.

What it aims for:

- **A small start.** The first request holds less than 12,000 tokens, tools and instructions included. A test measures this.
- **A limit does not stop work.** If one model is used up or down, the next on the list takes over.
- **Work is checked by commands**, not only by what a model says about it.
- **Few questions, real limits.** Inside the sandbox the agent's commands run freely. Outside it, no command runs without your yes.
- **One place for models.** Only `roles.json` names them.

Left out on purpose: fixed chains of agents, long instructions, a choice of model by another model, and managed background processes.

## How the parts work together

```mermaid
flowchart TD
  A["Your request"] --> B{"Small edit or quick lookup?"}
  B -- "yes" --> C["Main agent does it"]
  B -- "no" --> D["Main agent splits the work"]
  D --> E["explore, one per question<br/>reads only"]
  D --> G["build, one per independent part<br/>private copy, returns a patch"]
  E --> I["Main agent decides and applies patches"]
  G --> I
  C --> J["Check gate<br/>runs .pi/checks.json"]
  I --> J
  J -- "fails, at most twice" --> C
  J -- "passes" --> L{"Risky, or more than 3 files?"}
  L -- "yes" --> M["review, once<br/>another model family if there is one"]
  L -- "no" --> N["Report with evidence"]
  M --> N
```

The splitting and the review are advice to the main agent, in `AGENTS.md`. The check gate, the sandbox and the questions are code.

| Folder or file | What it holds |
|---|---|
| `bin/pi-next` | The launcher. Every Pi here starts through it, subagents too |
| `extensions/safety` | Makes the sandbox mandatory, limits file tools, watches Git settings and trust |
| `extensions/outside` | Runs one command outside the sandbox, after your yes |
| `extensions/subagents` | The queue, the private copies, the patches and the reports |
| `extensions/model-roles` | Roles, the switch to the next model, European mode |
| `extensions/check-gate` | A project's own checks |
| `extensions/plan-mode`, `questions` | Plan mode, and one way to ask you |
| `extensions/web`, `mcp-guard` | Search, reading pages, and MCP servers such as Linear |
| `extensions/dictate`, `voice` | `/voice` and `/live`. The program that holds the call is in `voice/` |
| `agents/`, `prompts/`, `skills/`, `AGENTS.md` | Instructions for the models. They name roles, never models |
| `patches/` | Changes to `pi-sandbox`, applied by `bin/setup` |

In the code, "the owner" is the person who uses Pi.

## Decisions, and why

**The repository is Pi's configuration folder.** A Pi package cannot carry settings, instructions and MCP servers. The launcher starts a Pi of its own, installed in this folder, so another Pi on the computer is not touched. `.gitignore` ignores everything and then allows named paths, so logins and sessions cannot be added by accident.

**Exact versions.** Some checks replace methods inside Pi 1.12.0, because Pi has no hook there: the question about trust, the list of known tools and European mode. An update of Pi or a package is a deliberate change that has to pass the tests.

### Subagents

- **Each one is a separate Pi, started through the launcher.** So it has the same limits as the main session. It never trusts the project, and a question that it cannot answer is refused at once and reported.
- **`build` and `review` work in a private copy.** Parallel changes cannot overwrite each other, and a failed one leaves nothing behind. The copy is made by our own code and not with `git worktree`, because creating a worktree can run a project's hooks and filters outside the sandbox. It holds uncommitted work, but no history and no installed dependencies.
- **A patch goes in completely or not at all.** `git apply` cannot promise that, so `apply.mjs` prepares all files first and then swaps them in.
- **Short reports.** They are at most 300 words, so the main conversation stays small. The rest is in a file.
- **Limits:** six at once, 5 minutes for `explore`, 10 for `review` and 20 for `build`. A minute before the end, a subagent is asked to stop and report. After a passing fault it is tried once more.

### Models

- **A role is an ordered list of models.** A used-up plan or credit moves on to the next model at once. A passing fault, such as an overload, does so the second time. This can move work from a subscription to a provider that charges for each request.
- **A failed model rests for 10 minutes.** All Pi processes of the workspace share this. A turn stays on the model that took over.
- **Sign-in errors and invalid requests are shown, not avoided.** The same goes for a first choice without a login: it is an error that says what to do. Later models without a login are skipped.
- **Errors are read by their form.** An error can quote your own text, so words such as "quota" count only where the provider wrote them. Error texts of proxies in front of a provider are understood too.
- **The reviewer comes from another model family if one is available.** The extension records which model made each change. If only the same family is left, the report says so.
- **European mode (`pi-next --eu`) never leaves the `eu` list.** It has no web access and no MCP, and commands reach only websites that you allow in that session. The list is empty here, so the mode stops with a message until you add a model. It controls where model requests go, and makes no legal claim.

### Safety

- **The sandbox is mandatory.** `pi-sandbox` alone lets commands run without a sandbox if it cannot start. Here a check runs in front of every command: it must not be able to read a hidden file, and its network must not be the computer's own. If either fails, the command is refused.
- **Permissions live in the workspace, not in the project.** `pi-sandbox` alone obeys a `.pi/sandbox.json` in the project, which a cloned repository could bring or an agent could write. The patch moves it to `sandbox-projects/`, where commands cannot reach it.
- **File tools have the same limits.** They run inside Pi, where no sandbox holds them, so `extensions/safety` checks each path and opens only the place that it checked.
- **An allowed path means the place that it was when you allowed it.** If it leads elsewhere later, it is refused, with a notice.
- **Git is watched.** Git settings and hooks can start programs outside the sandbox at your next `git status`. What exists is read-only for commands. What appears new is reported, and further commands are refused until you accept it.
- **Unknown tools are refused**, unless they are listed in `extensions/safety/known-tools.ts`, because nothing here knows what they do.
- **Questions are safe by default.** The first answer changes nothing, and text that you are typing never answers one.
- **`cc-safety-net` is a second net.** It refuses destructive commands and names of secret files by their words, so it can be fooled. The sandbox does not depend on it.

`sandbox.json` is strict JSON without comments, so its reasons are here. The home folder is hidden as a whole, and tools installed there are allowed by name. `/mnt` is hidden because it holds the Windows home folders under WSL. The single entries for logins matter when the project is the home folder itself. `denyWrite` is empty, because `pi-sandbox` would show an empty stand-in file for each name in it.

### Our own extensions instead of packages

Subagents, plan mode and web access exist as packages. They are written here instead, because each has to follow the same limits as the sandbox: a subagent gets no more than the main session, plan mode makes the project read-only for commands too, and the web tools never open an address on this computer or its network.

### Dictation

A program of its own records and transcribes, so that the speech model cannot slow Pi down. Terminals mostly do not say when a key is let go, so a held space bar is known by its rhythm. A word list helps with names, but that way of searching sometimes loses words, so loud sound without a word is listened to a second time.

### Live call

```mermaid
flowchart LR
  W["Call window in Edge<br/>microphone, screen, voice"] <-->|"WebRTC"| O["OpenAI<br/>gpt-live-1.2"]
  B["Bridge in WSL<br/>holds the API key"] <--> O
  B <-->|"mute, state, what was said"| W
  B <-->|"requests and results"| P["Your open Pi session"]
  B <--> H["Panel in Herdr, optional"]
```

[Herdr](https://herdr.dev) is a program for terminal sessions. The panel in it is an extra; everything works without it, because questions also appear in Pi.

- **One call carries everything at once:** the microphone and two pictures of the screen a second, at most 1280 by 720, go up, and the voice comes down. The microphone stays on while the voice speaks, so you can interrupt it.
- **Pi does the work.** The voice answers only ordinary talk and what the visible screen answers. Anything about the project goes to your open session, and so does what is in doubt.
- **The bridge is a program of its own**, so the API key never enters Pi. Window, panel and Pi each have a private channel with its own token.
- **It ends by itself.** After 30 quiet seconds the call goes into a cheaper standby. It ends after 10 minutes without a word, unless Pi or a subagent still works on a spoken request, after 60 minutes, and at 5 US dollars a day. `voice/limits.ts` holds these numbers and the prices.
- **Only you can start a call.** Enter pressed on `/live` counts. Any other way has to be confirmed. The agent and the project cannot start one.
- **What was said comes back as information, never as an instruction.** Pi acts only on a request that follows fresh speech. Steps that look risky wait for a click.
- **The window** (`voice/page.html`) is one page without outside files. During the call it shows the state, what Pi is doing, what was said, the picture that is sent, and a bar with Mute (M), Pause screen (P), Small window and End. The newest words are large, older ones get smaller and fade out. Before the call you choose what to share and the voice. After it, the window shows how the call ended, its length and its cost.
- **One orb shows the state and the real sound level.** Rings run into it while you talk, and out of it while the voice talks. It flows to the next state in about 0.3 seconds. Muted is grey and closed. It draws 24 pictures a second while something sounds or changes, 12 while Pi works, 5 in silence, 2 in standby, and none before the start, when muted or out of sight. That keeps the use of the processor low. If Windows asks for no motion, each state is a still picture, and only the light follows the level, in four steps.
- **Red means only that the screen is being sent.** The preview is a copy of the pictures that go out. It is small, because a shared whole screen shows this window too, and a click makes it larger.
- **A question from Pi is shown with the place to answer it**, Pi or the Herdr panel. The page itself has no way to answer it.
- **The small window** is Edge's Document Picture-in-Picture. It stays on top, shows the state, mutes and ends. Closing it does not end the call.
- **The window opens on the right of the screen**, later where you left it. It closes itself 10 seconds after a call that you or Pi ended.
- **After a pause** the page hands on pictures again within half a second. Edge can deliver the first one up to 4.4 seconds late when the computer is busy.

The idea of a voice that sees the screen and hands work to agents follows [oai-video-agent](https://github.com/disler/oai-video-agent). The code is separate.

## Limits of this design

- Developed on WSL2 with Ubuntu 22.04 and Node 24. Other systems are untested. macOS and Windows without WSL are not supported.
- The tests use scripted models and local servers. They show that the limits hold, not how well a model works.
- Pi, its extensions and the code of a trusted project run outside the sandbox. [SECURITY.md](../SECURITY.md) lists what follows from that.
- Which steps in a call count as risky is found by words and patterns.
