<h1 align="center">Stepflow</h1>

<p align="center">
  <b>Work through Claude's multi-step instructions one step at a time — and fix the step that breaks without losing your place.</b>
</p>

<p align="center">
  <a href="#quick-start">Install</a> ·
  <a href="#use">Use</a> ·
  <a href="#what-the-spin-off-is-allowed-to-do">Permissions</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/stepflow-dark.png">
  <img alt="A stepflow page: two steps done, step 3 blocked and expanded with its command, expected result and lesson, and the step's Claude spin-off open in a panel on the right" src="docs/stepflow-light.png">
</picture>

When Claude gives you a ten-step procedure and step 4 fails, you either scroll back through the chat to find steps 5–10 or ask Claude to write them again. Stepflow keeps the steps and the troubleshooting apart.

|   |   |
|---|---|
| **One step at a time** | The steps open on a local page. Only the current one is expanded, with its commands (one-click Copy) and the result you should see. Mark it **Done**, **Blocked** or **Skip** and the next one opens. |
| **A Claude spin-off per step** | **Blocked** opens a side panel with a separate Claude conversation that knows the goal and every step. Fix the step there; your main chat and your place in the list stay untouched. |
| **Lessons that carry over** | **Finish** has Claude write up what worked, what didn't and what was confusing, and saves it as `runbook.md`. The next `/stepflow` for the same procedure finds it and builds the fixes into the steps. |
| **Finish hands back to Claude** | The Claude Code session that opened the flow gets your answers the moment you press **Finish** and carries on, with no need to tell it you're done. |
| **Every flow in one tab** | All open stepflows share one page, one tab each. **Finish** closes only that flow; the others keep running. |
| **Steps that adapt** | When a step goes differently (you add a note, use the spin-off or skip it), Claude rewrites the steps still ahead if they need it. The page updates live and marks them **revised**. |
| **Cost on every reply** | Each spin-off reply, each step and the whole flow show what Claude cost (an API-equivalent estimate on subscription plans). |

## Quick start

In a terminal, add the marketplace once:

```
claude plugin marketplace add SensoryDeprivation/AI.Skills
```

Then, inside Claude Code:

```
/plugin install stepflow@AI.Skills
```

Then, after Claude gives you a list of steps (or instead of asking for one):

```
/stepflow:stepflow                                   # turn the steps Claude just gave you into a page
/stepflow:stepflow set up Postgres in Docker         # or let Claude work them out
```

## Requirements

- [Claude Code](https://claude.com/claude-code), installed and logged in, with `claude` on your `PATH`. On Windows both the native installer and npm work.
- Node.js 18 or newer.
- A browser.

There's nothing else to install: no npm packages and no build step.

## Use

| Command | What it does |
|---------|--------------|
| `/stepflow:stepflow` | Turns the multi-step instructions Claude just gave you into a flow |
| `/stepflow:stepflow <task>` | Works out the steps for `<task>` and makes a flow |
| `/stepflow:stepflow <path>/runbook.md` | Makes a new flow from a finished runbook, with its lessons built into the steps |
| `/stepflow:stepflow <flow name>` | Reopens an existing flow, with its progress |

The page opens by itself. Work through the steps top to bottom; only the current step is expanded.

- **Done** or **Skip** moves you to the next step and closes that step's spin-off.
- **Blocked** opens the spin-off. Describe what went wrong and press Enter to send; Shift+Enter adds a new line.
- **Summarize fix** turns the spin-off conversation into a short lesson for that step. You can also type the lesson yourself.
- Each open flow is a tab at the top of the page; starting another `/stepflow` adds a tab instead of opening a new window.
- **Export** saves the runbook; **Finish** saves it, closes that flow's tab and hands the runbook to the Claude Code session that started the flow. Your other flows keep running. A notice says where both copies were already written, with an optional **Save a copy elsewhere…**. Both ask Claude for a "What we learned" section first (skipped when every step was simply done).

## Where things are kept

Each flow gets its own folder, `~/.stepflow/<date>-<name>/`:

- `flow.json`: the steps, their statuses, the spin-off conversations and the lessons. Progress survives closing the tab or restarting the computer.
- `runbook.md`: written when you click Export or Finish. A copy goes to the runbook library, `~/.claude/stepflow/runbooks/<flow folder>.md`, where later `/stepflow` runs look for it.
- `context-<step>.md`: what each spin-off was told about the procedure.

The shared server keeps its address and secret in `~/.stepflow/hub.json` and its log in `~/.stepflow/hub.log`.

## What the spin-off is allowed to do

The spin-off is a real Claude Code session on your machine (`claude -p`). It runs in the flow's working folder, which is usually your project folder or your home folder.

- It uses your usual Claude Code permission rules (`dontAsk` mode). Anything they don't already allow, file edits included, is blocked straight away and shown with an **Allow & retry** button.
- Anything else your rules don't allow, such as a shell command or a web fetch, is blocked. The blocked request is shown under Claude's reply with an **Allow & retry** button.
  - For a shell command, Allow & retry allows that exact command, for that step only.
  - For a tool without a command (writing outside the working folder, web fetches, MCP tools), it allows the whole tool for that step. The page marks these **whole tool**.
- Each message is a separate `claude -p` run and is cancelled after 10 minutes, along with anything it started.

The page only listens on `127.0.0.1`. Its address contains a random secret, and the server rejects any request without that secret.

## Troubleshooting

- **The browser didn't open.** Open `http://127.0.0.1:<port>/?t=<token>` yourself, using the `port` and `token` from `~/.stepflow/hub.json`. The `server.mjs` command (see below) also prints this address.
- **The page says it can't reach the server.** The hub stops 10 minutes after its last flow closes, when you press **Stop server** in the top bar (which also shows whether it is running), or if its process is killed. The next `/stepflow:stepflow` starts it again and the open page reconnects by itself; its log is `~/.stepflow/hub.log`.
- **The spin-off says "Could not start claude".** Check that `claude --version` works in a new terminal.
- **Stopping every flow without Finish.** Stop the hub: the `node … server.mjs --hub` process (its `pid` is in `~/.stepflow/hub.json`). Reopening a flow with `/stepflow:stepflow <flow name>` keeps its progress.
- **Opening a flow yourself:** `node skills/stepflow/scripts/server.mjs ~/.stepflow/<flow>/flow.json` adds it to the hub (starting it if needed) and waits until you finish it. Add `--no-open` if you don't want it to open a browser.

## Development

The tests use Node's built-in test runner. From `skills/stepflow/`:

```
node --test test/flow.test.mjs test/claude.test.mjs test/server.test.mjs
```

(On Node 21 and newer, `node --test "test/*.test.mjs"` works too.) The tests use a fake `claude`, so they don't need a login and make no API calls.

The full test suite has passed on Windows 11 and on Linux (Debian in Docker) with Node 18, 20 and 24. macOS hasn't been tested yet.
