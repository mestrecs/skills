---
name: parallel-worktree-pr-merge-end-to-end
description: Takes each of several AI coding chats from first edit to merged, deployed and cleaned up on one shared git repository without them overwriting each other, using a worktree per chat, a test queue, pull requests, review by a different model and a one-at-a-time merge. Use when several chats, agents or people edit the same repo at once, when changes collide or one chat overwrites another's work, when asked to open a PR and merge it safely, when a change needs cross-model review (Claude Code, Codex, Gemini CLI), or when worktrees and branches pile up after merges.
license: MIT
compatibility: Needs git, Node.js 18 or newer, and a signed-in GitHub CLI (gh) or GitLab CLI (glab) for pull request or merge request steps. Scripts have no npm dependencies and run on Windows, macOS and Linux. Reviewers are optional CLIs (claude, codex, gemini).
---

# Parallel worktree to merge, end to end

Several AI coding chats work on the same repo at the same time. This skill keeps them from breaking each other and takes each one all the way from first edit to merged, deployed and cleaned up.

- Every chat gets **its own git worktree and branch**, outside the main checkout. Nobody edits the shared folder.
- A **machine-wide queue** limits how many full test suites run at once.
- **Merges go one at a time per repo**, and only when the branch already contains the latest base branch.
- Changes to critical paths are **reviewed by a different model** than the one that wrote them. The reviewer also fixes what it finds.
- The chat that wrote the change **finishes it itself**: pull request (merge request on GitLab), merge, deploy check, cleanup.

## When to use

Use it when two or more chats (or a chat and a human) may touch the same repo at once, or when one change should go from edit to merged without hand-holding. Skip it for a one-person repo with no tests, a read-only question, or a throwaway script.

`scripts/` below means this skill's folder (for example `~/.claude/skills/parallel-worktree-pr-merge-end-to-end/scripts/`). Run `detect`, `worktree` and `cleanup` with the repo as the current directory. Always call scripts as `node scripts/<name>.cjs`, with the full path in front.

## Quick reference

| You want to | Run | Exit codes |
| --- | --- | --- |
| Check the environment (read-only) | `node scripts/detect.cjs` | 0 |
| Install the project's git guard | `node scripts/config.cjs --install-guard [--tools claude,codex,gemini]` | 0, 2 |
| Start a task in its own worktree | `node scripts/worktree.cjs new <task-slug>` | 0 path printed, 2 error |
| List or remove worktrees | `node scripts/worktree.cjs list` / `remove <slug> [--delete-branch]` | 0, 2 |
| Give a task worktree its own dependency folders | `node scripts/worktree.cjs own-deps` (run inside the worktree, then install) | 0, 2 in the main checkout |
| Run any heavy command through the queue | `node scripts/test-queue.cjs [--timeout <s>] -- <command...>` | the command's own, 124 gave up waiting |
| Ask another model to review a PR | `node scripts/review.cjs --pr <n> [--dir <wt>] [--engine <name>] [--max-wait <s>] [--separated "..."]` | 0 written, 2 usage, 3 no engine or usable verdict, 6 separation required (only with `review.blockCeiling` set) |
| Deliver the task | `node scripts/deliver.cjs --dir <wt> [--body <file>] [--title "..."] [--max-wait <s>] [--proof "..."]` | see the table below |
| Print the PR text the delivery would write | `node scripts/pr-body.cjs --dir <wt> [--no-engine]` | 0, 2 |
| Mark a defect-log entry FIXED, with its proof | `node scripts/defect-log.cjs promote <DEF-n> --proof "..."` | 0, 2 |
| Clear merged worktrees and branches | `node scripts/cleanup.cjs [--dry-run]` | 0 |

For a whole-repo sweep across all branch names, use [`stale-worktree-branch-pr-cleanup`](../stale-worktree-branch-pr-cleanup/SKILL.md).

## First run: setup before any work

If `.parallel-pr.json` is missing at the repo root, set up first. Question wording and the config schema are in `references/setup.md`.

1. Run `node scripts/detect.cjs`. It reports the forge, repo, base branch, test command, OS, CLI and engine sign-in state, and deploy hints. Show the findings in plain words. Check the selected CLI and repository prerequisites. [Forge setup](references/forges.md)
2. Generate the preview with `node scripts/config.cjs --recommended` using the detection result as described in [the setup reference](references/setup.md). Show 3–6 lines before asking.
   - Repository, base branch, and test command from the merged preview. If the preview has no test command, say "No test command configured. Merges will skip the local test suite."
   - Reviewer and helper order and quota ceilings for enabled external reviewers.
   - Review rule and the paths that require review. For the critical-path rule with an empty list, say "Required review: none, no critical paths set."
   - Concurrent test and review slots and the deploy mode.
   - Detected CLIs that will get the git guard.

   If the preview succeeds, ask **Use the recommended setup?** with **Yes, recommended (Recommended)** and **Adjust each setting** using the existing per-tool asking method below. If no engine qualifies, give the CLI message and offer **Adjust each setting**.

   On **Yes, recommended (Recommended)**, run `node scripts/config.cjs --recommended --write` with the same `--detect <file.json>` used for the preview. Validate with `node scripts/config.cjs --validate "<printed path>"` and report that path. Continue to step 5. On **Adjust each setting**, confirm or correct the findings and continue with the original interview.
3. **Round 1** (five or six questions): which engines review (Claude itself is one option); which engines help (suggest the same); when review is required (always, critical paths only, never); where the change goes live; whether to protect the base branch (give `https://github.com/<repo>/settings/branches`); how many chats at once on this machine; language and defect log.
4. **Round 2**, only what the answers need.
   - Claude: inform only. Reviewer is Sonnet at medium effort. Helpers use Sonnet for judgment, Haiku for search, Opus on the third try. Do not ask about quota.
   - Codex or Gemini: model, effort, quota caps (`maxWindowPct`, `maxWeekPct`) and whether the account is shared. If the CLI is missing, give the install link. Codex has no separate login command: run `codex` and pick a sign-in method.
   - Platform deploy uses the health URL. VPS deploy uses host, user, path, health URL and restart window, with SSH or Actions on GitHub. Test the connection once with a read-only command. Command deploy uses the command and the health URL.
   - Never ask for a password, key or token in the chat.
5. After the full interview, write `.parallel-pr.json` (example: `examples/parallel-pr.config.json`). Make sure `.gitignore` lists `node_modules` **without a trailing slash**, because inside a worktree it is a link, and `node_modules/` does not match a link.
   - On either path, **install the git guard for the detected tools**: `node scripts/config.cjs --install-guard --tools <comma-separated-installed-CLIs>` with the tools from step 1. Skip this step when none were detected. The installer preserves existing hooks. Point Codex users to `/hooks` to review and trust it.
   - On either path, show a one-screen summary, including the guard installation result, and let the person commit the config.

How to ask, per tool:

- **Claude Code:** `AskUserQuestion`, at most 4 questions per call, 2 to 4 options each, recommended option first.
- **Gemini CLI:** the `ask_user` tool, 1 to 4 questions per call, choice or multi-select.
- **Codex CLI:** a numbered list in plain text (its `request_user_input` tool is off in default mode).
- **Anything else:** a numbered list. The person answers like `1 2, 2 1`.

## The loop, for every task

1. `node scripts/worktree.cjs new <task-slug>` cuts branch `pr/<slug>` from the latest remote base into `worktreeDir`, links `linkDependencies`, and prints the path. Work only there. If the task adds, removes or upgrades a package, run `node scripts/worktree.cjs own-deps` in the worktree first and install there: the linked folder is shared by every worktree, and delivery refuses a branch that changes dependencies while the link is still in place.
2. Do the work. Commit **only the files you touched, by name**.
3. Leave the PR text to the delivery, or write it yourself (`--body <file>`): the person's words, a `Left out:` line, what changed, which test proves it. Without `--body` the delivery writes it from the diff (see "PR text, written by the delivery").
4. `node scripts/deliver.cjs --dir <worktree>`. It merges the latest base into the branch, runs the quick check and the tests, pushes, creates or updates the PR or MR, and runs the review when the change touches a review path. Under the merge lock it re-syncs, re-tests if the base moved or code changed, checks the gate and merges only the tested SHA. It then cleans up the worktree and checks deployment health.
5. Read the exit code and act:

| Code | Meaning | What to do |
| --- | --- | --- |
| 0 | Done (or merged with `DEPLOY-DEFERRED` outside the restart window) | Report merged, live, checked. If deferred, run the deploy inside the window. |
| 1 | Merged, but cleanup, deploy or health check failed | Do not revert blindly. Read `references/deploy.md`; fix forward or revert with a new PR. |
| 2 | Usage or config error, dirty worktree, nothing to deliver | Read the message; commit the files you touched, fix the flag or config. |
| 3 | Review missing or blocked | A BLOCK carries `OWNER-QUESTION: ...`: a decision for the project owner. Ask it, then change the code or run again. With `review.blockCeiling` set, a reached ceiling asks for `--separated`. |
| 4 | Gate refused, push refused or forge CLI failed | Read the printed reason for the refusal. |
| 5 | Merge conflict with base that automatic resolution could not settle (Mergiraf if installed, then the review engine; `sync.mergiraf`, `sync.engineResolve`) | Merge base in the worktree, resolve, commit, run again. The message says why the automatic try failed. A conflict resolved automatically changes the head, so the suite and the review run again before the merge. |
| 6 | Tests red | Find the cause. Never retry until green. |
| 7 | Merge lock busy past `--max-wait` (default 900 s), or another delivery of the same branch is already running (it stops at once and names the pid) | Run again later; start the next task meanwhile. |

When `docsDirectToBase` is true, `deliver.cjs` sends docs-only changes straight to the base branch and skips review.

Set `testCommand` to a command string or a list of commands. The queue runs all commands in one slot even if one fails, then lists failures together and prints the path to the full redacted log. The delivery record in `~/.parallel-pr/queue.jsonl` includes the branch and head (also when it stops before a PR exists), stage timings, reviewer engine and fix commit time when available, and counts of BLOCKs and distinct reviewed heads. A review record of an engine that failed or gave no verdict carries `engineError`: the last 300 characters of its error output, secrets redacted.

## Review in one pass

The reviewer fixes what it finds, runs the test of each fix and approves. It blocks only for a decision that belongs to the project owner (a money or pricing rule done a new way, deleting real data, data crossing a customer boundary without a clear rule), and then the report must carry an `OWNER-QUESTION: <one plain sentence>` line. A BLOCK without that line is not a verdict: the edits are dropped and the next engine reviews, with no waiting. A change that already has a report is reviewed again on the diff since the reviewed head only, without the base commits merged in since (they belong to other pull requests), and there is no limit on BLOCKs. When the repository's own commit or push hook rejects the reviewer's edits, the same engine gets the hook's output and fixes them in the same pass (`review.repairAttempts`, default 2), so a finished review is not thrown away over a missed list entry. For the old behaviour use `review.singlePass: false`; `review.blockCeiling: 2` brings back the two-BLOCK stop and `--separated`.

Review is required only when the diff touches `review.criticalPaths` (with `review.requiredFor: critical`). List the paths where a mistake costs money or trust: payments and billing, database migrations, authentication and permissions, and code that keeps one customer's data apart from another's.

## PR text, written by the delivery

Without `--body` (or with `--body auto`) the delivery writes the PR text. The mechanical part comes from git: commit subjects, files, functions touched, tests touched, whether a review path was touched, and cited pull requests of other repositories. The two lines that need judgment, `Why` and `Left out`, come from one short text-only engine call in review order (`prBody.useEngine`, on by default). An engine that fails passes the job to the next one at once; if none answers, the lines say so and delivery goes on. The diff is redacted before it is sent. A body you pass with `--body` is never changed.

## Light tests, whole suite once

Configure `focusedTests.command` (for example `node --test {tests}`, or `vitest related --run {files}`) and a push in the middle of the task runs only the tests linked to the changed files. `testPatterns` says where a file's tests live and `fullSuiteFor` lists the paths that always mean the whole suite (manifests, lockfiles, CI, hooks and test configuration are in the default list). Any doubt runs the whole suite: a changed file with no linked test, a deleted file, an unsafe file name, only documents changed. The whole suite then runs once on the final head, after review and before the merge lock, and the gate trusts only that run. Never `--no-verify`: the guard still denies it.

## Defect log

With `defectLogAuto: true`, delivering a change titled `fix: ...` writes an entry in `defectLog` with status `AWAITING-PROOF`. It becomes `FIXED` only with a proof: `deliver.cjs --proof "..."`, or later `node scripts/defect-log.cjs promote DEF-3 --proof "..."`. Off by default.

## Submodule pointers

List submodules in `submodules` (`[{ "path": "api", "repo": "owner/api" }]`). When the title, the body or a commit message cites `owner/api#12` (or `api#12`) and that pull request is merged and ahead of the pointer the branch holds, delivery moves the pointer to the merge commit, commits it and goes on. A pull request that is not merged yet leaves the pointer alone. GitHub only.

Use `--body -` to read the PR or MR description from stdin. Use `--squash` to request a squash merge and `--wait-for-checks` to wait for GitHub checks or the GitLab MR head pipeline. `--author-email` and the `vps-actions` deploy mode are GitHub-only. [Forge setup](references/forges.md)

## Non-negotiable rules

- Never `--no-verify`. Never merge by hand; the gate is the only way in.
- Never `git add -A` or `git add .`. Name each file you touched.
- One worktree per chat, outside the repo. Never edit, clean or reset the shared checkout.
- The full suite runs only through `test-queue.cjs`.
- A flaky test is a bug: find the cause, or delete the test with a written reason. No retry loops, no skips.
- The reviewer is never the author, and never the same session.
- A review verdict is valid for one head. After approval, only files under `reviews/` or files that came in from the base may change; anything else needs a new review.
- Never print, log or commit a secret. Never dump environment variables. Put this rule in every helper prompt.
- A step that waits (queue, review, merge lock, deploy window) does not stop the line: start the next task.

## Common mistakes

- **Running `deliver.cjs` from the main checkout.** It refuses to run on the base branch; run it with `--dir` set to the task worktree.
- **Editing in the shared folder "just this once".** The next chat then commits your half-done files. Make the worktree first.
- **`git add -A` in a worktree.** It sweeps in linked dependencies and other chats' edits to shared files. Add by name.
- **Calling a red suite "flaky" and running it again.** The second green hides a real race. Find the cause.
- **Pushing a small fix after the review approved.** The verdict belonged to the old head and the gate refuses. Ask for a new review.
- **Treating "merged" as "done".** Exit 0 means live and health-checked; exit 1 means merged but not verified; `DEPLOY-DEFERRED` means the deploy is still yours to run.
- **Using `node_modules/` in `.gitignore`.** The link in a worktree is not a directory to git; use `node_modules`.
- **Waiting in a loop for the queue or the merge lock.** Start the next task; the scripts already poll.
- **Resolving a conflict in the host's web editor.** Nobody tested that merge. Merge base into the branch in the worktree and let `deliver.cjs` re-run the tests.

## Where to read more

- `references/method.md`: the full method, each rule with the reason it exists.
- `references/guard.md`: shell guard rules, installation and per-rule switches.
- `references/setup.md`: setup questions, config schema, links.
- `references/reviewers.md`: Claude, Codex and Gemini as reviewer and helper, quota file, environment hooks.
- `references/deploy.md`: what happens after the merge, health check, restart window.

Tools and docs: [GitHub CLI](https://cli.github.com/), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://geminicli.com/docs/), [Agent Skills format](https://agentskills.io).

## Which guard runs where

| Hook | CLI | What it checks |
| --- | --- | --- |
| `git-guard` | Claude Code, Codex, Gemini | Shell Git commands and direct PR merges in configured repositories. |
| `engine-guard`, `model-router` | Claude Code only | They police Claude's own subagent tool, which only Claude Code provides. |
