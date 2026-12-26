# Shared Brain — Intent (draft)

**Date:** 2026-11-05
**Author:** Adam Jaszczurowski (SensoryDeprivation)
**Status:** Draft — interview in progress, not yet a full design

## Intent

A pair of skills for cloud, DevOps and platform engineers that act as a team's "shared brain": they record which cloud resources each engineer is changing and quietly warn an engineer when a teammate is working on the same resource, so the two can align before they conflict or step on each other.

## The two skills

1. **Capture**: when an engineer pushes meaningful changes, it extracts the resources touched and posts them as a comment on that engineer's active story.
   - Resource names, both raw (`dev-resource-1`) and normalized to a pattern (`*-resource-*`), so the same resource family matches across environments (`qa-resource-1`, `stg-resource-2`, `prd-resource-3`).
   - Resource types (Azure: Service Bus Namespace, Storage Account; AWS: S3, EC2; …).
2. **Detect**: reads the team's active stories, finds Capture's comments, and when two people overlap it tells the engineer **in their Claude session, never on the board**, e.g. "Sam is also working on this, might be worth aligning."

## Decisions so far

| Decision | Choice | Reason |
|----------|--------|--------|
| Capture trigger | At `git push`, as a step in the existing `commit-safe` skill | Push means the engineer considers the changes meaningful; avoids running constantly; reuses an existing trigger and file read |
| Out of scope (v1) | Direct CLI / portal changes that never get pushed | Keep it simple, evolve later |
| Sensitive data | Resource names, types, subscription/account IDs are **not** sensitive and may be posted. The secrets check still runs first (keys, connection strings, SAS tokens never posted) | These identifiers already live in version control |
| Cross-environment matching | Intended, not just tolerated | Someone on `dev-x` is likely heading for `prd-x` |
| Boards (v1) | Azure DevOps, GitHub, Jira | Multiple boards are needed from the start |

## Proposed (Claude's calls, pending confirmation)

- **Detect timing**: at session start, when the warning is still useful (before the work happens), rather than at push.
- **Match strength**: an exact name match is worded more strongly ("same resource") than a pattern-only match ("same resource family"). The comparison key is resource type plus normalized pattern.
- **Token-light extraction**: for IaC diffs (Terraform, Bicep, CloudFormation), a script extracts types and names; Claude only normalizes and handles ambiguous cases.
- **Machine-readable comment**: Capture writes a fixed, marker-delimited block so Detect can parse it without an LLM.
- **Detect via CLI/REST from a SessionStart hook** (`az boards`, `gh`, Jira REST/`acli`) for zero token cost, rather than prompting Claude to call MCP every session. Trade-off: three small adapters to maintain. Not yet tested.

## Connector research (2026-11-05)

| Board | Official connector | Read team's active work | Comments | Claude Code auth |
|---|---|---|---|---|
| Azure DevOps | Remote `https://mcp.dev.azure.com/{org}`, or local `@azure-devops/mcp` | `wit_work_item` (`list_for_iteration`), `wit_query` saved queries; `wit_query_by_wiql` is Insiders-only | `wit_work_item` `list_comments`; `wit_work_item_comment_write` `add` | Remote needs a custom Entra app registration (possibly admin consent); local accepts a PAT |
| GitHub | Remote `https://api.githubcopilot.com/mcp/` | `projects` toolset, `projects_list` with Projects filter syntax | `add_issue_comment`; read via `issues` toolset | OAuth or PAT |
| Jira | Atlassian Rovo remote `https://mcp.atlassian.com/v1/mcp` (GA Feb 2026) | JQL search | Add / read comments | Native HTTP: `claude mcp add --transport http atlassian https://mcp.atlassian.com/v1/mcp` |

Sources: [ADO remote MCP](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server), [microsoft/azure-devops-mcp](https://github.com/microsoft/azure-devops-mcp), [github/github-mcp-server](https://github.com/github/github-mcp-server), [atlassian/atlassian-mcp-server](https://github.com/atlassian/atlassian-mcp-server)

## Open questions

1. How does a push map to a story: story ID in the branch name, or does Claude ask?
2. Detect timing: confirm session start (and/or at push).
3. What counts as the "team" and as "active": iteration, board column/status, assignee set?
4. Where Detect runs: SessionStart hook with CLI adapters vs. an MCP-driven skill.
5. Which IaC tools and clouds to support for extraction in v1 (Azure + AWS? Terraform/Bicep/CloudFormation?).
6. Do the CLI adapters (`az boards`, `gh`, Jira) actually support everything Detect needs? This needs verifying.
