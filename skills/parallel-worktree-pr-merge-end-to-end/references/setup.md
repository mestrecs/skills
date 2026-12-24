# First-run setup

Run this setup when `.parallel-pr.json` is missing at the repo root. Existing projects can use the guard installation step directly. Never ask for a password, key or token in the chat, and never open `.env`.

## Step 0: detect

`node scripts/detect.cjs` prints JSON:

```
{ forge, repo, baseBranch, testCommand, os,
  gh or glab: { installed, authed, error? },
  engines: { claude, codex, gemini: { installed, authed } },
  mergiraf: { installed },
  deployHints: [ ... ] }
```

Show the selected forge, repository and login status. If its CLI is missing or logged out, show the diagnostic with its install link and login command. The GitLab detection result also includes the host. [Forge setup](forges.md)

## Step 1: Choose the setup

Capture the detection JSON from Step 0 in an OS temp file. Run `node scripts/config.cjs --recommended --detect <file.json>` for a read-only preview. Running `node scripts/config.cjs --recommended` without a file runs detection again.

Claude qualifies when installed and its sign-in status is true or unknown. Other engines must be installed and signed in. If no engine qualifies, show the CLI message and offer **Adjust each setting**. If detection and the saved config lack a repository path, use the full interview to supply it.

Show 3–6 lines from the preview and the detection result before asking. The preview shows the config that accepting will save, including retained settings and schema defaults for any remaining gaps.

- Forge, repository, base branch, and test command from the merged preview. If the preview has no test command, say "No test command configured. Merges will skip the local test suite."
- Reviewer and helper order and quota ceilings for enabled external reviewers.
- Review rule and the paths that require review. For the critical-path rule with an empty list, say "Required review: none, no critical paths set."
- Concurrent test and review slots and the deploy mode.
- Installed CLIs that will get the git guard.

If the preview succeeds, ask **Use the recommended setup?** using the existing per-tool method below. Show these two options in order.

1. **Yes, recommended (Recommended)**
2. **Adjust each setting**

On **Yes, recommended (Recommended)**, run `node scripts/config.cjs --recommended --write` with the same `--detect <file.json>` used for the preview. Validate with `node scripts/config.cjs --validate "<printed path>"` and report that path. Then install the git guard as described in **Finish**, show the one-screen summary from the saved settings, and ask the person to commit the config.

If they choose **Adjust each setting**, confirm or correct the detection findings and ask the original rounds below.

## Round 1 (ask together)

1. **Who reviews** critical changes? Options: Codex, Gemini, Claude (a fresh session). Multi-select, in order of preference. Recommend an engine different from the one that usually writes the code.
2. **Who helps** (side agents for search and bounded fixes)? Suggest the same list as the reviewers.
3. **When is review required?** `critical` (recommended: only the paths you list), `always`, or `never`.
4. **Where does it go live?** A hosting platform that deploys itself, your own server over SSH, a local command, or nowhere (library, docs). GitHub also supports `vps-actions`.
5. **Protect the base branch?** Recommended yes. Changing branch protection is the person's decision. [GitHub branch protection](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [GitLab protected branches](https://docs.gitlab.com/user/project/repository/branches/protected/)
6. **How many chats at once on this machine?** Sets `parallel.suiteSlots` (suggest 2 for a laptop, 3 or 4 for a workstation with 32 GB or more).
7. **Language and defect log.** Language of PR text and reviews; path of the defect log (default `docs/DEFECTS.md`).

If review is required for critical paths, also ask for the glob list (migrations, auth, payments, public entry points, build and CI config).

## Round 2 (only what the answers need)

- **Claude as reviewer or helper:** inform, do not ask. Reviewer: Sonnet, medium effort. Helpers: Haiku for search and reading, Sonnet for judgment, Opus only on the third attempt. No quota question: Claude Code manages its own limits.
- **Codex:** model (mark the latest as recommended), effort (low, medium or high; recommend medium), `maxWindowPct` (default 90) and `maxWeekPct` (default 80) of quota this skill may use, and whether the account is shared with other people or systems (`sharedAccount`). If the CLI is missing, point to the [Codex CLI page](https://developers.openai.com/codex/cli); sign-in happens by running `codex` and choosing a sign-in method.
- **Gemini:** model (recommend the latest), the same two caps, and shared account yes or no. If missing, see the [Gemini CLI docs](https://geminicli.com/docs/); install is `npm install -g @google/gemini-cli`, and sign-in is explained on its authentication page. Since 18 June 2026 consumer Google sign-in moved to the Antigravity CLI, so ask how the person authenticates (API key or enterprise) before counting Gemini as available.
- **Platform deploy:** the health URL.
- **VPS:** host, user, path, SSH or GitHub Actions (GitHub only), health URL, restart window (for example `03:00-05:30`) and timezone. Test the connection once with a read-only command such as `echo ok`, using the person's existing key setup. Never ask for a password in the chat.
- **Command deploy:** which command, and the health URL.

## Finish

1. Write `.parallel-pr.json` at the repo root and validate it with `node scripts/config.cjs --validate <repo-root>/.parallel-pr.json`.
2. **Install the git guard for the detected tools.** Use `node scripts/config.cjs --install-guard --tools <comma-separated-installed-CLIs>`. Include each Claude, Codex and Gemini CLI whose detection result has `installed: true`, regardless of reviewer selection. Skip when none were detected. The installer merges the project hooks and preserves unrelated settings. Codex users review and trust the hook in `/hooks`. See [Git guard](guard.md).
3. Show the engines, review rule, deploy mode, slots and guard installation result in one screen. Ask the person to commit `.parallel-pr.json`.
4. **Install Mergiraf.** When `mergiraf.installed` is false, tell the person in one line, without asking: "Installing Mergiraf (free, open source, about 7 MB) so deliveries settle most merge conflicts themselves in under a second." Then run `node scripts/mergiraf-install.cjs`: it downloads the official release for this machine, checks its pinned SHA-256 and puts it in `~/.parallel-pr/bin`, which the delivery looks in first (nothing on the PATH or in git config changes). Show its one-line result. Exit 2 means no build for this machine and is fine: conflicts then go to the review engine. If the person says no, set `sync.mergiraf` to `false`.

## How to ask, per tool

| Tool | Method |
| --- | --- |
| Claude Code | `AskUserQuestion`: at most 4 questions per call, 2 to 4 options each, recommended option first. Split Round 1 into two calls. |
| Gemini CLI | [`ask_user`](https://geminicli.com/docs/tools/ask-user/): 1 to 4 questions per call; choice, multi-select or free text. |
| Codex CLI | A numbered list in plain text. Its `request_user_input` tool is off in default mode. |
| Other | A numbered list; the person answers like `1 2, 2 1` (question 1 option 2, question 2 option 1). |

## Config schema (`.parallel-pr.json`)

| Field | Meaning |
| --- | --- |
| `version` | Always 1. |
| `forge` | `github` or `gitlab`. Omit to infer from `origin`, with GitHub as the fallback. |
| `repo` | `owner/name` on GitHub or the full project path on GitLab, such as `group/subgroup/name`. |
| `baseBranch` | Target branch of pull requests (merge requests on GitLab). |
| `docsDirectToBase` | Docs and notes skip the PR and review (pushed straight to the base). |
| `worktreeDir` | Where worktrees live; `<repo>` expands to the repo name. |
| `linkDependencies` | Folders linked into each worktree (junction or symlink). List them in `.gitignore` without a trailing slash (`node_modules`, not `node_modules/`). |
| `testCommand` | The full suite as one command string, a list of command strings, or null. Delivery runs every listed command within one queue slot and prints all command failures together with the full log path under `~/.parallel-pr/suite-logs/`. |
| `quickCheckCommand` | A fast check before the suite and push, or null. It runs again on the head the reviewer left (when the review added commits), before the suite and the push. |
| `bodyCheck` | A check of the PR text before the quick check and the suite, or null. It gets the `mergeGate` environment (no `DELIVER_PR` yet) plus `DELIVER_BODY_FILE`, a file with the text that the command may rewrite, and `DELIVER_TITLE`. A non-zero exit stops the delivery (exit 4) before any test runs; the PR opens with the text as the check left it. |
| `guard.rules` | `basePush`, `noVerify`, `manualPrMerge`, `mainCheckout` and `sharedDependencies`. All default to `true`. Set any one to `false` to disable it. See [Git guard](guard.md). |
| `parallel.suiteSlots` | Suites at once on this machine. `stuckSuiteMinutes`: a slot older than this is stale. `minFreeMemoryGB`: do not start below this. |
| `review.requiredFor` | `always`, `critical` or `never`. |
| `review.criticalPaths` | Globs that trigger review. Put the paths where a mistake costs money or trust: payments, migrations, authentication, customer isolation. |
| `review.requiredCheck` | A project command asked when `criticalPaths` say no review, or null. Exit 0 means no review; anything else asks for one. It gets the `mergeGate` environment. Use it when your merge gate also reads the diff, so both follow one rule and a delivery is not refused after the suite. |
| `review.singlePass` | Default `true`: the reviewer fixes and approves, and a BLOCK needs an `OWNER-QUESTION:` line. `false` restores the old rounds. |
| `review.blockCeiling` | Default `0` (no ceiling). A positive number stops after that many blocked heads until `--separated` is given. |
| `review.repairAttempts` | Default `2`. When the repository's commit or push hook rejects the reviewer's edits, the engine that reviewed gets the hook's output and fixes its edits, up to this many times, before the review stops. `0` turns it off. |
| `sync.mergiraf`, `sync.engineResolve` | Both default `true`. A conflict with the base during a delivery is first retried with [Mergiraf](https://mergiraf.org) (only if the `mergiraf` binary is installed), then handed to the review engine, outside the merge lock. Either way the head changes, so the whole suite and the review gate run again before the merge; a failure aborts the merge and stops with exit 5. `false` turns that step off. |
| `focusedTests` | Null (off), or `{ command, testPatterns, fullSuiteFor }`. `command` holds `{tests}` or `{files}`. |
| `submodules` | `[{ path, repo, followBase? }]`: delivery moves the pointer when the delivery text cites a merged `repo#n`. With `followBase: "main"`, it moves to the head of that branch when the head contains the merge commit, so the pointer never lands on a commit older than the branch already has. |
| `prBody.useEngine` | Default `true`: one short engine call writes the Why and Left out lines of the PR text. |
| `defectLogAuto` | Default `false`: delivery writes the defect-log entry of a `fix:` change, AWAITING-PROOF until a proof is given. |
| `review.engines` | Order; the next is used when the previous is unavailable or at quota. |
| `review.claude / codex / gemini` | Model and effort; quota caps and `sharedAccount` for Codex and Gemini only. |
| `review.maxParallel` | Reviews at once. |
| `helpers` | Engines and models for side agents. |
| `deploy.mode` | `none`, `platform`, `vps-ssh`, `command` or GitHub-only `vps-actions`. See [deploy fields](deploy.md). |
| `timezone`, `language`, `defectLog` | As named. |

The file is plain JSON with no comments; see `examples/parallel-pr.config.json`.

Skill format background: [Agent Skills](https://agentskills.io).
