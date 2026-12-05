# GitHub and GitLab delivery

Use `forge: "github"` with `repo: "owner/name"` or `forge: "gitlab"` with the full path, such as `repo: "group/subgroup/name"`, in `.parallel-pr.json`. Setup recommends a forge from `origin`. Without an explicit setting, `github.com` selects GitHub, `gitlab.com` selects GitLab, and a custom host selects GitLab when `glab auth status` succeeds for that host. Other cases fall back to GitHub. Set `forge: "gitlab"` explicitly if a self-managed host has yet to be authenticated.

Sign in with `gh auth login` on GitHub or `glab auth login --hostname <origin-host>` on GitLab. For self-managed GitLab, use the host from the HTTPS or SSH `origin` URL. Configure details such as a separate API host or protocol in `glab` itself. The scripts use the selected host's saved `glab` login. GitLab delivery works with source and target branches in the same project. [GitHub CLI](https://cli.github.com/) · [GitLab CLI](https://gitlab.com/gitlab-org/cli) · [GitLab connection setup](https://docs.gitlab.com/cli/connection/)

The command mapping uses the CLI contract of **`glab` 1.58.0**. `glab --version` checks installation, and `glab auth status --hostname <host>` checks sign-in. API calls use `glab api <endpoint> --hostname <host> --method <GET|POST|PUT>`. Writes add `--header 'Content-Type: application/json' --input -` and pass JSON on stdin. The API gives the scripts structured MR identifiers and pipeline status and lets them confirm the MR is merged before cleanup. [Versioned `glab api` help source](https://gitlab.com/gitlab-org/cli/-/blob/v1.58.0/commands/api/api.go) · [`glab auth status` help](https://docs.gitlab.com/cli/auth/status/) · [`glab auth login` help](https://docs.gitlab.com/cli/auth/login/)

In the table, `MRs` stands for `projects/<URL-encoded full path>/merge_requests`, and `iid` is the project's MR number. [GitLab merge requests API](https://docs.gitlab.com/api/merge_requests/)

| Operation | GitHub (`gh`) | GitLab (`glab api`) |
| --- | --- | --- |
| Find the open request | `pr list --head <branch> --state open` | `GET MRs` with `state=opened`, `scope=all`, `source_branch` and `target_branch` |
| Create | `pr create --head <branch> --base <base> --title … --body-file -` | `POST MRs` with `source_branch`, `target_branch`, `title` and `description` |
| Edit title and description | `pr edit <n> --title … --body-file -` | `PUT MRs/<iid>` with `title` and `description` |
| Read metadata for review | `pr view <n> --json headRefOid,headRefName,title,body` (`baseRefName` for standalone review) | `GET MRs/<iid>` reads `sha`, `source_branch`, `target_branch`, `title` and `description` |
| Merge the tested head | `pr merge <n> --match-head-commit <sha>` with `--merge` or `--squash` | `PUT MRs/<iid>/merge` with `sha` and `squash`. A head mismatch returns HTTP 409. The project controls allowed merge methods. |
| Read merged commit | `pr view <n> --json mergeCommit` | `GET MRs/<iid>` reads `merge_commit_sha`, `squash_commit_sha` or the source SHA for a fast-forward merge |
| Wait for CI | `pr checks <n> --watch --interval 10` | Poll `GET MRs/<iid>` for `head_pipeline.status=success`. Both the MR and pipeline SHA must match the tested source SHA. |
| Confirm merged for cleanup | `pr list --head <branch> --state merged` | `GET MRs` with `state=merged`, `scope=all`, `source_branch` and `target_branch` |
| Follow deployment by commit | `run list --commit <sha>` | `vps-actions` is GitHub-only. GitLab supports `platform`, `vps-ssh`, `command` and `none`. |

`--author-email` is GitHub-only. GitLab `--wait-for-checks` expects a pipeline for the source commit. Delivery also waits for that pipeline when the review verdict changes the source SHA without triggering another local suite run. Merged-results and merge-train pipelines run on generated commits. On GitLab, a retry reuses the open MR on the same branch and base. If GitLab already merged that source SHA, delivery resumes deploy and health checks using the merge commit, then removes the worktree. `cleanup.cjs` can confirm the original source SHA after a squash merge.
