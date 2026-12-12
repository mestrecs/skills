# Changelog

## Unreleased

- **A follow-up review reads the PR's own changes, not the base merged in since.** The diff since the last reviewed head also carried every base commit merged into the branch afterwards, and the reviewer read them as if the author had written them. In one repository, 25 follow-up reviews got 56,746 changed lines, of which 8,003 were the PR's own. Now, when the base moved into the branch, the follow-up diff starts from the last reviewed head with that same base merged in (`git merge-tree`, nothing is written to the worktree), so only the author's changes remain, including how they resolved the merge. The prompt says the base commits were left out. If the virtual merge conflicts or Git cannot compute it, the plain range is used, as before. Applies to `cross-model-code-review-codex-gemini-claude` and to the review inside `parallel-worktree-pr-merge-end-to-end`.
- **The reviewer fixes what the repository's hooks reject, in the same pass.** A reviewer's edits that a commit or push hook refused used to end the review with exit 3, and the next delivery paid for a whole new review. In one project that threw away 31 finished reviews in two days, mostly a new item missing from a list the project checks. Now the engine that reviewed gets the hook's output (Git's line-ending warnings dropped, the first 20 and last 60 lines of a long output, secrets redacted) and fixes its own edits, up to `review.repairAttempts` times (default 2; `0` keeps the old stop). Only a refusal by a local hook is repaired, on positive evidence: not a push refused by the remote, a network or authentication failure, a Git that prints its messages in another language, or a hook failure when the reviewer changed nothing. During a repair the old report is neither staged nor changed, so the engine cannot commit it. Each repair is logged as a `review-repair` event. The stop message now shows the end of the hook output, where the reason is, instead of the first 400 characters.
- **Review stays valid only for the code it saw, also after a base merge.** A file the base branch also changed used to be excused from the "code changed after the review" check no matter what. Now it is excused only when the PR's own net change in that file is the same as at the review. A merge that resolved a conflict by hand in a PR file asks for a new review, and the delivery runs it by itself. A clean merge of the base still keeps the review. A failure to compute the comparison counts as changed.

## v0.5.0

Review and delivery with less waiting and less paperwork. Every new behaviour is configurable; the review defaults change, so set `review.singlePass: false` and `review.blockCeiling: 2` to keep the old two-BLOCK rounds.

- **One-pass review.** The reviewer fixes what it finds (within the fix budget), runs the test of each fix and approves. It blocks only for a decision that belongs to the project owner, and the report must carry an `OWNER-QUESTION:` line. A BLOCK without it is discarded together with the reviewer edits and the next engine reviews, with no waiting. A delivery stopped by a BLOCK prints the question. A change that already has a report is reviewed again on the diff since the reviewed head only. There is no ceiling on BLOCKs unless `review.blockCeiling` is set. New settings: `review.singlePass` (default `true`) and `review.blockCeiling` (default `0`). Applies to `cross-model-code-review-codex-gemini-claude` and to the review inside `parallel-worktree-pr-merge-end-to-end`.
- **Delivery without paperwork.** `deliver.cjs --body` is optional. Without it the delivery writes the PR text: the mechanical part from git (commits, files, functions and tests touched, whether a review path was touched, cited pull requests) and the `Why` and `Left out` lines from one short text-only engine call that passes to the next engine at once when one fails, with the diff redacted first. `node scripts/pr-body.cjs --dir <worktree>` prints it. Review is required only for the paths in `review.criticalPaths`, and the PR text names them.
- **Light tests.** With `focusedTests.command`, a push in the middle of the task runs only the tests linked to the changed files, and the whole suite runs once on the final head, after review and before the merge lock. Any doubt runs the whole suite: a changed file with no linked test, a manifest, lockfile, CI, hook or test-config change, a deleted file, an unsafe file name, only documents changed. `--no-verify` stays denied.
- **Submodule pointer.** With `submodules`, a delivery whose title, body or commits cite a merged `owner/repo#n` moves the pointer to the merge commit (GitHub only).
- **Defect log.** With `defectLogAuto: true`, a `fix:` delivery writes an `AWAITING-PROOF` entry in `defectLog`; `deliver.cjs --proof` or `node scripts/defect-log.cjs promote <DEF-n> --proof "..."` marks it `FIXED`. Off by default.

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
