# Verdict Format, Head Validity, and Safe Fixes

Every review produces a machine-checkable markdown verdict file that stays compatible with `parallel-worktree-pr-merge-end-to-end`.

## File path

- **PR mode (`--pr <n>`):** `reviews/REVIEW-PR<n>.md`
- **Local branch mode (`--base <ref>`):** `reviews/REVIEW-<branch-slug>.md` (for example `reviews/REVIEW-feat-auth.md`, or `reviews/REVIEW-HEAD.md` if detached)

## Exact header contract

Line 1 and Line 2 must match this format:

```markdown
VERDICT: APPROVE
REVIEWED-HEAD: 0123456789abcdef0123456789abcdef01234567
REVIEWER-FIX: none

## Findings
- None blocking.

## Checked
- Verified callers in src/billing.js and ran tests/billing.test.cjs (12/12 passed).
```

- Line 1: `VERDICT: APPROVE` or `VERDICT: BLOCK`. If the reviewer outputs multiple `VERDICT:` lines and any of them is `BLOCK`, `BLOCK` wins.
- Line 2: `REVIEWED-HEAD: <sha>` — the commit SHA **after** any fixes committed by the reviewer during the review.
- Line 3 records `REVIEWER-FIX: <sha> <files> files, +<added>/-<removed> lines` when a fix was committed, or `REVIEWER-FIX: none`. Older verdicts with only the first two header lines are valid.
- Followed by findings with stable IDs (such as `F1`), severity (`P0` through `P3`), `file:line`, and evidence. Include checks, fixes applied, and what could not be proved.

## Findings across rounds

- **First round.** Check each new or changed path for duplicate effects, interruption before and after writes or sends, concurrent execution, cross-tenant or cross-group access, and optional or scheduled behavior behind a flag that defaults to off. List every finding in the same report.
- **Later rounds.** Keep the original IDs. Carry forward each finding with `RESOLVED`, `PARTIAL`, or `OPEN` and evidence. Use the diff from the prior `REVIEWED-HEAD` to the current head. Fix regressions and new P0/P1 defects introduced by the diff can block. A newly discovered issue outside the diff needs P0/P1 severity and a reproducing test or concrete steps with observed results to block. Record the other newly discovered issues outside the diff as `P2-NEW`.
- **One pass (default).** A reviewer BLOCK needs a line `OWNER-QUESTION: <one sentence>` in the report. Without it the runner discards the reviewer edits and tries the next engine. `FIX-BUDGET` BLOCKs written by the runner are exempt. Set `review.singlePass: false` to accept any BLOCK.
- **BLOCK ceiling (off by default).** With `review.blockCeiling` set to a positive number, the runner counts distinct blocked heads in the committed history of this report path. Overwriting a report preserves the earlier round in Git. Rewording a report for the same head does not add a block. To run another review, separate the blocking behavior into another PR or put it behind a flag that defaults to off. Pass `--separated "<what left the change>"` so the reviewer can verify the change in the diff. Uncommitted reports, including `--no-commit` output, do not count.

## One-head validity rule

A verdict applies **only** to `REVIEWED-HEAD` (plus files under `reviews/` or changes merged in from the base branch). Any subsequent author commit on code or tests invalidates the approval and requires a fresh review.

## Fix commits and safety checks

The reviewer starts in a temporary Git worktree at the author's head and leaves its fixes uncommitted. The runner records the author's existing untracked paths before review.

1. **Safety checks.** The runner rejects forbidden paths (`.git/`, `.github/`, `.githooks/`, `.claude/`, `.codex/`, and `.env` files), deletions and renames. It scans edits, including new files, and the verdict for secret patterns and secret environment values. A secret match exits with code `1`.
2. **Fix budget.** The runner checks tracked and new files against `review.maxFixFiles` (default 5) and `review.maxFixLines` (default 80 added plus removed lines). A replacement counts as an addition and a removal. It rejects binary changes whose lines Git cannot count. Tests under `test/`, `tests/`, `__tests__/`, `spec/` or `specs/` and names matching `test_*`, `*.test.*`, `*.spec.*`, `*_test.*` or `*_spec.*` allow additions only.
3. **Dependencies.** The reviewer cannot add a `package.json` or change its dependency declarations. Changes to lockfiles and dependency lists in any folder also exceed the budget: npm, Yarn, pnpm, Bun and Deno locks; `requirements*.txt`, Pipfile, Poetry, uv and PDM locks; `go.mod` and `go.sum`; `Cargo.lock`, `Gemfile.lock`, `composer.lock`, `mix.lock`, `pubspec.lock`, `Podfile.lock`, NuGet `packages.lock.json`, `gradle.lockfile` and `flake.lock`.
4. **Over budget.** The runner writes a `BLOCK` verdict with a `FIX-BUDGET` finding alongside the reviewer's findings. Only the verdict is committed unless `--no-commit` is set. Discarding the temporary worktree leaves the author's files, including existing untracked files, intact. The author handles the findings in the next round.
5. **Within budget.** The runner commits the measured fixes with normal Git hooks, commits the verdict against the resulting head, and fast-forwards the author's worktree if Git can apply the result safely. With `--no-commit`, allowed fixes stay uncommitted and the verdict is `BLOCK` when there are fixes. Pushing stays with the caller or delivery pipeline.
