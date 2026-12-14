# Agent Office: a dashboard for AI coding agents

[![CI](https://github.com/zaferyalcin/agent-office/actions/workflows/ci.yml/badge.svg)](https://github.com/zaferyalcin/agent-office/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@zaferyalcin/agent-office)](https://www.npmjs.com/package/@zaferyalcin/agent-office) [![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) ![node >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)

A local, read-only dashboard that shows every coding agent running on your computer (Claude Code, Codex, Gemini CLI and Antigravity), what each one is doing, and how much of your plan's limits is left.

Monitor Claude Code, OpenAI Codex CLI, Gemini CLI and Google Antigravity sessions in one place: live status, subagents, token usage and estimated cost per agent, and the exact time your 5-hour and weekly rate limits reset. Free, open source, no account, no tokens used. **Website:** [zaferyalcin.github.io/agent-office](https://zaferyalcin.github.io/agent-office/)

![Office view: workspaces, topology, usage and limits](docs/screenshot-office.png)

![Studio view: the same agents in a small 3D office](docs/screenshot-studio.png)

![Reports: daily summary and weekly charts](docs/screenshot-reports.png)

### Videos

[![Full tour of Agent Office: install, every feature, narrated and captioned](docs/tour-poster.jpg)](docs/tour.mp4)

- [**Full tour** (4 min, narrated, captioned, 1920x1080)](docs/tour.mp4): installing it, then every feature, with a voiceover and a caption that says what it does.
- [**Short demo** (1 min, silent with captions, 1920x1080)](docs/demo.mp4): the key features, including usage per account, Claude cloud sessions and the live checks.

Both are recorded in demo mode (`--demo`), so every project, person and number in them is made up. The voiceover and background music were generated with ElevenLabs.

## Quick start

```sh
npx @zaferyalcin/agent-office             # run the latest version from npm
npx @zaferyalcin/agent-office --demo      # try it with generated fictional data first
npm install -g @zaferyalcin/agent-office  # or install it once, then run: agent-office
```

When started with `npx`, Agent Office opens the dashboard in your browser automatically (`--no-open` turns that off).

## Contents

- [Quick start](#quick-start)
- [Why](#why)
- [Features](#features)
- [Supported tools](#supported-tools)
- [Requirements and install](#requirements-and-install)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Privacy and cost](#privacy-and-cost)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Development](#development)
- [License and contributing](#license-and-contributing)

## Why

Once you run more than one or two coding agents, it gets hard to keep track of them. Some run in a terminal, some start subagents of their own, and they are spread over several projects and git worktrees. Each tool keeps its own logs in its own format, and none of them shows the whole picture.

Agent Office answers the questions you would otherwise answer by switching between terminals:

- Which agents are working right now, and on which project and branch?
- Which one is stuck, waiting for my input or a permission prompt, or has quietly failed?
- Who started which subagent?
- How many tokens did each model use today and in the last 5 hours?
- How much of my 5-hour and weekly limits is left, and at exactly what time do they reset?

It does this by reading the log files the tools already write. It changes nothing, needs no account and uses no tokens.

## Features

**Office view**

- **Workspaces.** Agents are grouped by the project they work in: the git repository (all worktrees of one repository together) or the plain folder. Each workspace header shows its path, the branches in use, and how many agents are working or stalled.
- **Accordion rows.** Workspace headers fold and unfold, and the choice is remembered. Each agent is one row; click it (or press Enter) to expand it in place and open its details on the right. Subagents fold under the agent that started them behind an "N subagents" button. Finished agents are hidden behind "Show N finished" so the list stays short.
- **Each row** shows a short label for what the agent works on, its state, the tool and model, the account signed in to that tool, a one-bar-per-minute activity strip for the last 30 minutes, how long it has run, its estimated cost, and its tokens including subagents.
- **Details panel.** The full task, state with the reason ("quiet for 14 min", "waiting on 2 subagents"), folder, branch, start time, model calls, tokens and estimated cost (own and with subagents), plus three tabs: a live activity log (prompts, tool calls with arguments, results and durations), the files the agent created or edited, and its last answer.
- **Topology.** A map above the list with one band per workspace. Lines show who started whom, and moving dots mark subagents that are working right now. It can be hidden with one click.
- **Search and filters.** Search matches label, task, tool, model, folder, branch, account and last action. Tool chips (shown when more than one tool has sessions) filter by tool, a time window selector shows the last 1 h, 6 h, 24 h or 7 days, and "Show finished" lists finished agents in every workspace.
- **Header counters.** Agents working, waiting and stalled, tokens used today, their estimated cost, and tokens per minute over the last 5 minutes.
- **Pause** stops all updates until you resume.

**Studio**

An optional 3D view of the same data: one floor of an office building where every workspace is a glass-walled room off a central corridor and every active agent sits at a desk. Arcs over the desks show who started whom. Click a room or a desk to fly the camera there and open the agent's details, drag to orbit, scroll to zoom, and press Esc for the overview. The Studio code and the bundled three.js library are downloaded only when you open the Studio, and everything is released again when you leave it.

**Usage per vendor and model**

One card per model vendor (Claude, GPT, Gemini, and any other vendor that appears, such as Grok, Mistral, DeepSeek, Qwen or Llama). Each card shows tokens used today and in the last 7 days, their estimated cost, a sparkline of the last 6 hours in 10-minute steps, and a row per model with its tokens in the last 5 hours and today and the tools that used it.

**Limits with exact reset times**

Each plan's windows are shown separately and labelled ("5-hour window", "Weekly", and per-model weekly windows where the tool reports them). Every window shows how much is left and the exact local reset time, for example "Resets today 23:51 (in 2h 14m)". When a tool does not report a reset time, the card says so instead of guessing. Windows that drop below the warning threshold (`quota_warn_pct`, default `10%`) are flagged as low so you can see the reset time before hitting a cap. See [Supported tools](#supported-tools) for what each tool reports.

**Notifications**

Optional browser notifications alert you when an agent stalls, fails, finishes, or when a quota window drops below `quota_warn_pct`, so you do not have to keep watching the tab.

**Reports and weekly charts**

A Reports view summarises the last 7 local calendar days:

- **Weekly usage charts.** Daily token totals over the last 7 days broken down by workspace, by model vendor, and for the top 12 root agents (with subagent trees rolled up).
- **Quota history.** Tracks the percentage left on each quota window over time (recorded at most once every 10 minutes, kept for 8 days). Saved to `~/.config/agent-office/quota-history.json` so it survives restarts (override with `history_file`, or set `"history": false` to keep it in memory only; never written in `--demo` mode).
- **Daily summary.** Pick any of the last 7 days to inspect tokens, estimated cost, agent states and workspaces for that day, or copy a ready-to-paste English Markdown summary.

**Open folder or terminal**

Open any agent's working folder in your system file manager or launch a terminal in that folder directly from the dashboard. Enabled by default; set `"allow_open": false` in the config to turn it off (and hide the buttons).

**Day and night themes**

The theme follows your system setting until you pick one with the theme button; the choice is then remembered.

**11 languages**

English, EspaÃ±ol, TÃ¼rkÃ§e, æ—¥æœ¬èª, í•œêµ­ì–´, ä¸­æ–‡, Deutsch, FranÃ§ais, PortuguÃªs, Ğ ÑƒÑÑĞºĞ¸Ğ¹ and Ø§Ù„Ø¹Ø±Ø¨ÙŠØ© (with a right-to-left layout). Dates, times and reset times use the selected language's format.

**Keyboard shortcuts**

| Key | Action |
|---|---|
| `/` | Focus the search box |
| `j` / `k` | Select the next / previous agent (Office view) |
| `Enter` or `Space` | Expand or collapse the focused agent row or workspace header |
| `Esc` | Close the details panel; in a text field, leave the field; in the Studio, fly back to the overview |
| `v` | Switch between Office and Studio |
| `Arrow Up` / `Arrow Down` | Move through the language menu while it is open |

**"How it works" dialog**

The question-mark button opens a short in-app explanation of where the data comes from, what the states mean, how usage and limits are counted, and what the app does and does not do with your data.

**Demo mode**

`agent-office --demo` runs on generated fictional data and touches no real files. Use it to try the interface, take screenshots or record a video without showing your own projects. The demo team covers every case: Claude cloud sessions, two Claude accounts and two Gemini accounts (one an earlier sign-in with an old reading), and the live checks (a session whose process closed, one whose folder was deleted, and one still open and waiting).

Your choices (theme, language, time window, "Show finished", folded workspaces, topology on or off) are stored in the browser's `localStorage`.

## Supported tools

Agent Office looks for each tool under your home folder: `~` below means `C:\Users\<you>` on Windows, `/Users/<you>` on macOS and `/home/<you>` on Linux. The relative paths are the same on all three systems. A tool whose folder does not exist is simply skipped.

| Tool | Logs it reads (default) | Override |
|---|---|---|
| Claude Code | `~/.claude/projects/<project>/<session>.jsonl`, subagents in `~/.claude/projects/<project>/<session>/subagents/agent-*.jsonl` (with `.meta.json`) | `CLAUDE_CONFIG_DIR` env var, or `providers.claude-code.root` |
| Codex | `~/.codex/sessions/YYYY/MM/DD/*.jsonl` | `CODEX_HOME` env var, or `providers.codex.home` |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/*.json`, project folder from `~/.gemini/tmp/<project>/.project_root` | `providers.gemini-cli.root` |
| Antigravity | `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`, plus `subagents/` and `messages/` next to it | `AGY_BRAIN` env var, or `providers.antigravity.brain` |
| Claude (cloud) | Claude desktop app logs (`main.log`, `coworkd.log`) and the folders granted to each session (`claude_desktop_config.json`, `local-agent-mode-sessions/**/remote-session-spaces.json`) | `AO_CLAUDE_APP_LOGS` env var, or `providers.claude-remote.logs` / `.data` |

**Claude (cloud)** covers Claude sessions that think in the cloud but run their commands on this computer through the Claude desktop app: Claude project threads and coordinators, and Cowork tasks. They keep no transcript on disk, so Agent Office only sees when they run commands and in which folder. They show up with the folder they work in, a command count and a working / idle / done state, but no tokens, model or task text. Desktop app logs live in `%LOCALAPPDATA%\Claude\Logs` (Windows), `~/Library/Logs/Claude` (macOS) or `~/.config/Claude/logs` (Linux).

On Windows the defaults are therefore `C:\Users\<you>\.claude\projects`, `C:\Users\<you>\.codex\sessions`, `C:\Users\<you>\.gemini\tmp` and `C:\Users\<you>\.gemini\antigravity-cli\brain`.

What is shown for each tool:

| | Claude Code | Codex | Gemini CLI | Antigravity |
|---|---|---|---|---|
| Sessions | Yes, with folder and git branch from the log | Yes, with folder and git branch from the log | Yes, folder from `.project_root` | Yes; the folder comes from agy's conversation index (`conversation_summaries.db`, read with Node's built-in SQLite on Node 22.5 or newer), else it is inferred from the paths the agent touched |
| Subagents | Yes (`subagents/`) | Yes (sessions with a parent thread) | No | Yes, including subagents of subagents and the messages between them |
| Tokens | Input, cache writes, cache reads and output per model | Input, cached input and output | Input, cached input, output and thinking tokens | Input, cache reads and output per step |
| Signed-in account | `~/.claude.json` (display name) | `~/.codex/auth.json` (email from the sign-in token, or "API key") | `~/.gemini/google_accounts.json` | `~/.gemini/google_accounts.json` |
| Limits | Off by default (see below) | 5-hour and weekly windows with exact reset times | Not reported by Gemini CLI | From `agy usage` |
| Files written | Yes | No | No | Yes, plus the commands it ran |

**Limits in detail**

- **Claude Code** itself does not store your plan's limits on disk. If the Claude desktop app is installed, Agent Office reads the plan usage it records (`plan-usage-history.json` in the app's data folder) and shows the 5-hour and weekly windows for every Claude account used in the app, one card per account. The app records these readings while its usage view has been opened in the last day; they carry no reset times, so reset times come from the usage check below when it is on and its sign-in is fresh. Without the desktop app or configuration, a limit is shown only when a request in the logs was rejected for reaching it; that window then shows "Limit reached" with its reset time, until later requests succeed again. To see both windows all the time, turn on the usage check with `"quota": "oauth"` (see [Configuration](#configuration) and [Privacy and cost](#privacy-and-cost)). It then also shows the separate weekly Opus and Sonnet windows when Anthropic reports them.
- **Codex** writes its own rate-limit report (both windows, percentage used and reset time) into every `token_count` event. Agent Office uses the newest one.
- **Gemini CLI** does not record limits, so none are shown.
- **Antigravity** limits come from running `agy usage` locally, at most once a minute, in the background. Each quota group (for example a pool shared by several model vendors) gets its own card.
- **Several accounts:** every usage card names the account it belongs to. Claude cards come from the desktop app's history per account. For Antigravity, the signed-in Google account is read from agy's newest log; when you switch accounts, the previous account's cards stay with their last reading, marked as old, until Agent Office restarts.

**Live checks**

States are not fixed once an agent is found. On every refresh Agent Office checks again:

- whether a Claude Code session's process is still running (`~/.claude/sessions/<pid>.json`, which Claude Code keeps for each open session). A running session that is busy shows as working even during a long quiet step; an open session waiting for you stays idle; a session whose process has closed is shown as done.
- whether each agent's folder still exists. An agent whose folder was deleted or moved is shown as done with "folder no longer exists", unless it is working right now.

**Antigravity job runners**

If you drive Antigravity through a job runner that writes one folder per job, Agent Office can list those jobs too, including jobs that have not produced a transcript yet. Point `providers.antigravity.runs` at the folder. Each job folder is named `<yyyymmdd>-<hhmmss>-<agent>` and may contain `status.json` (with a `state` of `running`, `done`, `failed` or `stalled`, and a `note`), `run.json` (with the `conversation_id`), `task.md`, `response.md`, `stderr.log` and `events.log`. The runner's reported state takes priority over the state derived from the log.

## Requirements and install

**Step by step**

1. Install [Node.js](https://nodejs.org/) 18 or newer, then check it in a terminal:
   ```sh
   node -v        # v18.0.0 or newer
   ```
2. Start Agent Office with one command (npm downloads it the first time and asks you to confirm):
   ```sh
   npx @zaferyalcin/agent-office
   ```
   or install it once and start it by name afterwards:
   ```sh
   npm install -g @zaferyalcin/agent-office
   agent-office --open
   ```
   or clone the repository and run it from the checkout:
   ```sh
   git clone https://github.com/zaferyalcin/agent-office.git
   cd agent-office
   node bin/agent-office.js --open
   ```
3. Your browser opens <http://127.0.0.1:4777/>. Agents you ran recently with Claude Code, Codex, Gemini CLI or Antigravity show up by themselves; there is nothing to sign in to or set up.
4. No agents yet, or just looking? Add `--demo` to either command to see it full of fictional data.
5. Optional: turn on the bell for notifications, and copy `agent-office.config.example.json` to `agent-office.config.json` to change the port, the quota warning level or which tools are read (see [Configuration](#configuration)).
6. Stop it with `Ctrl+C` in the terminal.
7. Updating: when a new version is out, a small notice at the top of the dashboard says so. `npx @zaferyalcin/agent-office@latest` always runs the newest version, `npm install -g @zaferyalcin/agent-office@latest` updates a global install, and `git pull` updates a checkout.

**Requirements**

- **Node.js 18 or newer** (`"engines": { "node": ">=18" }`).
- **No dependencies.** There is no `npm install` step and no build step. The only third-party code is three.js for the Studio, which is bundled in `public/vendor/three/` and loaded by the browser only when the Studio opens.
- A browser. The Studio additionally needs WebGL.

**Run without installing (npx)**

```sh
npx @zaferyalcin/agent-office                        # the latest version from npm
npx @zaferyalcin/agent-office --demo                 # fictional data, touches no real files
npx github:zaferyalcin/agent-office    # straight from the main branch on GitHub
```

When invoked through `npx`, the browser opens automatically; pass `--no-open` to stay headless.

**Clone and run**

```sh
git clone https://github.com/zaferyalcin/agent-office.git
cd agent-office
node bin/agent-office.js --open
```

The dashboard is at <http://127.0.0.1:4777/>. `npm start` does the same as `node bin/agent-office.js`.

**Global install from the repository**

```sh
cd agent-office
npm install -g .
agent-office --open
```

**Windows helper**

```powershell
.\start.ps1              # start the server in a minimized window (if it is not already running), then open the browser
.\start.ps1 -NoBrowser   # only make sure the server is running
.\start.ps1 -Restart     # stop whatever listens on the port first, then start
.\start.ps1 -Port 4800   # use another port
```

`start.ps1` checks that `node` is on your `PATH`, waits until the server answers, and tells you where to look if it does not. Close the minimized window to stop the server.

**Command line options**

```text
Usage: agent-office [options]
  --port N        port to listen on (default 4777, or AO_PORT)
  --host H        address to bind (default 127.0.0.1)
  --config FILE   config file (default: ./agent-office.config.json, then ~/.config/agent-office/config.json)
  --open          open the dashboard in the browser (default when started via npx)
  --no-open       do not open the browser automatically
  --once          print what was found and exit
  --demo          run on generated fictional data; touches no real files
  -v, --version   print the version and exit
  -h, --help      show this help
```

`--once` is the quickest way to check your setup. It prints which tools were found and how many sessions each has, then every workspace with the agents active in the last 6 hours (state, tool, model and task), and exits.

## Configuration

Everything works without a config file. If you want one, Agent Office uses the first of these that exists:

1. The file given with `--config FILE`. It must exist and contain a JSON object, otherwise the program exits with an error.
2. `agent-office.config.json` in the current folder (this name is in `.gitignore`).
3. `~/.config/agent-office/config.json` (on Windows `C:\Users\<you>\.config\agent-office\config.json`).

A config file that exists but is not valid JSON stops the program with an error naming the file, so a typo never goes unnoticed. The file in use is printed at startup. [`agent-office.config.example.json`](agent-office.config.example.json) lists the common options with their defaults.

**Example**

```json
{
  "port": 4777,
  "host": "127.0.0.1",
  "providers": {
    "claude-code": { "quota": "oauth" },
    "codex": { "home": "D:/tools/codex" },
    "gemini-cli": { "enabled": false },
    "antigravity": { "runs": "C:/work/agy-out" }
  }
}
```

**Options**

| Option | Default | Meaning |
|---|---|---|
| `port` | `4777` | Port to listen on. Order: `--port`, then `AO_PORT`, then `port`, then 4777. |
| `host` | `127.0.0.1` | Address to bind. Order: `--host`, then `host`. Keep the default unless you know you need something else (see [Privacy and cost](#privacy-and-cost)). |
| `allow_open` | `true` | `false` disables `POST /api/open` (opening an agent's folder or terminal). |
| `history` | `true` | `false` disables writing quota history to disk (keeps it in memory only). |
| `history_file` | `~/.config/agent-office/quota-history.json` | Custom path for persisted 8-day quota history JSON. |
| `quota_warn_pct` | `10` | Percentage threshold below which a quota window is flagged as `low`. |
| `prices` | built-in table | Model prices in USD per 1M tokens, used for the cost estimate. Adds models or replaces built-in prices; `null` removes one. See **Cost per agent** under [How it works](#how-it-works). |
| `update_check` | `true` | `false` stops the check for new versions. Same as `AO_NO_UPDATE_CHECK=1`. Always off in `--demo` mode. |
| `providers.<id>.enabled` | `true` | `false` turns that tool's reader off completely. Ids: `claude-code`, `claude-remote`, `codex`, `gemini-cli`, `antigravity`. |
| `providers.claude-code.root` | `~/.claude/projects` | Folder with Claude Code's project logs. |
| `providers.claude-code.appData` | the Claude desktop app's data folder | Folder (or list) with the desktop app's `plan-usage-history.json`. `""` turns this source off. Same as `AO_CLAUDE_APP_DATA`. |
| `providers.claude-code.quota` | `"off"` | `"oauth"` turns on the Claude usage check (both windows with reset times). Same as `AO_CLAUDE_QUOTA=oauth`. |
| `providers.claude-remote.logs` | the Claude desktop app's log folder | Folder (or list of folders) with the desktop app's `main.log` and `coworkd.log`. |
| `providers.claude-remote.data` | the Claude desktop app's data folder | Folder (or list) with `claude_desktop_config.json` and `local-agent-mode-sessions/`, used to name each session's folder. |
| `providers.codex.home` | `$CODEX_HOME` or `~/.codex` | Codex home folder; sessions are read from its `sessions/` subfolder. |
| `providers.gemini-cli.root` | `~/.gemini/tmp` | Gemini CLI's per-project folder. |
| `providers.antigravity.brain` | `$AGY_BRAIN` or `~/.gemini/antigravity-cli/brain` | Antigravity's conversation folder. |
| `providers.antigravity.runs` | `$AO_AGY_RUNS`, else `$AGY_OUT`, else none | Folder of job-runner job folders. `""` turns runner scanning off even when one of the environment variables is set. |
| `providers.antigravity.quota` | on | `false` stops Agent Office from running `agy usage` (no Antigravity limits). Same as `AGY_NO_USAGE=1`. |

The command used for Antigravity limits is `agy usage`. It can be changed only with the `AGY_USAGE_CMD` environment variable, not in the config file. It must print one limit per line as tab-separated `group`, `limit name`, `percent left` and (optionally) `reset time`.

**Environment variables**

| Variable | Meaning |
|---|---|
| `AO_PORT` | Port, used when `--port` is not given. |
| `AO_CLAUDE_QUOTA=oauth` | Turns on the Claude usage check. |
| `AO_ABANDON_MIN` | Minutes of silence after which an unfinished one-shot agent counts as failed instead of stalled (default 90). Applies to Claude Code, Codex and Gemini CLI. |
| `CLAUDE_CONFIG_DIR` | Claude Code's config folder (instead of `~/.claude`). The account is then read from `$CLAUDE_CONFIG_DIR/.claude.json`. |
| `CODEX_HOME` | Codex home folder (instead of `~/.codex`). |
| `AGY_BRAIN` | Antigravity conversation folder. |
| `AO_AGY_RUNS`, `AGY_OUT` | Antigravity job-runner folder (the first one set wins). |
| `AGY_USAGE_CMD` | Command for Antigravity limits (default `agy usage`). |
| `AGY_NO_USAGE=1` | Never run the Antigravity usage command. |
| `AGY_ABANDON_MIN` | Same as `AO_ABANDON_MIN`, for Antigravity (default 90). |

## How it works

**Polling.** The page asks the local server for a fresh state every 3 seconds while the tab is visible, and for the open agent's activity log every 5 seconds. The server scans the logs when it is asked and reuses the result for 1.5 seconds, so several open tabs do not multiply the work. When no tab is open, or the tab is hidden or paused, nothing is scanned.

**Incremental reading.** Claude Code, Codex and Antigravity write append-only JSONL logs. Each file is opened once and then only the bytes added since the last read are parsed; a half-written last line is kept and finished on the next read. If a file shrinks (it was rewritten), it is read again from the start. Only compact facts are kept in memory: timestamps, the first prompt, the last action, token counts per model and a rolling list of token samples. For very large logs the first read covers only the end of the file (the last 24 MB for Claude Code and Codex; the first 256 KB plus the last 5 MB for Antigravity), and the details panel says so. Claude Code's large bookkeeping records and very long tool-result lines are skipped without being decoded. Gemini CLI rewrites one JSON file per chat, so a chat file is parsed again only when its size or modification time changes, and files over 32 MB are skipped. Sessions not touched in the last 8 days are not read at all.

**Workspaces.** Every agent's working folder is turned into a workspace:

- Agent Office walks up from the folder looking for `.git`. If it finds a repository, the workspace is that repository and the branch is read from its `HEAD`.
- A `.git` file that points into `<repo>/.git/worktrees/<name>` marks a worktree. Worktrees are grouped with their main repository, and each agent row keeps its own branch.
- A folder outside any repository is its own workspace, unless it is a subfolder of another workspace's folder; then it joins that one. Your home folder and drive roots never absorb other folders.
- A subagent without its own folder sits with the agent that started it.
- Antigravity does not log a working folder, so it is inferred from the absolute paths the agent read, wrote or mentioned in its first prompt. Folders inside a git repository count five times as much as loose folders, and the tools' own folders (`.gemini`, `.claude`, `.codex`, `.cursor`, `AppData`) are ignored.
- Agents with no folder at all are listed under "Unknown folder".

Workspaces with working agents come first, then the most recently active.

**States.** Each reader reports how the log ends: a final answer, a finished turn that waits for you, a tool call still running, an error, a stop by the user, or nothing special (mid-turn). That, plus the time since the last activity, gives the state. The first rule that matches wins:

| State | Rule |
|---|---|
| (job runner) | A runner's reported `failed`, `stalled` or `done` is used as is. |
| Finished | Stopped by the user, or gave its final answer. |
| Waiting / Finished | Finished its turn and waits for input: **Waiting** for up to 10 minutes, then **Finished**. |
| Failed | The last thing logged is an error and nothing happened for more than 2 minutes. |
| Working | Any activity in the last minute. |
| Working | A tool call is still running and is less than 30 minutes old. |
| Waiting | Quiet for 1 to 10 minutes. |
| Stalled | Quiet for 10 to 90 minutes (`AO_ABANDON_MIN`) without finishing. It may be stuck or waiting for a permission prompt. |
| Finished | An interactive session quiet for longer than that. |
| Failed | A one-shot agent (subagent or job) quiet for longer than that without a final answer: abandoned. |

A subagent that finishes its turn counts as having given its final answer. A parent that has already answered but still has working or waiting subagents is shown as working (or waiting) "on N subagents". Antigravity uses the same time thresholds, applied to its own step types (`AGY_ABANDON_MIN` instead of `AO_ABANDON_MIN`); an Antigravity agent that goes silent for longer than that without a final answer always counts as failed.

**Tokens.** All token numbers come from the usage each tool writes into its own log, so they cover this computer only. Claude Code usage is counted once per API message (one message can span several log lines). "Input" includes cache writes; cache reads are counted separately and are part of the totals. A row's token number includes its subagents. Tokens per minute are averaged over the last 5 minutes. The model shown for an agent is the one that produced most of its output tokens. Model names are sorted into vendors by name (`claude`, `opus`, `sonnet` and `haiku` are Claude; `gpt`, `o1`/`o3`/... and `codex` are GPT; `gemini` and `gemma` are Gemini; unknown names get an "Other models" card).

**Limits.** See [Limits in detail](#supported-tools). Reset times are converted to your local time zone in the browser.

**Labels.** The name on each row says what the agent works on, not which tool it is:

- A task that points to a task file such as `C:\work\agy-out\characters-ual\TASK.md` is named after the folder of that file (`characters-ual`). A suffix on the file name is added: `asset-library\TASK-GALLERY.md` becomes `asset-library gallery`. `TASK`, `TASKS`, `BRIEF`, `PLAN` and `SPEC` files are recognised.
- Subagents keep their own name or type (for example `gem-coder` or `Explore`).
- Anything else gets the first seven words of its task, with file paths and leading words like "please" or "read" removed.
- With no task text at all, the branch name or the tool name is used.

Claude Code sessions that have a title (set by you or generated by Claude Code) use it as their task.

**Cost per agent.** Every agent's tokens are turned into an estimated cost at the model's API list price, in US dollars: uncached input, 5-minute and 1-hour cache writes (Claude Code reports these separately), cache reads and output each at their own rate. Each request is priced on its own, so long-prompt prices (for example Claude Haiku 5.5 over 100k tokens, GPT-5.5 over 272k, Gemini Pro over 200k) and prices that change on a set date apply where the vendor has them. A row's cost includes its subagents, like its tokens. If you use a subscription (Claude Pro/Max, ChatGPT, Google AI), you are not billed this amount; it shows what the same work would cost on the API, which helps you compare agents and spot an expensive one. The built-in prices live in [`src/pricing.js`](src/pricing.js) with the date they were checked. A model with no known price is shown as `–`, and a total that leaves some tokens out ends with `+`; the tooltip names the model. Add or correct prices in the config file:

```json
{
  "prices": {
    "gpt-5.5-codex": { "in": 5, "cache": 0.5, "out": 30 },
    "my-local-model": { "in": 0, "out": 0 }
  }
}
```

Fields are USD per 1M tokens: `in`, `out`, and optionally `cache` (cache read, default a tenth of `in`), `cw5` and `cw1h` (cache writes, default 1.25x and 2x `in`). Model names are matched after dropping dates and dots (`gpt-5.5-2026-04-23` matches `gpt-5.5`) and mode suffixes such as `-thinking` or `-high`; a different variant such as `-mini` is never guessed from another model's price.

## Privacy and cost

- **Read-only toward your tools.** Agent Office never modifies your projects or the tools' logs and settings. The only file it writes is `~/.config/agent-office/quota-history.json` (at most once every 10 minutes, skipped when `"history": false` or in `--demo` mode).
- **Guarded open action.** Every route except `POST /api/open` is `GET`/`HEAD` only (`405` otherwise). `POST /api/open` (opening a folder or terminal) is protected by the `Host`-header guard, requires `X-Agent-Office: 1` and `Content-Type: application/json` (4 KB max body), ignores any path sent by the client (it only resolves the session's own `cwd` or workspace path and verifies the folder exists), launches the OS command directly without a shell string, and can be disabled completely with `"allow_open": false`.
- **Local only.** The server binds to `127.0.0.1` by default, so nothing outside your computer can reach it.
- **Host-header guard.** When bound to `127.0.0.1`, the server rejects any request whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>`. This blocks DNS-rebinding attacks, where a web page you visit tries to reach local servers through its own domain name. Static files are served only from `public/`. If you bind to another address with `--host`, this guard is off and anyone who can reach that address can see your agents' tasks and logs, so do that only on a network you trust.
- **No telemetry, no tokens.** Agent Office sends no analytics and never calls a model.
- **Update check.** Shortly after start and then every 12 hours, Agent Office asks GitHub (`api.github.com/repos/zaferyalcin/agent-office/releases/latest`, falling back to `registry.npmjs.org/@zaferyalcin/agent-office/latest`) for the newest version number. It is an anonymous GET that sends nothing about you or your agents; when it fails it is silently skipped. Turn it off with `"update_check": false` or `AO_NO_UPDATE_CHECK=1`.
- **The Claude usage check is optional and off by default.** With `"quota": "oauth"` for Claude Code, Agent Office asks Anthropic's usage endpoint (`https://api.anthropic.com/api/oauth/usage`) about every 5 minutes, using the sign-in Claude Code saved in `~/.claude/.credentials.json`, to show Claude's 5-hour and weekly limits. The token is sent only to that endpoint and is never stored or shown. On macOS, Claude Code keeps the sign-in in the Keychain, which Agent Office does not read, so this check does not work there.
- **Antigravity limits** come from running `agy usage` on your computer. Agent Office makes no network request for them itself.
- **Small footprint.** The server keeps only compact facts per session, reads only what changed, skips sessions older than 8 days, and does no work while no visible tab is asking. The page uses no framework. The Studio, including three.js, is downloaded only when you open it and is fully released when you switch back to Office. While open it uses no shadows or post-processing, caps the pixel ratio at 1.25, and draws a frame only when something moves, at most 30 frames per second.

## Troubleshooting

**No agents found.** Run `node bin/agent-office.js --once`. It lists each tool as `+ found` or `- not found`.

- `- not found` means the default folder does not exist. If the tool keeps its data elsewhere, set the matching option or variable (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGY_BRAIN`, or `root`/`home`/`brain` in the config).
- Found, but `0 sessions`: only sessions touched in the last 8 days are read. Start the tool, send a prompt, and the agent appears within a few seconds.
- An agent is listed in `--once` but not in the page: check the search box, the tool chips and the time window, or tick "Show finished".
- A reader that throws an error is shown in a notice above the workspaces and printed in the server console.

**Agents are grouped under the wrong folder.**

- Workspaces follow git: everything inside one repository, including its worktrees, is one workspace. If you want two projects apart, they need to be separate repositories (or separate folders outside any repository).
- A loose folder inside another workspace's folder joins that workspace. Your home folder and drive roots never absorb anything.
- Gemini CLI agents land under "Unknown folder" when Gemini CLI wrote no `.project_root` for the project.
- Antigravity's folder is a best guess from the paths it touched. An agent that only worked with files in several projects is put under the one it touched most, with git repositories weighted higher. Mentioning the project folder in the first prompt helps.
- Workspace lookups are cached for 15 seconds, so a freshly created repository or worktree may take a moment to be picked up.

**Limits are not shown.**

- Claude Code: the card says "Claude Code does not write this to its local files" until you set `"quota": "oauth"`. With it on, "no local sign-in found" means `~/.claude/.credentials.json` is missing (always the case on macOS); "usage check failed (401)" usually means the saved sign-in expired, so open Claude Code once to refresh it.
- Codex: limits appear after the first model response in a session from the last 8 days, because they come from Codex's own `token_count` events.
- Gemini CLI: Gemini CLI does not record limits.
- Antigravity: `agy` must be on the `PATH` of the process that runs Agent Office (or set `AGY_USAGE_CMD`). The card shows the error from the last attempt. Make sure `AGY_NO_USAGE` is not set and `providers.antigravity.quota` is not `false`. "Not started yet, full" means the window has not started counting.

**Port already in use.** The server prints `Port 4777 is busy. Agent Office may already be running at http://127.0.0.1:4777/` and exits. Open that address, or pick another port with `--port 4800` or `AO_PORT=4800`. On Windows, `.\start.ps1 -Restart` stops whatever listens on the port and starts a fresh server.

**The page says "Server not answering".** The server process stopped. Start it again; the page reconnects by itself.

**The Studio says it needs WebGL.** The browser has WebGL turned off or unavailable (some remote desktops, virtual machines, or hardware acceleration disabled in the browser settings). Turn on hardware acceleration or use another browser. The Office view shows the same data and does not need WebGL.

**`403 bad host` in the browser.** Open the dashboard as `http://127.0.0.1:<port>/` or `http://localhost:<port>/`. Other host names are rejected on purpose (see the host-header guard above).

## FAQ

**How do I see all my running Claude Code sessions in one place?**
Run `npx @zaferyalcin/agent-office`. It reads the session logs Claude Code already writes and lists every session and subagent by project, with its state, model, tokens and last action.

**How can I check my Claude Code usage limit and when it resets?**
The limits cards show the 5-hour and weekly windows for each Claude account, how much is left, and the exact local reset time when the tool reports it. See [Supported tools](#supported-tools) for where each number comes from.

**Can I monitor Codex, Gemini CLI and Antigravity at the same time?**
Yes. All supported tools show up side by side, grouped by the project they work in, with usage per vendor and model.

**Does it use tokens or send my data anywhere?**
No. It only reads local log files and serves the page on your own machine. See [Privacy and cost](#privacy-and-cost).

**How much does each agent cost?**
Each row shows an estimated cost at the model's API list price, including its subagents, and the header shows today's total. On a subscription you are not billed this; it is what the same work would cost on the API. Prices can be added or corrected with `prices` in the config file.

**Can I try it without showing my own projects?**
Start it with `--demo`. It runs on generated fictional data and touches no real files.

## Development

**Project layout**

```text
bin/agent-office.js        command line entry point (options, --once, starts the server)
src/server.js              HTTP server, config loading, host guard, static files, JSON API
src/collector.js           runs the providers, builds the shared state, history, reports, workspaces, usage and labels
src/history.js             rolling 8-day quota history with throttled JSON persistence
src/open.js                platform launcher for opening an agent's folder or terminal
src/state.js               state rules shared by all tools
src/workspace.js           folder -> git repository / worktree / branch, and folder guessing
src/pricing.js             model prices and the per-request cost estimate
src/util.js                incremental JSONL reader, token samples, vendor detection, file helpers
src/providers/
  claude-code.js           Claude Code reader and the optional usage check
  claude-remote.js         Claude cloud sessions (project threads, Cowork) from the desktop app's logs
  codex.js                 Codex reader
  gemini-cli.js            Gemini CLI reader
  antigravity.js           Antigravity adapter onto the shared session shape
  antigravity-core.js      Antigravity transcript, subagent, job-runner and `agy usage` reader
public/
  index.html, app.css      page and styles
  app.js                   Office view (no framework, no build step)
  i18n.js                  UI strings for all 11 languages
  studio.js                Studio view, loaded on demand
  vendor/three/            bundled three.js (MIT)
test/                      tests for node:test
start.ps1                  Windows helper
```

The server exposes these endpoints, used by the page:

- `GET /api/state`: the whole state (providers, sessions, workspaces, usage, quotas with `low` warnings, totals, `can_open`, `quota_warn_pct`).
- `GET /api/history`: 7-day local-date usage breakdown (`by_workspace`, `by_vendor`, `top_agents`) and quota window history (`quota`).
- `GET /api/report?day=YYYY-MM-DD`: daily summary and Markdown export for today (default) or any of the last 7 local days (`400` otherwise).
- `GET /api/trace/<id>?limit=30`: the activity log, files and result for one agent (`limit=all` for everything).
- `GET /api/trace/<id>?expand=<step>`: the full text of one step (Antigravity).
- `POST /api/open`: open a session's folder or a terminal there (`X-Agent-Office: 1`, `Content-Type: application/json`, body `{ "id", "what": "folder" | "terminal" }`; disabled when `allow_open: false`).

**Running tests**

```sh
npm test
```

This runs `node --test` with Node's built-in test runner, so no install is needed. CI runs the same tests on Linux, macOS and Windows with Node 18 to 24, plus `node scripts/smoke.js`, which packs the package, installs it in an empty folder and checks the page and API in demo mode. The server tests run against an empty temporary config and do not read your real logs; keep new tests the same way.

**Adding a provider**

Each tool is one file in `src/providers/` and is registered in the `PROVIDERS` map in `src/collector.js`. The constructor receives that tool's section of the config (`providers.<id>`) and sets `id` and `label`. Then implement:

| Method | Returns |
|---|---|
| `available()` | `true` when the tool's log folder exists. Called before every scan, so keep it cheap. |
| `scan(now, windowMs)` | An array of sessions touched since `now - windowMs`, in the shared shape below. Keep per-file state between calls and read incrementally (`JsonlTail` in `src/util.js` does this for JSONL). |
| `quotas(now)` | An array of limit cards, or `[]`. Each card: `{ id, tool, label, vendors, windows, checked }`, where each window is `{ window: '5h' \| 'week' \| 'day' \| 'other', label, left_pct, resets_at, note }`. Do slow work (network, commands) asynchronously and return the last result. |
| `trace(id, limit)` | Details for one session: `{ rows, total, task_full, result, files, commands, messages }`, or `null` if unknown. |

A session has at least: `id` (with a short provider prefix, for example `cx:`; add it to `prefixOf()` in `src/collector.js`), `provider`, `tool`, `kind` (`'session'` or `'subagent'`), `parent`, `name`, `role`, `task`, `cwd`, `branch`, `client`, `user`, `account`, `started`, `last`, `steps`, `model`, `models`, `tokens: { in, cache, out }`, `end` (`'final'`, `'turn'`, `'tool'`, `'error'`, `'canceled'` or `''`), `interactive`, `last_action` and `samples` (a `Samples` instance from `src/util.js`). The collector derives the state, workspace, label, activity strip and roll-ups. `src/providers/codex.js` is a compact example.

### Releasing a new version

1. Bump `version` in `package.json` (for example `npm version minor --no-git-tag-version`) and commit.
2. Tag it and push: `git tag v0.2.0 && git push origin main --tags`.
3. Publish to npm: `npm publish` (runs the tests first through `prepublishOnly`).
4. Create a GitHub release for the tag with short notes. Running dashboards compare their version with the latest release and show the update notice.

## License and contributing

MIT. See [LICENSE](LICENSE). The bundled three.js is also MIT licensed (`public/vendor/three/LICENSE`).

Contributions are welcome. Please keep the project's ground rules: no runtime dependencies and no build step, read-only access to the tools' files, no network requests unless the user opts in, and every new UI string added to all languages in `public/i18n.js`. Add or update tests in `test/` and run `npm test` before opening a pull request. For a new tool, a short description of where it keeps its logs and a small anonymised sample log help a lot.
