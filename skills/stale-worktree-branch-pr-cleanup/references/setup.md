# First-run setup

Default settings work without a config file. Use this interview when the person wants to save repo-specific settings. Run commands from the repository using the full path to this skill's scripts.

## Choose the setup

Run `node scripts/config.cjs --recommended` for a read-only preview. Show the detected base and forge, protected branches, worktree roots, age limits, remote mode and whether the deploy check is enabled. The preview includes existing settings and fills gaps with detected values and defaults. If base detection fails, use the adjustment path to supply `baseBranch`.

Ask **Use the recommended setup?**

1. **Yes, recommended (Recommended)**
2. **Adjust each setting**

For the recommended setup, run `node scripts/config.cjs --recommended --write`. Then validate using `node scripts/config.cjs --validate` and show the saved path. A preview sweep is the next step.

## Adjust each setting

| Ask | Field and recommended value |
| --- | --- |
| Which branch receives finished work? | `baseBranch` defaults to the branch named by `origin/HEAD`. |
| Which other branches are protected? | `protectedBranches` adds names to `main`, `master`, `develop`, `dev` and the selected base. |
| Where are PRs or MRs hosted? | `forge` is `github` or `gitlab`. Use detection unless the repo needs an override, such as a self-managed GitLab host. |
| Where should the sweep look for orphan folders? | `worktreeRoots` defaults to the parent directories of linked worktrees. Supply absolute or repo-relative paths, or `[]` to skip the scan. |
| How old must a worktree be? | `staleHours` defaults to `2`. |
| How long since the last PR or MR update? | `stalePrDays` defaults to `14`. |
| Has the person authorized deleting merged remote branches? | `remoteBranches` defaults to `report`. Save `delete` to record authorization and skip repeating this question in setup. Every deletion run still requires `--apply --remote`. |
| Is there a read-only way to get the deployed commit? | `deployCheck` is optional and runs in preview and apply. Its command must be read-only and print exactly one full commit SHA to stdout. Use the existing login and keep credentials out of the command and config. |

Put overrides in an OS temporary JSON file. Preview with `node scripts/config.cjs --recommended --input <file.json>`. Save with the same command plus `--write`, then validate. The writer locks, merges and atomically replaces `.stale-cleanup.json` at the repo root. To disable a previously saved deploy check, remove its `deployCheck` field from the saved config.

The forge login is optional. To enable squash-merge checks and stale PR/MR reporting, use `gh auth login` or `glab auth login --hostname <origin-host>`. Let the CLI handle credentials. [GitHub CLI](https://cli.github.com/) · [GitLab CLI](https://gitlab.com/gitlab-org/cli)
