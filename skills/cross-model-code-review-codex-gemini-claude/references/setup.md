# First-Run Setup

Run this interview on first use of this skill or when the user asks to reconfigure. In the full interview, reuse answers in the shared config and ask for the settings introduced by this skill. Never ask for a password, API key, or token in chat, and never open `.env`.

## Step 0: Detect installed tools

Run:

```bash
node scripts/detect.cjs
```

It prints OS, Node version, config and hook status, the detected forge and project, and version and sign-in status for the selected forge CLI and review engines. An engine's settings folder indicates prior setup.

If a selected CLI is missing or not signed in, show its official link and command:
- **Codex CLI**: [Codex CLI docs](https://developers.openai.com/codex/cli) (run `codex` and pick a sign-in method)
- **Gemini CLI**: [Gemini CLI docs](https://geminicli.com/docs/), install with `npm install -g @google/gemini-cli` (API-key and enterprise accounts since 18 June 2026; consumer Google sign-ins use the Antigravity CLI `agy`)
- **Claude Code**: [Claude Code docs](https://docs.claude.com/en/docs/claude-code)
- **GitHub CLI (`gh`)**: [GitHub CLI](https://cli.github.com/), sign in with `gh auth login` (only needed for `--pr <n>`)
- **GitLab CLI (`glab`)** sign in with `glab auth login --hostname <origin-host>` for `--pr <n>` on GitLab. [GitLab CLI](https://gitlab.com/gitlab-org/cli)

`--pr <n>` reviews a pull request (merge request on GitLab). This uses `origin` to select GitHub, GitLab.com or a self-managed host authenticated in `glab`, with GitHub as the fallback. Set `{ "forge": "gitlab" }` or `{ "forge": "github" }` in the project's `.engine-switch.json` to override detection. GitLab uses the full `group/subgroup/project` path from `origin`, or from `--repo` when supplied. The host comes from `origin` and the login comes from `glab`.

GitLab metadata comes from `glab api projects/<encoded-project>/merge_requests/<iid> --hostname <origin-host> --method GET`, using the `glab` 1.58.0 CLI contract. The review diff comes from the local checkout after confirming its SHA matches the MR. [GitLab API CLI help](https://docs.gitlab.com/cli/api/) · [GitLab merge requests API](https://docs.gitlab.com/api/merge_requests/)

## Step 1: Choose the setup

Capture the detection JSON from Step 0 in an OS temp file. Run `node scripts/config.cjs --recommended --detect <file.json>` for a read-only preview. Running `node scripts/config.cjs --recommended` without a file runs detection again.

Claude qualifies when installed and its sign-in status is true or unknown. Other engines must be installed and signed in. If no engine qualifies, show the CLI message and offer **Adjust each setting**. Prefer the default `gemini` CLI and use `agy` when it is the only signed-in Gemini CLI.

Show 3–6 lines from the preview and the detection result before asking. The preview includes retained settings and schema defaults. It also shows the detected forge for this project. A global recommended write saves the engine settings and leaves forge detection active for each project.

- Enabled engines, chosen Gemini CLI if enabled, and the default reviewer and review order.
- Short-window and weekly quota ceilings and whether the mid-run watchdog is on.
- Concurrent reviews per engine and the review timeout.
- Forge CLI sign-in status if the user needs pull request or merge request reviews.
- New-chat mode and any configured guard exceptions.

If the preview succeeds, ask **Use the recommended setup?** using the existing per-tool method below. Show these two options in order.

1. **Yes, recommended (Recommended)**
2. **Adjust each setting**

On **Yes, recommended (Recommended)**, run `node scripts/config.cjs --recommended --write` with the same `--detect <file.json>` used for the preview. Validate with `node scripts/config.cjs --validate "<printed path>"` and report that path. Use the validated settings for the one-screen summary and follow the applicable agent and hook steps below. Verify an existing hook in place and provide registration instructions only when it is missing.

If they choose **Adjust each setting**, confirm or correct the detection findings and ask the original rounds below.

## How to ask

| Environment | Method |
| --- | --- |
| Claude Code | `AskUserQuestion`: max 4 questions per call, 2–4 options each, recommended option first with `(Recommended)`. Split Round 1 across two calls. |
| Gemini CLI | `ask_user`: 1–4 questions per call. |
| Codex CLI / other | A numbered list with lettered options and `(Recommended)` marked, e.g. user replies `1a 2b 3 other: 70`. |

Always show the default value that will be used if the user skips a question, and explain briefly why it is recommended.

## Round 1 (engines, order, thresholds, concurrency)

1. **Which engines are available and signed in (`engines`)?** Multi-select from `codex`, `gemini` (or `agy`), `claude`. Recommend enabling every engine you have signed in so cross-model review and fallback work. Default: `["codex", "gemini", "claude"]`.
2. **Default reviewer and new-chat mode (`defaults.reviewer`, `defaults.helper`, `newChatsMode`)?**
   - Default reviewer: `codex` (Recommended when you author in Claude so reviews use a different vendor), `gemini`, or `claude`.
   - New chats mode: `opt-in` (Recommended — keeps existing/new chats on Claude helpers unless switched per chat; `defaults.helper: "claude"`) or `all-chats` (sets `defaults.helper` to `codex` or `gemini`).
3. **Ordered fallback chain (`review.order` and `fallback`)?**
   - Default: `["codex", "gemini", "claude"]` (Recommended: Codex first, Gemini second, Claude Sonnet last). Must not be empty.
   - `fallback` (helper fallback chain): default `["codex", "claude"]`.
4. **When to switch (`switchOn.mode`, `maxWindowPct`, `maxWeekPct`)?**
   - `percent-or-error` (Recommended): switch when `quota-<engine>.json` meets or exceeds `maxWindowPct` (default `90`) or `maxWeekPct` (default `80`), OR on a CLI quota/rate-limit error. Ask for both percentages separately (0 to 100).
   - `error-only`: switch only when the CLI returns a real quota/rate-limit error.
5. **Watchdog & ceiling proof lifetime (`stopMidRun`, `ceilingValidMinutes`)?**
   - `stopMidRun`: `true` (Recommended — stops a running review mid-way if the quota file crosses the ceiling so it can fall back) or `false`.
   - `ceilingValidMinutes`: `30` (Recommended) or custom positive number.
6. **Max concurrent reviews per engine (`review.maxConcurrent`)?**
   - `3` (Recommended — caps simultaneous reviews per engine so a shared account is not drained), `2`, or `1`.
7. **Review timeout and audit location (`review.timeoutMinutes` and `review.auditLog`)?**
   - Timeout: `60` minutes by default, or choose a positive duration up to 35,791 minutes.
   - Audit log: `~/.engine-switch/review-history.jsonl` or a custom path.
   - Optionally set `review.<engine>.maxConcurrent` for individual engines.
8. **Guard hook exceptions & audit log (`guard.allowAgents`, `guard.toolExceptions`, `guard.auditLog`)?** (Only needed if using the `PreToolUse` guard hook in Claude Code)
   - `allowAgents`: default `[]`.
   - `toolExceptions`: default `[]` — a connector that exists only in Claude Code on this machine, found by setup (e.g., `my-db`, `browser`).
   - `auditLog`: default `"~/.engine-switch/claude-exceptions.jsonl"`.

## Round 2 (per-engine details, only for selected engines)

- **Codex (`codex`)**:
  - Model: `<latest>` (CLI default, recommended), or custom model string.
  - Effort: `medium` (Recommended — balances depth and quota cost), `low`, or `high`.
  - Max concurrent helpers (`codex.maxConcurrent`): `2` (Recommended) or `1`.
  - Shared account (`sharedAccount`): `false` (Recommended) or `true`. If `true`, ask their own `sharePct` (`1–100`, e.g., `50`).
  - **Optional: Do you have more than one Codex login you are entitled to use (for example, separate seats in your team's workspace)?** Default: **No**. If yes, collect a unique short name and a separate absolute Codex home folder for each login, in the order they should be tried. Save them as `codex.accounts` in the user config. Print the [official Codex sign-in command](https://developers.openai.com/codex/cli/reference#codex-login) for each folder, substituting the actual path and quoting it for the user's shell. The user runs each command and signs in themselves. The skill never signs in or handles credentials.
    - Bash and similar shells: `CODEX_HOME='/absolute/path/to/codex-seat' codex login`
    - PowerShell, in a separate terminal: `$env:CODEX_HOME = 'C:\absolute\path\to\codex-seat'; codex login`

    Use only accounts you are allowed to use, and follow your provider's terms of use. Rotation spreads work across your own seats; it is not a way around a provider's limits on a single account.

- **Gemini (`gemini`)**:
  - CLI binary (`cli`): `gemini` (Recommended for API-key/enterprise) or `agy` (consumer Google sign-in via Antigravity CLI).
  - Model: `<latest>` (CLI default, recommended), or a model name supported by the selected CLI.
  - Effort for `agy` only: CLI default or a supported level.
  - Max concurrent helpers (`gemini.maxConcurrent`): `1` (Recommended).
  - Shared account (`sharedAccount`): `false` (Recommended) or `true` (with `sharePct` `1–100`).
- **Claude (`claude`)**:
  - Model: `sonnet` (Recommended for fresh `claude -p` reviews), `opus`, or custom model string.
  - Effort: `medium` (Recommended), `low`, or `high`.
  - No quota percentages asked: Claude Code manages its own limits.

## Finish: write config, validate, and verify hook

1. After the full interview, merge the answers into the shared config, retaining other skills' settings. Use `node scripts/config.cjs --write <json>` to save it and `node scripts/config.cjs --validate "<printed path>"` to validate it. Example: `examples/engine-switch.config.json`.
2. Show a one-screen summary of enabled engines, default reviewer, fallback chain, quota thresholds, and max concurrent reviews.
3. If the user also uses the `PreToolUse` guard hook in Claude Code (`codex-gemini-subagents-for-claude-code`), print the `settings.json` snippet (`matcher: "Agent|Task|Workflow|Bash|PowerShell|Monitor"`, command `node "<subagents-skill-dir>/scripts/hooks/engine-guard.cjs"`) and verify it exits `0` on sample JSON stdin.

## Config schema (`~/.engine-switch/config.json`)

| Key | Type / Values | Default |
| --- | --- | --- |
| `version` | `1` | `1` |
| `engines` | Array of `codex`, `gemini`, `claude` | `["codex", "gemini", "claude"]` |
| `defaults.helper` | `codex`, `gemini`, or `claude` | `"claude"` |
| `defaults.reviewer` | `codex`, `gemini`, or `claude` | `"codex"` |
| `newChatsMode` | `"opt-in"` or `"all-chats"` | `"opt-in"` |
| `fallback` | Non-empty ordered list of engines | `["codex", "claude"]` |
| `switchOn.mode` | `"percent-or-error"` or `"error-only"` | `"percent-or-error"` |
| `switchOn.maxWindowPct` | Number `0..100` | `90` |
| `switchOn.maxWeekPct` | Number `0..100` | `80` |
| `switchOn.stopMidRun` | Boolean | `true` |
| `switchOn.ceilingValidMinutes` | Positive number | `30` |
| `codex.model` | Model string | `"<latest>"` |
| `codex.effort` | `"low"`, `"medium"`, or `"high"` | `"medium"` |
| `codex.maxConcurrent` | Integer `>= 1` | `2` |
| `codex.sharedAccount` | Boolean | `false` |
| `codex.sharePct` | Number `1..100` | `100` |
| `codex.accounts` | Ordered array of `{ "name": "<short-id>", "home": "<absolute path>" }`. Names must be unique and match `^[a-z0-9-]{1,32}$`. Homes must be distinct. User config only. | Omitted or `[]` uses the current CLI environment |
| `gemini.cli` | `"gemini"` or `"agy"` | `"gemini"` |
| `gemini.model` | Model string | `"<latest>"` |
| `gemini.effort` | Optional `low`, `medium` or `high`, for `agy` | CLI default |
| `gemini.maxConcurrent` | Integer `>= 1` | `1` |
| `gemini.sharedAccount` | Boolean | `false` |
| `gemini.sharePct` | Number `1..100` | `100` |
| `review.order` | Non-empty ordered list of engines | `["codex", "gemini", "claude"]` |
| `review.maxConcurrent` | Integer `>= 1` | `3` |
| `review.maxFixFiles` | Non-negative integer | `5` |
| `review.maxFixLines` | Non-negative integer counting added plus removed lines | `80` |
| `review.timeoutMinutes` | Positive number up to 35,791 | `60` |
| `review.<engine>.maxConcurrent` | Optional integer `>= 1` | `review.maxConcurrent` |
| `review.auditLog` | JSONL path | `~/.engine-switch/review-history.jsonl` |
| `review.claude.model` | Model string | `"sonnet"` |
| `review.claude.effort` | `"low"`, `"medium"`, or `"high"` | `"medium"` |
| `guard.allowAgents` | Array of lowercase agent names | `[]` |
| `guard.toolExceptions` | Array of Claude-only connector names (found by setup) | `[]` |
| `guard.auditLog` | Path to JSONL audit log | `"~/.engine-switch/claude-exceptions.jsonl"` |

With accounts configured, use `~/.engine-switch/quota-codex-<name>.json` for each account's quota readings. The file uses the same format and freshness rules as `quota-codex.json`. Recent markers in `~/.engine-switch/ceilings/codex-<name>.json` and over-threshold readings (in `percent-or-error` mode) skip that account. A quota failure marks the current account and moves to the next eligible one. The engine-level marker is written only when all configured accounts are at ceiling.

Skill format reference: [Agent Skills](https://agentskills.io).
