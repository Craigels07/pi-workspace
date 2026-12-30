<h1 align="center">pi-workspace</h1>

<p align="center">
  A ready-made setup for the <a href="https://github.com/earendil-works/pi">Pi coding agent</a>.<br>
  One agent to talk to, many working in parallel, any model, and a voice that sees your screen.
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;·&nbsp;
  <a href="#first-steps">First steps</a> &nbsp;·&nbsp;
  <a href="docs/guide.md">Guide</a> &nbsp;·&nbsp;
  <a href="docs/design.md">Design</a>
</p>

<p align="center">
  <img src="docs/images/session.png" width="820" alt="A Pi session: the main agent fixes a failing test while two subagents describe the project and its missing tests">
</p>
<p align="center"><sub>A real session, shortened: Claude fixes the test while two subagents on a GPT model read the project.</sub></p>

## What you get

| | |
|---|---|
| **Parallel subagents** | Say "in parallel". Up to six work at once, and only their short reports reach your conversation. |
| **The right model for each job** | Claude, GPT, Gemini and open models, chosen by role. If one is at its limit, the next takes over. |
| **Plan first** | Shift+Tab. Pi only looks, shows you a plan, and starts after your yes. |
| **Talk instead of typing** | `/voice`: hold the space bar and speak. The speech stays on your computer. |
| **A live call** | `/live`: talk freely and show your screen, while Pi does the work in your session. |
| **Clear limits** | Commands run in a sandbox. A command outside it needs your yes, every time. |

## A live call

<p align="center">
  <img src="docs/images/live-call.png" width="760" alt="The live call window: the state, what was said, what Pi is doing, and the picture of the screen that is sent">
</p>
<p align="center"><sub>The call window, shown with test data.</sub></p>

Type `/live` in a session and talk. The window shows whether it listens, thinks or speaks, what Pi is working on, and exactly which picture of your screen is sent. What was said appears in your Pi session, so you can go on typing where the call ended.

## How it works

```mermaid
flowchart TD
  you["You<br/>type, /voice or /live"] --> main["Main agent<br/>your one conversation"]
  main -->|"in parallel, six at most"| explore["explore<br/>reads the project"]
  main --> build["build<br/>works in a private copy"]
  main --> review["review<br/>another model family"]
  explore -->|"short report"| main
  build -->|"patch"| main
  review -->|"findings"| main
  main --> sandbox["Sandbox<br/>only the project, only allowed websites"]
  main --> ask{"Needs your logins?<br/>git push, gh, docker"}
  ask -->|"your yes"| once["Runs once, outside"]
  ask -->|"no"| stop["Does not run"]
```

## Install

Needs Linux or WSL with Bash, Git, Node 22.19 or later with npm, and a login or API key for at least one model provider. The Node that comes with Ubuntu is often too old; [nodejs.org](https://nodejs.org) has newer ones. It is developed on WSL2 with Ubuntu; other systems are untested.

```sh
sudo apt install bubblewrap socat ripgrep            # for the sandbox
git clone https://github.com/Craigels07/pi-workspace ~/pi-workspace
~/pi-workspace/bin/setup                             # Pi and its packages, inside this folder
echo 'alias agent="$HOME/pi-workspace/bin/pi-next"' >> ~/.bashrc
```

Then open a new terminal, so that it knows `agent`. The programs, settings and logins stay in this folder, so another Pi on the same computer is left alone. If something does not start, see [the first start](docs/guide.md#first-start) in the guide.

To update: `git pull` in this folder, then `bin/setup` again.

## First steps

```sh
cd ~/my-project     # any project folder, but not your home folder itself
agent
```

Type `/login` first. The model lists begin with Claude and ChatGPT models. **With only one provider**, some roles have no model until you change `roles.json`: [how to do that](docs/guide.md#with-one-provider).

| Type | To |
|---|---|
| `/login` | sign in to a model provider |
| `/model` | pick a model by hand |
| Shift+Tab | switch plan mode on or off |
| `/voice` | dictate with the space bar, after `bin/setup-voice` once |
| `/live` | start a call; needs WSL, Edge and an OpenAI API key, and costs money |
| `/subagents` | see, read or stop subagents |
| `/mcp` | sign in to services such as Linear, [once added](docs/guide.md#web-and-other-services) |

## Good to know

- **It is young.** Read changes before you commit them.
- **Trust with care.** The code of a project you trust runs outside the sandbox. [What is protected, and what is not](SECURITY.md).
- **Your words in a call** go to OpenAI, and are kept in Pi's session file on your computer. [More about the live call](docs/guide.md#live-call).

## License

[MIT](LICENSE). Parts by others are in [NOTICE](NOTICE).
