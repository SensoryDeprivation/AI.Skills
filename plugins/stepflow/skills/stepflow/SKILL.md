---
description: Turn multi-step instructions into a local "stepflow" page — one step at a time with Done/Blocked/Skip, a per-step Claude spin-off for troubleshooting, and a runbook export of lessons learned. Use when the user runs /stepflow, asks for a stepflow, or hands back a stepflow runbook to repeat a procedure.
---

A stepflow keeps a procedure and its troubleshooting apart. The user works through the steps on a localhost page; when a step fails they troubleshoot it in that step's spin-off chat (a `claude -p` session that knows the whole procedure), not in this conversation. So **do not repeat the steps in chat** — the page is the copy the user works from.

Scripts live in this skill's `scripts/` directory (`server.mjs`, `flow.mjs`, `claude.mjs`, `page.html`). Requires Node 18+ and `claude` on PATH.

## Pick the mode from the argument

1. **`/stepflow <slug or folder>` naming an existing flow** (a folder under `~/.stepflow/` exists): just reopen it as a background task (see *Start the server*). Don't read or summarize the flow; you'll get it when the user presses Finish.
2. **`/stepflow <path to runbook.md>`**: read the runbook and write a new flow for the same goal with the lessons **folded into the steps**: fix the commands that needed fixing, add the prerequisite steps that were discovered, reword UI steps to match what the user actually saw, drop steps that were skipped as unnecessary. Lessons must not survive as side notes — the new steps should simply work. Then create the flow (below).
3. **`/stepflow` or `/stepflow <task>`**: use the multi-step instructions already in this conversation, or work out the steps for `<task>`. First look in the runbook library, `~/.claude/stepflow/runbooks/` (`$CLAUDE_CONFIG_DIR/stepflow/runbooks/` if that is set; one `<flow folder name>.md` per flow): if a runbook there covers the same procedure, treat it as mode 2 and fold its lessons in. Then create the flow.

The library is also worth reading, outside `/stepflow`, whenever the user is about to repeat a procedure that one of its runbooks covers.

## Create the flow

Write `~/.stepflow/<yyyy-mm-dd>-<short-slug>/flow.json` (on Windows `~` is `$env:USERPROFILE`):

```json
{
  "title": "Install and configure X",
  "goal": "One sentence: what is true when all steps are done",
  "context": "OS, shell, versions, constraints the spin-off should know",
  "cwd": "C:\\path\\the\\spin-off\\should\\run\\in",
  "steps": [
    {
      "title": "Short imperative title",
      "body": "Markdown. Commands in fenced blocks with a language tag.",
      "expected": "Markdown. What the user should see if the step worked (output, file, UI state)."
    }
  ]
}
```

- One action per step, so Done/Blocked is meaningful.
- Always fill `expected` with what success looks like: the output to expect (in a fenced block if it's literal output), the file that should exist, or the UI state. The page shows it right under the command; keep it out of `body`.
- Every command goes in a fenced block (the page adds a Copy button). Click-through steps name the exact menu path.
- `cwd`: the project directory if the procedure is about one, otherwise the user's home.
- Leave out `id` and `status` — the server fills them in.

## Start the server

Run it as a **background task** of your shell tool (Bash or PowerShell with `run_in_background: true`), not detached:

```
node "<skill dir>/scripts/server.mjs" "<flow folder>/flow.json"
```

All flows share one local server (the hub), and the page shows each open flow as a tab. The command adds the flow to the hub, starting the hub if none is running, and opens the page (or, if the page is already open, switches it to the new tab). Then it waits: when the user presses **Finish** on this flow's tab, only this flow closes and the command exits, which wakes this session with the user's answers. Other flows and the hub keep running. If the same flow is already open (e.g. from another session), it reports the same way, so the session that ran it last still gets woken.

Then tell the user, in one or two lines: the page opened (or the flow is a new tab on it), the flow folder name (so they can `/stepflow <name>` later to reopen it), and that **Finish** hands their answers straight back to this session (no need to tell you), and saves a write-up of what worked, what didn't and what was confusing as `runbook.md` in that folder and in the runbook library. The URL contains a secret token (kept in `~/.stepflow/hub.json`); don't print it unless the browser didn't open. The hub runs on its own, outliving this session, and stops 10 minutes after its last flow closes; `/stepflow <name>` reopens a flow with all progress kept.

## When Finish wakes you

The background task ends with output starting `STEPFLOW FINISHED:`, followed by the runbook: every step's status and lesson (the user's answers and notes), any steps revised during the run, and a "What we learned" summary. Treat it as the user's reply: read the answers, act on them, and carry on with the work the flow was waiting for, as you would after the user typed them. Don't ask the user to repeat what is in the runbook. If the output says the server stopped without Finish, just say so in one line.

## Dynamic steps

When the user leaves a step (Done or Skip) after something deviated — they wrote a lesson, used the spin-off, or skipped it — the server asks Claude (a separate `claude -p` turn, no tools) whether the steps still ahead must change. Only pending steps the user hasn't touched can be rewritten, added or dropped. The open page updates within a couple of seconds without a reload: a banner says what changed and why, and changed steps carry a **revised** badge. Revisions are listed in the runbook. A flow can opt out with `"dynamic": false` in `flow.json`. So write steps that depend on an earlier result (a version, a path, a choice) plainly; the replan can then fix them when the earlier step turns out differently.

## Cost

Every Claude turn the page runs (spin-off replies, Summarize fix, replans, the learning summary) records `total_cost_usd` from `claude -p`. The page shows the cost under each spin-off reply, per step, and for the whole flow, and the runbook ends with the total. On a subscription plan this is an API-equivalent estimate, not a charge.

## How the spin-off behaves (so you can explain it)

- Runs `claude -p --permission-mode dontAsk` in the flow's `cwd`: the user's allow rules apply. Anything else it tries, file edits included, is blocked at once (no prompt, no PermissionRequest hooks) and shown under its reply with an **Allow & retry** button. For shell tools that allows that exact command for that step only; for tools without a command (e.g. Edit, Write, WebFetch, MCP tools) it allows the whole tool for that step, and the page labels those "whole tool".
- While it works, the panel shows the elapsed time and the tool it is running.
- **Summarize fix** turns the spin-off conversation into the step's lesson; the lesson field can also be edited by hand.
- State (statuses, threads, lessons, costs, revisions) is in `flow.json`; nothing is lost by closing the browser or rebooting.
