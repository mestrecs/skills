# Changelog

## v0.4.2

- A task worktree that changes dependencies no longer writes into the shared dependency folder. `worktree.cjs own-deps` drops the linked `linkDependencies` folders in the current worktree so the next install creates a private copy there. The git guard has a new `sharedDependencies` rule (on by default) that denies package installs in a task worktree while the link is still in place. Delivery refuses a branch that changes a lockfile, `.npmrc` or a dependency field of `package.json` while the link is still in place, so its tests run on the packages the branch declares, and reminds you to install in the main checkout after the merge.

## v0.4.1

- `stale-worktree-branch-pr-cleanup` now removes a merged, idle worktree whose only ignored content is whole build folders (`node_modules`, `target`, `dist`, `build`, `.next`, `.venv`, `__pycache__` and similar caches), so the disk space they hold is freed. Any other ignored file, such as `.env`, still keeps the worktree, and so does a `.env`, key or certificate file found inside a build folder. The worktree status check lists an ignored folder once instead of every file in it.

## v0.4.0

- Added `stale-worktree-branch-pr-cleanup`, a fifth skill: a standalone, dry-run-first repo sweep that removes merged, clean and idle worktrees and branches (squash merges only by exact head SHA) and reports orphan folders, old PRs/MRs, submodule lag and deploy drift.
- Cross-model review enforces a fix budget in code for the reviewer's own fixes (files and changed lines), blocks test removals and dependency or lockfile changes, and records accepted fixes in the verdict. Delivery reruns the suite on the reviewer's fix commit before merging.
- Shared code lives once in `shared/` and is generated into each skill; CI fails when a copy drifts.
- The delivery end-to-end tests are split into smaller files, and every test runs with inherited Git and fixture variables removed.
- Added GitLab.com and self-managed GitLab merge request delivery and cross-model review through `glab`, with forge detection, SHA-guarded merges and optional pipeline checks. GitHub remains the default when forge detection is inconclusive.
- Added a project git guard for Claude Code, Codex CLI and Gemini CLI to protect the base branch and main checkout, require Git verification and route PR merges through delivery. Setup merges the hook into detected CLIs' project settings. Each rule can be disabled in `.parallel-pr.json`.
- All five skills start setup with "Use the recommended setup?" and a preview based on detected tools. Accepting uses the existing defaults and proceeds to the finish steps. The full setup interview is available under "Adjust each setting".

## v0.3.0

- Added optional rotation across separately signed-in Codex homes for helpers and reviews, with account-level quota checks and existing engine fallback when all accounts are at ceiling.
- Documented the per-chat helper and reviewer switches in the README, including how to return to Claude.

### Security

- Claude-only connector exceptions now require the restricted `claude-only-tool` agent. The guard rejects connector declarations from general agents, shell launches, and workflows. It also denies the exception when a project copy exists at `.claude/agents/claude-only-tool.md` in the working directory.

## v0.2.0

- Cross-model code review checks five failure cases in the first pass and reports all findings with IDs and evidence. Follow-ups reconcile prior findings, use the diff since the reviewed head, and record new out-of-diff findings as `P2-NEW` unless a P0/P1 is reproduced. After two BLOCKs, another review requires `--separated` and verification of the separation in the diff.
- Worktree delivery enforces the same review ceiling, runs every configured test command in one queue slot, and reports failures together with a full redacted log. Delivery records include stage timings, reviewer engine and fix commit time, and counts of BLOCKs and reviewed heads. Delivery can wait for GitHub checks and request a squash merge.
- Coding helper prompts end with the five failure cases and require temporary files outside the worktree.
- Added evaluation cases for the review rounds, the delivery ceiling, aggregate test failures, delivery timing, and helper prompt rules.

The review changes came from a week of 128 reviews with 39 BLOCK verdicts. Of those, 30 identified real defects in the five failure cases. In 12 follow-ups, the reviewer returned to the same area with a new scenario. Each round took 25–29 minutes, and one optional change spent nearly two hours in four blocked rounds.
