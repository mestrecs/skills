---
name: cross-model-code-review-codex-gemini-claude
description: Reviews pull requests or local branch diffs using a model different from the author (Codex CLI, Gemini CLI / Antigravity CLI, or a fresh Claude session) chosen per chat, with strict quota-ceiling fallback, concurrency limits, safe fix commits, and single-commit verdicts. Use when asked to review a PR or branch with another model, switch reviewer engine per chat ("use codex reviewer", "use gemini reviewer", "use claude reviewer"), enforce cross-model code review, or configure review fallback and quota caps.
license: MIT
compatibility: Needs Node.js 20 or newer, git, and at least one review CLI (codex, gemini, agy, or claude). For --pr, use a signed-in GitHub CLI (gh) or GitLab CLI (glab). Scripts have zero npm dependencies and run on Windows, macOS, and Linux.
---

# Cross-Model Code Review (Codex, Gemini, Claude)

Review a pull request (merge request on GitLab) with `--pr <n>` or a local branch diff with `--base <ref>`. A different model reads the code and callers directly, may fix clear defects within a fix budget enforced by review.cjs, and writes a verdict valid for one head commit.

- **Per-chat reviewer choice:** stored in `~/.engine-switch/chats/<session-id>.json` under role `reviewer`.
- **Strict ordered fallback:** moves to the next engine **only** when the current one is missing, logged out, or proven at its quota ceiling — **never** because it is slow.
- **Concurrency cap:** limits concurrent reviews per engine (default `3`) via machine-wide slot locks so a shared account is not drained.
- **Compatible verdict format:** writes `reviews/REVIEW-PR<n>.md` with `VERDICT: APPROVE|BLOCK` on line 1 and `REVIEWED-HEAD: <sha>` on line 2, matching `parallel-worktree-pr-merge-end-to-end`.
- **Review rounds:** the first pass checks all five failure cases and reports every finding. The review is one pass: the reviewer fixes what it can (within the fix budget) and approves, and it blocks only for a decision that belongs to the project owner, with an `OWNER-QUESTION:` line. Follow-ups use the diff from the last reviewed head. There is no limit on BLOCKs unless `review.blockCeiling` is set.

## When to use

Use this skill when:
- You want an independent code review from Codex, Gemini / Antigravity (`agy`), or a fresh Claude session (`claude -p`).
- You say `"use codex reviewer"`, `"use gemini reviewer"`, `"use claude reviewer"`, or `"reconfigure"`.
- You want automatic fallback when an engine hits its quota ceiling, without falling back merely for slow runs.

`scripts/` below refers to this skill's directory (for example `~/.claude/skills/cross-model-code-review-codex-gemini-claude/scripts/`). Always invoke scripts as `node <skill-dir>/scripts/<name>.cjs`.

## First-run setup

On first use or when the user asks to reconfigure, run the setup interview before running a review. Full questions, defaults, and schema are in `references/setup.md`.

1. Run `node scripts/detect.cjs` (read-only). Show the engine CLIs, the forge CLI (`gh` or `glab`), their versions, and sign-in state. Give official install and sign-in links for missing tools. Credentials stay with the CLIs.
2. Generate the preview with `node scripts/config.cjs --recommended` using the detection result as described in [the setup reference](references/setup.md). Show 3–6 lines before asking.
   - Enabled engines, chosen Gemini CLI if enabled, and the default reviewer and review order.
   - Short-window and weekly quota ceilings and whether the mid-run watchdog is on.
   - Concurrent reviews per engine and the review timeout.
   - Forge CLI sign-in status if the user needs pull request or merge request reviews.
   - New-chat mode and any configured guard exceptions.

   If the preview succeeds, ask **Use the recommended setup?** with **Yes, recommended (Recommended)** and **Adjust each setting** using the existing per-tool asking method in the setup reference. If no engine qualifies, give the CLI message and offer **Adjust each setting**.

   On **Yes, recommended (Recommended)**, run `node scripts/config.cjs --recommended --write` with the same `--detect <file.json>` used for the preview. Validate with `node scripts/config.cjs --validate "<printed path>"` and report that path. Continue to step 4. On **Adjust each setting**, confirm or correct the findings and continue with the original interview.
3. Ask Round 1 and Round 2 questions: available engines, default reviewer (`codex` recommended) and new-chat mode, ordered chain (recommend Codex first, Gemini second, Claude Sonnet last), ceiling thresholds and mid-run watchdog, max concurrent reviews per engine (default `3`), shared-account share %, and guard-hook settings if used.
4. After the full interview, save and validate the answers as described in the setup reference. On either path, print a one-screen summary and check the guard hook if Claude Code subagent enforcement is enabled.

Optional Codex account rotation uses `codex.accounts` in the user config. Sign in to each separate Codex home yourself using the commands in `references/setup.md`. The skill never signs in or handles credentials.

Use only accounts you are allowed to use, and follow your provider's terms of use. Rotation spreads work across your own seats; it is not a way around a provider's limits on a single account.

## Per-chat reviewer switch

When the user says:
- `"use codex reviewer"` -> `node scripts/engine-switch.cjs --chat <session-id> reviewer codex "user request"`
- `"use gemini reviewer"` -> `node scripts/engine-switch.cjs --chat <session-id> reviewer gemini "user request"`
- `"use claude reviewer"` -> `node scripts/engine-switch.cjs --chat <session-id> reviewer claude "user request"`

Reply in one line with what the script printed. Inspect the current key with:

```bash
node scripts/engine-switch.cjs --chat <session-id>
```

Without a chat key file, `review.cjs` uses `defaults.reviewer` from `~/.engine-switch/config.json` (default `codex`).

## Running a review

```bash
# Review a GitHub pull request or GitLab merge request in its worktree
node scripts/review.cjs --pr 42 --dir ../my-app-wt/feat --chat <session-id>

# Review a local branch diff against origin/main
node scripts/review.cjs --base origin/main --dir ../my-app-wt/feat --chat <session-id>

# Force a single engine (skips fallback chain)
node scripts/review.cjs --pr 42 --dir ../my-app-wt/feat --engine gemini

# Continue after separating the blocking part
node scripts/review.cjs --pr 42 --dir ../my-app-wt/feat --separated "Moved the scheduled job to its own PR"
```

Exit codes:
- `0`: Verdict file written (and fixes/verdict committed unless `--no-commit`). Read line 1 (`VERDICT: APPROVE` or `VERDICT: BLOCK`).
- `3`: No engine available — every engine in the chain is missing, logged out, or proven at its quota ceiling.
- `6`: Only with `review.blockCeiling` set: that many distinct reviewed heads received BLOCK. Separate the blocking part into another PR or behind a flag that defaults to off, then pass `--separated "<what left the change>"`.
- `1`: Error — invalid arguments, Git or forge CLI failure, timeout, engine error unrelated to quota/auth, secret detected in diff, or malformed verdict.

## Review rounds

1. **First review.** Check for duplicate effects, interruption before and after saves or sends, concurrent runs, tenant isolation, and optional or scheduled behavior that should default to off. List all findings with IDs, severity and evidence.
2. **Follow-ups.** Mark each prior finding `RESOLVED`, `PARTIAL`, or `OPEN` with evidence. Review the diff from the last reviewed head. A fix regression or new P0/P1 in the diff can block. A new issue outside that diff can block only if it is a P0/P1 reproduced with a test or concrete steps and observed results. Record other new issues outside the diff as `P2-NEW`, which cannot block on its own.
3. **One pass.** Fix every defect you find, within the fix budget, run the test of each fix, and approve. Block only when the right answer needs the project owner: a money or pricing rule done a new way, deleting real data, or data crossing a customer boundary without a clear rule. A BLOCK carries one line, `OWNER-QUESTION: <the question in one plain sentence>`. The runner refuses a BLOCK without it: the reviewer edits are dropped (they live in a disposable worktree) and the next engine in the chain reviews, with no waiting. A BLOCK made by the runner itself for an over-budget fix (`FIX-BUDGET`) is not affected. `review.singlePass: false` brings back the older behaviour, and `review.blockCeiling: 2` brings back the two-BLOCK stop with `--separated`.

## Fallback and Claude reviewer rules

- **Engine order:** Starts with the chat's `reviewer` preference (or `defaults.reviewer`), then continues through `review.order` (`["codex", "gemini", "claude"]` by default). Choosing `claude` goes straight to Claude.
- **When fallback triggers:** Only on `missing` binary, `logged-out` state, or proven `ceiling` (`quota-<engine>.json` over threshold, watchdog mid-run stop, or CLI rate-limit/quota error matching `/rate.?limit|quota|429|usage limit/i`). **Never** fall back on timeout or non-quota failure.
- **Codex account rotation:** Retries quota failures on the next eligible account while the review worktree is clean. The engine-level ceiling marker is written only when every configured account is at ceiling.
- **Claude reviewer:** Runs a fresh `claude -p --model sonnet --effort medium` session — never the chat that wrote the change.
- **Guard hook compatibility:** When the `engine-guard.cjs` `PreToolUse` hook from `codex-gemini-subagents-for-claude-code` is installed, `review.cjs` leaves verified ceiling markers in `~/.engine-switch/ceilings/<engine>.json` whenever an engine hits ceiling. A Claude reviewer subagent spawned via the `Agent` tool only passes with `CLAUDE-ONLY: ceiling` after the preceding engines in the chain are proven at ceiling.

## Non-negotiable rules

- Never review in the conversation that authored the code.
- Read the actual code, diff, and callers — never trust the PR description alone.
- Reviewer fixes must be committed safely (never `--no-verify`, never `git add -A`, never `git push`, never touch `.git`, `.github`, `.githooks`, `.claude`, or `.codex`).
- Never print, log, or commit secrets, tokens, passwords, or `.env` contents.
- A verdict is valid for one head commit (`REVIEWED-HEAD`). Any later code commit invalidates it.

## References

- `references/engines.md`: Engine CLI invocations, sandboxes, Windows worktrees, quota contract, and concurrency slots.
- `references/verdict.md`: Verdict file format, head-commit validity, fix commits, and secret checks.
- `references/setup.md`: First-run setup interview, detection, config schema, and hook check.
