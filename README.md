# skills

**Run many AI coding chats in parallel on the same repo without one breaking another: each gets its own worktree, then a pull request (merge request on GitLab), tests, cross-model review and merge, end to end.**

Five skills for running several AI coding chats on one repo. Deliver changes in parallel, choose which model helps and reviews each chat, and sweep the leftovers when the work is done.

[![GitHub stars](https://img.shields.io/github/stars/mestrecs/skills?style=social)](https://github.com/mestrecs/skills/stargazers)
[![skills.sh](https://skills.sh/b/mestrecs/skills)](https://skills.sh/mestrecs/skills)
[![Mentioned in Awesome Gemini CLI](https://awesome.re/mentioned-badge.svg)](https://github.com/Piebald-AI/awesome-gemini-cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Works with Claude Code, Codex and Gemini CLI](https://img.shields.io/badge/works%20with-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Gemini%20CLI-555555)

**Works with** GitHub (`gh`), GitLab.com and self-managed GitLab (`glab`) for delivery and PR/MR reviews. Gitea is unsupported. [Forge setup and command mapping](skills/parallel-worktree-pr-merge-end-to-end/references/forges.md)

![Two chats deliver to the same repo at the same moment: one waits for the merge lock, re-tests on the new base, merges; both end on main and the worktrees are cleaned](assets/demo.svg)

*Real run, shortened: two chats, one repo, same moment. The late chat waits for the lock, re-tests on the new base, then merges.*

## The five skills at a glance

| # | Skill | What it does for you | Install only this one |
| --- | --- | --- | --- |
| 1 | [**Parallel delivery**](#ship-in-parallel)<br/>`parallel-worktree-pr-merge-end-to-end` | Each chat gets its own worktree, a place in the test queue, a PR or MR, a cross-model review and a one-at-a-time merge, then deploy check and cleanup. | `--skill parallel-worktree-pr-merge-end-to-end` |
| 2 | [**Codex and Gemini helpers**](#choose-who-helps-and-who-reviews)<br/>`codex-gemini-subagents-for-claude-code` | Claude Code hands subagent work to Codex or Gemini per chat, and a hook blocks Claude subagents you did not choose. | `--skill codex-gemini-subagents-for-claude-code` |
| 3 | [**Cross-model review**](#choose-who-helps-and-who-reviews)<br/>`cross-model-code-review-codex-gemini-claude` | A different model reviews each PR, may commit small bounded fixes, and writes a verdict valid for one commit. | `--skill cross-model-code-review-codex-gemini-claude` |
| 4 | [**Model routing**](#choose-who-helps-and-who-reviews)<br/>`claude-code-subagent-model-routing` | Claude subagents run on Haiku for search and Sonnet for judgment; Opus only on the third attempt, enforced by a hook. | `--skill claude-code-subagent-model-routing` |
| 5 | [**Repo cleanup**](#keep-the-repo-clean) &nbsp;*new in v0.4.0*<br/>`stale-worktree-branch-pr-cleanup` | One sweep finds merged worktrees and branches (and frees the `node_modules`, `target` or `dist` inside them), old PRs or MRs, orphan folders, lagging submodule pointers and deploy drift. Previews first, removes only what is safe. | `--skill stale-worktree-branch-pr-cleanup` |

Each skill works on its own. Together they cover the whole life of a change: start in a worktree, get help from another model, get reviewed by another model, merge, and sweep up afterwards.

## Quick start

```bash
npx skills add mestrecs/skills        # installer needs Node 22.20+; on Node 20, use the plugin or copy route below
# or one skill: npx skills add mestrecs/skills --skill stale-worktree-branch-pr-cleanup
# open your agent (Claude Code, Codex, Gemini CLI) in your repo
# ask it to work; on first use the skill sets itself up (writes .parallel-pr.json)
# when the chats are done, ask: "clean up stale worktrees and merged branches"
```

```mermaid
flowchart LR
    A[Chat A] --> WA[worktree A]
    B[Chat B] --> WB[worktree B]
    C[Chat C] --> WC[worktree C]
    WA --> Q[test queue<br/>N suites at a time]
    WB --> Q
    WC --> Q
    Q --> PR[pull request]
    PR --> R{critical paths?}
    R -- yes --> X[review by a<br/>different model<br/>fixes + verdict]
    R -- no --> M
    X --> M[merge queue<br/>one at a time<br/>branch up to date]
    M --> D[deploy +<br/>health check]
    D --> CL[cleanup sweep<br/>worktrees, branches,<br/>old PRs]
```

## Skills

### Ship in parallel

| Skill | Use when | What you get |
| --- | --- | --- |
| [`parallel-worktree-pr-merge-end-to-end`](skills/parallel-worktree-pr-merge-end-to-end/SKILL.md) | Several chats or agents edit one repo at once; changes collide or overwrite each other; you want a PR merged safely with a second model reviewing it | One worktree per chat, a shared test queue, PR creation, cross-model review, a one-at-a-time merge gate, deploy check, and cleanup. |

### Choose who helps and who reviews

| Skill | Use when | What you get |
| --- | --- | --- |
| [`codex-gemini-subagents-for-claude-code`](skills/codex-gemini-subagents-for-claude-code/SKILL.md) | You want Claude Code to send subagent work to Codex CLI or Gemini / Antigravity CLI per chat instead of spending Claude quota | Per-chat helper switch, sandboxed Codex and Gemini runners, a hook that blocks unintended Claude subagents, verified quota fallback, and an exception log. |
| [`cross-model-code-review-codex-gemini-claude`](skills/cross-model-code-review-codex-gemini-claude/SKILL.md) | You want PRs or branch diffs reviewed by a different model (Codex, Gemini/agy, or fresh Claude) per chat without wasting quota or falling back on slowness | Per-chat reviewer choice, fallback only when missing, logged out, or at quota limit, concurrency caps, safe fix commits, and single-commit verdicts. |
| [`claude-code-subagent-model-routing`](skills/claude-code-subagent-model-routing/SKILL.md) | Your Claude Code subagents run on Claude and you want hook-enforced Haiku/Sonnet/Opus cost routing instead of rules the chat forgets | A hook that routes search tasks to Haiku, reserves Sonnet/Opus for judgment, stops retry loops after three failures, and offers a lean helper. |

#### Switch per chat

- Helpers — `"use codex helpers"`, `"use gemini helpers"`, or `"use claude helpers"`. Choosing Claude restores normal Claude subagents, and the guard lets them through.
- Reviewers — `"use codex reviewer"`, `"use gemini reviewer"`, or `"use claude reviewer"`.

Each choice applies to the current chat and stays in effect until you switch again.

![Guard hook replay: a chat set to Codex tries to start a Claude subagent, is denied, hits Codex quota ceiling exit 3, then retries with CLAUDE-ONLY: ceiling and logs the exception](assets/demo-engine-guard.svg)

*Guard and fallback replay: a chat set to Codex blocks a Claude subagent, hits the Codex quota ceiling, then falls back with a verified marker and audit entry.*

```mermaid
flowchart TD
    subgraph helpers["Helpers and model routing"]
        H["Chat asks<br/>for helper"] --> HK{"Per-chat<br/>helper key"}
        HK -- "codex / gemini" --> HR["Runner in<br/>own worktree"]
        HR -- "done" --> HD["Done"]
        HR -- "quota ceiling<br/>exit 3 + marker" --> HF["Next engine<br/>in fallback"]
        HF -- "external" --> HR
        HF -- "CLAUDE-ONLY: ceiling" --> HG{"Guard hook"}
        HK -- "Claude attempt<br/>on codex/gemini" --> HG
        HG -- "CLAUDE-ONLY: ceiling<br/>or tool" --> HA["Audit log"]
        HG -- "anything else" --> HX["Denied by guard"]
        HK -- "claude" --> MR["Model router"]
        HA --> MR
        MR -- "JOB: search" --> MS["Haiku"]
        MR -- "JOB: judgment" --> MJ["Sonnet"]
        MR -- "ATTEMPT: 3" --> MO["Opus"]
        MR -- "ATTEMPT: 4+" --> M4["Stop + report"]
    end
    subgraph review["Cross-model review"]
        R["PR or diff"] --> RK["Per-chat<br/>reviewer key"]
        RK --> RE["Reviewer engine"]
        RE -- "missing, logged out,<br/>or ceiling" --> RF["Next engine<br/>never on slowness"]
        RF --> RE
        RE -- "done" --> RV["Verdict file<br/>valid for 1 head commit"]
    end
```

### Keep the repo clean

| Skill | Use when | What you get |
| --- | --- | --- |
| [`stale-worktree-branch-pr-cleanup`](skills/stale-worktree-branch-pr-cleanup/SKILL.md) | Merged branches and worktrees are piling up, or you want a janitor pass after parallel chats | A whole-repo preview, an apply mode for safe removals that also frees the build folders inside merged worktrees (`node_modules`, `target`, `dist`), and a report on orphan folders, old PRs/MRs, lagging submodule pointers and deploy drift. |

```mermaid
flowchart TD
    F[Fetch and prune origin] --> S{Fetch succeeded?}
    S -- no --> E[Report failure and stop]
    S -- yes --> W[Linked worktrees and local branches]
    S -- yes --> R[Remote branches]
    S -- yes --> P[Stale worktree registrations]
    S -- yes --> O[Orphan folders, old PRs or MRs,<br/>submodule and deploy drift]
    W --> K[Keep active, protected or unmerged work.<br/>Preview or remove eligible worktrees and branches.]
    R --> L[Report merged branches.<br/>If enabled, preview or delete with an exact SHA lease.]
    P --> G[Preview Git prune.<br/>Prune on apply.]
    K --> Z[Report totals and reasons]
    L --> Z
    G --> Z
    O -- report only --> Z
```

![Terminal replay of a dry run previewing a merged worktree and branch, keeping a dirty worktree, and listing an old PR. Apply removes the two merged items.](assets/demo-stale-cleanup.svg)

*Cleanup replay with two merged items removed on apply, a dirty worktree kept, and an old PR reported for follow-up.*

### How they fit together

- [`parallel-worktree-pr-merge-end-to-end`](skills/parallel-worktree-pr-merge-end-to-end/SKILL.md) runs every configured test command, reports all failures together, and records stage timings. It writes the PR text itself when you do not, asks for review only when the change touches paths you list, runs only the tests linked to the changed files before a push and the whole suite once before the merge, and can keep a defect log and move a submodule pointer.
- [`codex-gemini-subagents-for-claude-code`](skills/codex-gemini-subagents-for-claude-code/SKILL.md) routes helpers per chat, ends coding requests with a five-case failure checklist, and keeps temporary files outside the worktree.
- [`cross-model-code-review-codex-gemini-claude`](skills/cross-model-code-review-codex-gemini-claude/SKILL.md) checks all five failure cases in the first pass. Follow-ups reconcile prior findings, focus on the fix diff, and record unproven new out-of-diff findings as `P2-NEW`. The review is one pass: the reviewer fixes and approves, and blocks only with an owner question. Reviewer fixes must pass a configurable budget before they can be committed.
- [`claude-code-subagent-model-routing`](skills/claude-code-subagent-model-routing/SKILL.md) picks the Claude model and effort whenever a subagent runs on Claude.
- [`stale-worktree-branch-pr-cleanup`](skills/stale-worktree-branch-pr-cleanup/SKILL.md) sweeps across the repository after delivery and can clean up repositories that use any branch naming convention.

## Install

Pick one route. Installing the same skill twice (for example plugin and copied files) makes your agent see it twice.

<details>
<summary><b>npx skills</b> (any agent; the installer needs Node 22.20 or newer, the skill itself runs on Node 20+)</summary>

```bash
npx skills add mestrecs/skills
```

One skill only, or one agent only:

```bash
npx skills add mestrecs/skills --skill parallel-worktree-pr-merge-end-to-end
npx skills add mestrecs/skills --skill codex-gemini-subagents-for-claude-code # or cross-model-code-review-codex-gemini-claude, claude-code-subagent-model-routing
npx skills add mestrecs/skills --skill stale-worktree-branch-pr-cleanup
npx skills add mestrecs/skills -a claude-code
```

List what is inside with `--list`, install for every project with `-g`, update later with `npx skills update`. This copies files; it does not update by itself.
</details>

<details>
<summary><b>Claude Code, plugin marketplace</b> (updates itself)</summary>

```bash
claude plugin marketplace add mestrecs/skills
claude plugin install parallel-worktree-pr-merge-end-to-end@mestrecs-agent-skills
# For a standalone cleanup install: claude plugin install stale-worktree-cleanup@mestrecs-agent-skills
```

On Claude Code 2.1.292 or newer, one step also works:

```bash
claude plugin install parallel-worktree-pr-merge-end-to-end --marketplace mestrecs/skills
```

Inside a session, the same thing is `/plugin marketplace add mestrecs/skills` and `/plugin install parallel-worktree-pr-merge-end-to-end@mestrecs-agent-skills`. If the add step fails with `Permission denied (publickey)`, tell git to use HTTPS: `git config --global url."https://github.com/".insteadOf git@github.com:`.
</details>

<details>
<summary><b>Claude Code, manual copy</b></summary>

Copy any folder under `skills/` (for example `skills/parallel-worktree-pr-merge-end-to-end/` or `skills/stale-worktree-branch-pr-cleanup/`) into `~/.claude/skills/` (all projects) or `<your-repo>/.claude/skills/` (one project).
</details>

<details>
<summary><b>Codex CLI</b></summary>

Copy any folder under `skills/` (for example `skills/parallel-worktree-pr-merge-end-to-end/`) into `~/.agents/skills/` (all projects) or `<your-repo>/.agents/skills/` (one project). Or let `npx skills` do it:

```bash
npx skills add mestrecs/skills -a codex
```

Older Codex versions read `~/.codex/skills/` instead; copy there if the skill does not show up. A Codex plugin package is not published yet.
</details>

<details>
<summary><b>Gemini CLI</b></summary>

```bash
gemini skills install https://github.com/mestrecs/skills.git --path skills/parallel-worktree-pr-merge-end-to-end
gemini skills install https://github.com/mestrecs/skills.git --path skills/stale-worktree-branch-pr-cleanup
```

Add `--scope workspace` to keep it to one project, `--consent` to skip the confirmation. Manual route: copy the folder to `~/.gemini/skills/` or `<your-repo>/.gemini/skills/`.

Since 18 June 2026 Google serves Gemini CLI only to API-key and enterprise accounts; consumer sign-ins moved to the Antigravity CLI. If you use that one, the skill works the same through `npx skills add mestrecs/skills`; Gemini is then just one of the optional reviewers you leave out.
</details>

<details>
<summary><b>Cursor</b></summary>

```bash
npx skills add mestrecs/skills -a cursor
```

Or copy the folder to `<your-repo>/.cursor/skills/` or `~/.cursor/skills/`. Cursor also reads `.claude/skills/` and `.agents/skills/`. Invoke a skill by name, for example `/parallel-worktree-pr-merge-end-to-end` or `/stale-worktree-branch-pr-cleanup`.
</details>

On first use the skill inspects your setup, writes `.parallel-pr.json` for you to commit and installs the project git guard for the detected CLIs when you accept setup. [Git guard installation and rules](skills/parallel-worktree-pr-merge-end-to-end/references/guard.md)

## Which guard runs where

| Hook | CLI | What it checks |
| --- | --- | --- |
| `git-guard` | Claude Code, Codex, Gemini | Shell Git commands and direct PR merges in configured repositories. |
| `engine-guard`, `model-router` | Claude Code only | They police Claude's own subagent tool, which only Claude Code provides. |

## Why this exists

- **Two chats, one folder.** One switched branches while the other was mid-edit and committed its half-written files onto the wrong branch. Now every chat has its own worktree and nobody touches the shared checkout.
- **Green against an old base.** Two PRs, each green, merged back to back and broke the base, because each had only been tested against the code from before the other. Now merges go one at a time and the branch must contain the latest base before it merges.
- **Review that was never read.** A reviewer approved its own model's blind spots, and a "small fix" after approval brought the bug back. Now critical changes get a verdict from a different model, written to a file that is valid for exactly one commit.
- **A text rule the chat kept skipping.** A chat told to use Codex for helpers kept starting Claude subagents through gaps in a rule written in text, spending the quota meant for something else. Now a hook enforces the per-chat choice and every exception is logged.
- **Same-model blind spots.** A review by the same model that wrote the change missed what a different model caught. Now each chat chooses its reviewer (Codex, Gemini, or a fresh Claude session) and falls back only at a verified quota ceiling.
- **A week of parallel chats.** Dozens of merged worktrees and branches were left on disk. An old PR and a lagging submodule pointer went unnoticed until a repo-wide sweep.

The rules and the reason behind each one are in [`method.md`](skills/parallel-worktree-pr-merge-end-to-end/references/method.md).

## How it compares

- **superpowers `using-git-worktrees`** gives one agent an isolated worktree. It stops there. This skill starts at the worktree and goes on to tests, PR, review, merge, deploy and cleanup, and it coordinates several chats at once.
- **Claude Code `/ship` and Claude Ship** open a PR from your branch and follow it, for one change at a time, and Claude Ship needs a team plan. Neither merges for you. This skill merges, behind a gate, and works with Codex and Gemini CLI as well.
- **GitHub's "Automatically delete head branches"** removes the PR branch on GitHub after a merge. It leaves local worktrees and local branches behind and does not look at old PRs. **`git worktree prune`** only forgets worktrees whose folder is already gone. The cleanup skill covers all of them in one pass, with a preview first and a safety check before each removal.

## Requirements

- git, with a remote called `origin` (for worktree and PR workflows)
- For PR/MR creation, merge, and `--pr` reviews, sign in with `gh auth login` on GitHub or `glab auth login --hostname <origin-host>` on GitLab. [GitHub CLI](https://cli.github.com/) · [GitLab CLI](https://gitlab.com/gitlab-org/cli)
- [Node.js](https://nodejs.org/) 20 or newer for the delivery and agent scripts, and 18 or newer for the standalone cleanup skill (no npm install). CI runs Node 20 and 22.
- Claude Code (`claude`) for the subagent guard and model-routing hooks
- At least one of [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://geminicli.com/docs/), or Antigravity CLI (`agy`) for the non-Claude helper and reviewer engines (and as optional cross-model reviewers)

## FAQ

**Does it work without GitHub?** Yes. GitLab merge requests use the same review and merge gates via `glab`. `deploy.mode: "vps-actions"` and `--author-email` are GitHub-only.

**Which model reviews?** You choose the order in `.parallel-pr.json`; the next one is used when the first is missing, logged out or over its quota cap. Codex and Gemini are the usual first picks because they differ from the model that wrote the code.

**Does it run on Windows?** Yes. Scripts are plain Node, dependencies are linked with a junction instead of a symlink, and CI runs the tests on Windows, macOS and Linux.

**What if two chats finish at the same moment?** They queue on a per-repo merge lock. The first merges; the second then merges the new base into its branch, re-runs the tests only because the base moved, and merges. If it conflicts, it stops with exit code 5 and tells the chat to resolve it in its worktree.

**What if I only use Claude?** Set `review.engines` to `["claude"]`. The reviewer is then a fresh Claude session (Sonnet, medium effort), never the chat that wrote the change. Weaker than a second vendor, but still a second pair of eyes, and nothing else changes.

**Can a chat still start Claude when the guard is on?** Only with a recent ceiling proof (`CLAUDE-ONLY: ceiling`) or a configured Claude-only connector (`CLAUDE-ONLY: tool <name>` — a connector that exists only in Claude Code on this machine, found by setup, such as `my-db` or `browser`; default `[]`), and both are logged to the audit file. A hook cannot stop indirect launches such as a program that runs Claude inside it — see [`guard-hook.md`](skills/codex-gemini-subagents-for-claude-code/references/guard-hook.md).

**Do I need all five skills?** Each skill works alone. Install the ones you want with `--skill <name>`.

**What can the cleanup sweep remove?** By default it previews. With `--apply`, it removes eligible merged worktrees and local branches and prunes stale worktree registrations. Remote branch deletion requires `--apply --remote` every time. Orphan folders, old PRs/MRs, submodule pointers and deploy drift appear in the report for follow-up.

## Roadmap

- Optional session report with elapsed time by stage, review rounds, and test results for one chat.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md); the scripts are tested with `node --test` and CI must stay green.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=mestrecs/skills&type=Date)](https://star-history.com/#mestrecs/skills&Date)

## License

MIT, see [LICENSE](LICENSE).
