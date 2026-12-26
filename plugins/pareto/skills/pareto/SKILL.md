---
name: pareto
description: Use when the user runs /pareto, asks for an 80/20 or Pareto analysis, or wants to find the few components, features, causes or activities that drive most of a result — and then the few parts inside those that matter most.
---

# Pareto (80/20)

Find the vital few, then zoom in. Level 1 finds the ~20% of a system's components that drive ~80% of the result. Each next level takes one chosen component, splits it into its own parts, and finds the ~20% of those that drive ~80% of **that component's** contribution. The goal is a short chain from the outcome down to one high-impact thing the user can act on.

Depth: always do level 1. Often level 2, sometimes 3, rarely 4. Never go deeper on autopilot; the user decides.

## Start

Get two things, asking only for what is missing (one short question):

- **The system**: what is being analysed (a business, a product, a training plan, a codebase, a week of time).
- **The result**: the one outcome that defines "80% of results" (revenue, wins, speed, bugs fixed, energy). If the user gives several, ask which one counts.

If the user has data (a table, a CSV, numbers), use it: compute each item's share and the cumulative share. Otherwise estimate from what the user said and your knowledge, and say they are estimates.

## Each level

1. **Name what counts here.** Level 1 measures the overall result. Deeper levels measure what the parent contributes: if level 1 picked "the serve" for winning tennis matches, level 2 ranks the serve's parts by how much they drive *the serve's* effect (points won on serve), not the whole match.
2. **List the parts.** 6–20 items at one grain, not overlapping, together covering the whole. Include the unglamorous ones.
3. **Rank by contribution** and show a compact table, highest first:

   ```
   Level 1 — Tennis results: what drives match wins?
   #  Component        Share   Cum.   Why
   1  Serve            ~35%    35%    most points start here; free points
   2  Unforced errors  ~25%    60%    consistency decides club matches
   3  Return           ~15%    75%    ...
   ...
   Vital few: Serve, Unforced errors (→ ~60%)
   ```

   Shares are rough (use `~`) unless computed from data. The vital few are the top items up to roughly 80% cumulative — often 1–3 items. If the shares are flat (top 20% holds well under half), say so plainly: the ranking is weak here, and there may be no vital few at this level.
4. **Name the highest-impact item** and one line on why it beats the runner-up.
5. **Recommend: go deeper or stop**, with the reason, then let the user choose (and which item to zoom into, if there are several). Recommend going deeper only when the chosen item is still too broad to act on directly, it splits into genuinely distinct parts, and this level's ranking was clear. Otherwise recommend stopping.

Let the user correct shares or add items before moving on; their knowledge of their own system beats your estimate.

## Finish

When the user stops (or the chain is actionable), give:

```
Chain: Match wins → Serve → Second serve → Toss placement
Act on: <1–3 concrete actions on the final item>
Don't drop: <anything outside the vital few that can still sink the result — safety, legal, health, a hard requirement — or "nothing">
```

Keep it short. No essay around the tables.
