# Agent Office

A local, read-only dashboard for the coding agents running on your computer. Agent Office finds the sessions of **Claude Code**, **Codex**, **Gemini CLI** and **Antigravity** on its own, groups them by the project they work on, and shows what each one is doing, who started it, which model it uses, how many tokens it spends, and how much of each plan's 5-hour and weekly limits is left, with the exact reset time.


It needs only Node.js 18 or newer. No install step, no dependencies, no account.

## Run it

```sh
git clone https://github.com/<you>/agent-office.git
cd agent-office
node bin/agent-office.js --open
```

The dashboard opens at <http://127.0.0.1:4777/>. On Windows you can also run `.\start.ps1`, which starts the server in a minimized window (if it is not already running) and opens the browser.

`node bin/agent-office.js --once` prints what it found and exits, which is a quick way to check the setup.

## What you see

**Workspaces.** Every agent is listed under the project it works in. Sessions in the same git repository are one workspace, including sessions in its worktrees, and each row names the branch. Subagents sit under the agent that started them. Finished agents fold away under "Show finished" so the list stays short, and the list scrolls vertically, never sideways.

**Each agent** shows a name that says what it works on (taken from its task, not the tool's generic name), its state, the tool and model, the person signed in to that tool, a one-tick-per-minute activity strip for the last 30 minutes, how long it has run and its tokens. Click a row for the full task, a live activity log, the files it wrote and its last answer.

**Usage** has one card per model vendor (Claude, GPT, Gemini, and any other vendor that appears). Each card lists every model it found in the logs, with the tokens spent in the last 5 hours and today, and which tools used it.

**Limits** shows each plan's windows separately and labels them: "5-hour window" and "Weekly". Each one shows how much is left and the exact local time it resets ("Resets today 23:51 (in 2h 14m)"). When a tool does not report a reset time, the card says so instead of guessing.

**Studio** is an optional 3D view: a small low-poly office where every active agent sits at a desk in its workspace's room. It is loaded only when you open it and is torn down when you leave it, and while open it draws a frame only when something moves, at most 30 frames per second.


## Where the data comes from

Agent Office only reads files these tools already write. It never writes to them and never changes anything.

| Tool | Logs it reads | Limits |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` and `*/subagents/` (or `$CLAUDE_CONFIG_DIR`) | Not written locally. A reached limit is shown from the logs; for both windows turn on the usage check (below). |
| Codex | `$CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl` (default `~/.codex`) | Both windows with exact reset times, from Codex's own `token_count` events |
| Gemini CLI | `~/.gemini/tmp/*/chats/*.json` | Not reported by Gemini CLI |
| Antigravity | `~/.gemini/antigravity-cli/brain/` | From `agy usage`, run at most once a minute |

The person shown for each agent is the account the tool is signed in with (its display name, or the part of the email before the @). Large logs are read incrementally: only the bytes added since the last read are parsed, and only compact facts are kept in memory.

## Configuration

Everything works without a config file. Config files are checked in this order:

1. `--config FILE` if passed (must exist, otherwise the CLI exits with an error)
2. `./agent-office.config.json` in the current folder
3. `~/.config/agent-office/config.json`

See [`agent-office.config.example.json`](agent-office.config.example.json).

```json
{
  "port": 4777,
  "providers": {
    "claude-code": { "quota": "oauth" },
    "antigravity": { "runs": "C:/work/agy-out" },
    "gemini-cli": { "enabled": false }
  }
}
```

- `port`, `host`: where the server listens. The default host is `127.0.0.1`, so nothing outside your computer can reach it.
- `providers.<id>.enabled: false` turns a reader off.
- `claude-code.quota: "oauth"` turns on the Claude usage check. Claude Code does not store your plan's limits on disk, so this asks Anthropic's usage endpoint, using the sign-in Claude Code saved in `~/.claude/.credentials.json`, every 2 minutes. It is off by default because it is the only network request Agent Office makes. On macOS Claude Code keeps the sign-in in the Keychain, which Agent Office does not read.
- `antigravity.runs`: a folder of runner jobs (`<yyyymmdd>-<hhmmss>-<agent>/status.json, task.md, response.md`) if you drive Antigravity through a job runner. Set to `""` to disable runner scanning even if `AO_AGY_RUNS` is set.

Environment variables: `AO_PORT`, `AO_CLAUDE_QUOTA=oauth`, `AO_AGY_RUNS`, `AO_ABANDON_MIN` (minutes of silence after which a one-shot agent counts as abandoned, default 90), `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGY_BRAIN`, `AGY_NO_USAGE=1`.

## States

| State | Meaning |
|---|---|
| Working | activity in the last minute, or a tool call is running |
| Waiting | an interactive session finished its turn and waits for you, or the agent has been quiet for 1 to 10 minutes |
| Stalled | quiet for 10 to 90 minutes in the middle of a task |
| Failed | the last step is an error, or a one-shot agent went silent without a final answer |
| Finished | final answer given, stopped, or an interactive session that has been idle for a while |

A parent that already answered but still has working subagents is shown as working.

## Keyboard

`/` search, `J` / `K` next and previous agent, `Enter` open, `Esc` close, `V` switch between Office and Studio.

## Add a tool

Each tool is one file in `src/providers/`. A provider has `available()`, `scan(now, windowMs)` that returns sessions in the shared shape (see `src/providers/codex.js` for a compact example), `quotas(now)` and `trace(id, limit)`. Register it in `src/collector.js`.

## Tests

```sh
node --test test/
```

## License

MIT
