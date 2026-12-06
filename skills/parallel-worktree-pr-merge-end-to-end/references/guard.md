# Git guard

The guard checks shell tool calls against `.parallel-pr.json` in the target repository. The main checkout's config applies to linked worktrees. If the main checkout has no config, the guard uses the linked worktree's copy when present.

| Rule | Blocks | What to run |
| --- | --- | --- |
| `basePush` | `git push` to the configured `baseBranch`, including named branches, destination refspecs, forced pushes and mirrors enabled by `--mirror` or `remote.<name>.mirror`. | `node <skill>/scripts/deliver.cjs --dir <worktree> --body <file>` runs the delivery checks. |
| `noVerify` | `--no-verify` or `-n` on `git commit` or `git push`. | Commit with hooks enabled in the task worktree and use `deliver.cjs` to push. |
| `manualPrMerge` | Direct shell calls to `gh pr merge`, `glab mr merge`, `glab mr accept` and `glab api` calls targeting an MR's `/merge` endpoint. | Run `deliver.cjs` so the merge passes the test, review and merge gates. |
| `mainCheckout` | `git commit`, `git merge`, `git rebase`, `git reset --hard`, `git checkout -- .` and forced `git clean` in the main checkout. | `node <skill>/scripts/worktree.cjs new <slug>` creates the isolated checkout. |
| `sharedDependencies` | Package installs (`npm install`/`ci`/`update`/`uninstall`, `pnpm add`/`install`/`remove`, `yarn` and `yarn add`/`remove`/`upgrade`, `bun add`/`install`/`remove`) in a task worktree while a `linkDependencies` folder there is still the shared link, because the install would write into the main checkout's folder used by every worktree. Global installs pass. | `node <skill>/scripts/worktree.cjs own-deps` in the worktree drops the link, then install there. |

The guard checks direct commands separated by `&&`, `||`, semicolons, pipes and newlines. It uses the tool's working directory, directory changes and Git's `-C` options to find the target. It recognizes PowerShell's `Set-Location`, `sl`, `cd`, `pushd` and `Push-Location`, including `-Path` and `-LiteralPath`. `Pop-Location` and `popd` restore the previous directory saved on the stack. In Bash, `pushd` and `popd` use the same stack behavior, and changes inside `(...)` or `$(...)` last until the matching `)`. Quoted messages, comments, heredocs and PowerShell here-strings are treated as data. In Bash, `\"` inside double quotes is a literal quote, and scanning resumes after the heredoc delimiter with its quotes removed.

The first positional push argument selects the remote and takes precedence over `--repo`. For a plain push source, the guard uses the selected remote's first matching push refspec and then Git's upstream fallback where applicable. It reads effective config in one listing with the command's `-c` overrides. [Git's push implementation](https://github.com/git/git/blob/v2.56.0/builtin/push.c#L68-L132)

When a recognized push has a destination the guard cannot resolve confidently, `basePush` blocks it if it could reach the base branch. The other rules allow commands when the guard cannot identify the action or target checkout. If a Git query fails after the repository is found, the hook lets that command proceed silently and still checks the commands after it. The guard is intended to catch accidents in direct commands. A directory change whose output is piped (for example `Pop-Location -PassThru | Out-Null`), shell aliases, scripts, dynamic shell control flow and indirect calls such as the Git and GitHub commands run by `deliver.cjs` are outside that check.

The rule also blocks `git push -n`, where Git uses `-n` as its dry-run option.

`sharedDependencies` checks the folder the install targets: the shell directory, or the folder given with `--prefix`, `--dir`, `-C` or `--cwd`. It looks at the links at the worktree root, so an install in a nested package with its own `node_modules` is also denied while the root link is in place; `own-deps` clears it.

## Install at the project level

From the repository, run `node <skill>/scripts/config.cjs --install-guard` to install for detected CLIs. Pass `--tools claude,codex,gemini` with the desired names to use the list from setup. The installer merges into the main checkout's project files and keeps existing hooks. It stages each settings file in its destination directory, flushes it and renames it into place. This also works when the OS temporary directory is on another volume. Malformed settings stop the installation before any settings are changed. A rerun completes files left pending by an interruption. A process killed before the rename can leave a uniquely named staging file beside the original.

The snippets show the entries the installer adds. Replace `/absolute/path/to/skill` with the skill's absolute path. Run the installer on each machine where the tool should load the guard. If a CLI loads project settings from the current checkout, make the project settings available in the linked worktree too.

### Claude Code · `.claude/settings.json`

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/skill/scripts/hooks/git-guard.cjs\"" }]
      }
    ]
  }
}
```

### Codex CLI · `.codex/hooks.json`

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|shell",
        "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/skill/scripts/hooks/git-guard.cjs\"" }]
      }
    ]
  }
}
```

Open `/hooks` in a trusted project and review and trust the new hook. Codex can let the command run when a hook errors, times out or returns malformed output. Use repository branch protection for an independent enforcement layer.

### Gemini CLI · `.gemini/settings.json`

```json
{
  "hooks": {
    "BeforeTool": [
      {
        "matcher": "run_shell_command",
        "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/skill/scripts/hooks/git-guard.cjs\"" }]
      }
    ]
  }
}
```

## Disable one rule

All four rules default to on, including in existing configurations. To allow direct shell PR merges for this repository, for example, add this field to the existing `.parallel-pr.json`.

```json
{
  "guard": { "rules": { "manualPrMerge": false } }
}
```

Set any other rule from the table to `false` the same way. Omitted keys keep their defaults. The hook silently allows commands in repositories without `.parallel-pr.json`.
