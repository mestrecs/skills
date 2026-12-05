'use strict';

const { createHash } = require('node:crypto');
const common = require('./common.cjs');
const { originRemote, parseRemote, detectForge, glabClient, ghError, gitLabProject, gitLabPr } = require('./forge-host.cjs');

function detect(remote, configured, cwd) {
  const result = detectForge(remote, configured, glabClient('PARALLEL_PR_GLAB', cwd), true);
  if (result.forge === 'gitlab') return { ...result, host: remote?.host || null, repo: remote?.repo || null };
  const version = common.gh(['--version'], { timeout: 15000 });
  const installed = version.status === 0;
  const authed = installed && common.gh(['auth', 'status'], { timeout: 20000 }).status === 0;
  const repo = remote?.host === 'github.com' && remote.repo.split('/').length === 2 ? remote.repo : null;
  return { ...result, repo, gh: { installed, authed,
    ...(!authed && { error: installed ? 'Run gh auth login. See https://cli.github.com' : ghError(version, 'Could not start gh. See https://cli.github.com') }) } };
}

function github(cfg, cwd) {
  const call = common.gh;
  const repo = ['--repo', cfg.repo];
  function checked(args, opts, fallback) {
    const r = call(args, opts);
    if (r.status !== 0) throw new Error(ghError(r, fallback(r)));
    return r;
  }
  function json(args, opts) {
    const r = checked(args, opts, (out) => 'gh ' + args.slice(0, 2).join(' ') + ' failed: ' + common.tail(out.stderr, 10));
    return JSON.parse(r.stdout || 'null');
  }
  return {
    lockKey: cfg.repo.replace('/', '__'),
    findOpenPr(branch) {
      return json(['pr', 'list', ...repo, '--head', branch, '--state', 'open', '--json', 'number,url'])[0];
    },
    createPr(branch, title, body) {
      checked(['pr', 'create', ...repo, '--base', cfg.baseBranch, '--head', branch, '--title', title, '--body-file', '-'],
        { input: body }, (r) => 'gh pr create failed: ' + common.tail(r.stderr, 10));
      return this.findOpenPr(branch);
    },
    editPr(n, title, body) {
      checked(['pr', 'edit', String(n), ...repo, '--title', title, '--body-file', '-'],
        { input: body }, (r) => common.tail(r.stderr, 5));
    },
    viewPr(n) {
      const args = ['pr', 'view', String(n), ...repo, '--json', 'headRefOid,headRefName,title,body'];
      const r = checked(args, undefined, (out) => out.stderr.trim());
      const pr = JSON.parse(r.stdout);
      return { headSha: pr.headRefOid, headBranch: pr.headRefName, title: pr.title, body: pr.body };
    },
    mergePr(n, { headSha, squash, authorEmail }) {
      const args = ['pr', 'merge', String(n), ...repo, squash ? '--squash' : '--merge', '--match-head-commit', headSha];
      if (authorEmail) args.push('--author-email', authorEmail);
      checked(args, { cwd }, (r) => common.tail(r.stderr || r.stdout, 10));
    },
    mergeCommit(n) {
      return json(['pr', 'view', String(n), ...repo, '--json', 'mergeCommit']).mergeCommit?.oid;
    },
    waitChecks(n) {
      const deadline = Date.now() + 60000;
      for (;;) {
        const r = call(['pr', 'checks', String(n), ...repo, '--watch', '--interval', '10'], { cwd, timeout: 30 * 60 * 1000 });
        if (r.status === 0) return;
        if (!/no checks reported/i.test(r.stderr) || Date.now() >= deadline) {
          throw new Error(ghError(r, 'GitHub checks did not pass for PR ' + n + ': ' + common.tail(r.stderr || r.stdout, 15)));
        }
        common.sleepSync(3000);
      }
    },
    listMerged(branch) {
      return json(['pr', 'list', ...repo, '--head', branch, '--state', 'merged', '--json', 'number']);
    },
    pipelineRunsForCommit(sha) {
      return json(['run', 'list', ...repo, '--commit', sha, '--json', 'databaseId,status,conclusion', '--limit', '10']);
    },
  };
}

function gitlab(cfg, cwd) {
  const remote = originRemote(common.git, cwd);
  const { host, endpoint } = gitLabProject(remote, cfg.repo);
  if (remote.repo.toLowerCase() !== cfg.repo.toLowerCase()) throw new Error('GitLab repo must match the origin project');
  const push = common.git(cwd, ['remote', 'get-url', '--push', '--all', 'origin']);
  if (push.status !== 0 || push.stdout.trim().split(/\r?\n/).map(parseRemote).some((r) =>
    r && (r.host !== host || r.repo.toLowerCase() !== cfg.repo.toLowerCase()))) {
    throw new Error('GitLab origin push URLs must match the origin project');
  }
  const glab = glabClient('PARALLEL_PR_GLAB', cwd);
  const api = (suffix, method, body) => glab.api(host, endpoint + suffix, method, body);
  const ownProject = (mr) => Number.isInteger(mr.source_project_id) && mr.source_project_id === mr.target_project_id;
  const brief = (mr) => ({ number: mr.iid, headSha: mr.sha });
  const list = (branch, state) => {
    const query = new URLSearchParams({ scope: 'all', state, source_branch: branch, target_branch: cfg.baseBranch, per_page: '100' });
    const matches = [];
    // Fetch subsequent pages when needed, including when a fork's MR has the same branch name.
    for (let page = 1; ; page++) {
      query.set('page', String(page));
      const rows = api('?' + query);
      matches.push(...rows.filter((mr) => ownProject(mr) && mr.source_branch === branch && mr.target_branch === cfg.baseBranch).map(brief));
      if (rows.length < 100) return matches;
    }
  };
  const view = (n) => {
    const mr = api('/' + n);
    if (!ownProject(mr) || mr.target_branch !== cfg.baseBranch) throw new Error('MR source or target is outside the configured project and base');
    return mr;
  };
  return {
    lockKey: 'gitlab-' + createHash('sha256').update(host + '/' + cfg.repo.toLowerCase()).digest('hex'),
    findOpenPr(branch) { return list(branch, 'opened')[0]; },
    createPr(branch, title, body) {
      try {
        return brief(api('', 'POST', { source_branch: branch, target_branch: cfg.baseBranch, title, description: body }));
      } catch (error) {
        // Another delivery may have created this MR after our lookup.
        if (error.httpStatus === 409 || error.alreadyExists) {
          const existing = this.findOpenPr(branch);
          if (existing) return existing;
        }
        throw error;
      }
    },
    editPr(n, title, body) { api('/' + n, 'PUT', { title, description: body }); },
    viewPr(n) { return gitLabPr(view(n)); },
    mergePr(n, { headSha, squash, authorEmail }) {
      if (authorEmail) throw new Error('--author-email is GitHub-only');
      if (!/^[a-f0-9]{40,64}$/i.test(headSha)) throw new Error('a tested head SHA is required');
      if (view(n).state !== 'opened') throw new Error('the MR is no longer open');
      try {
        const mr = api('/' + n + '/merge', 'PUT', { sha: headSha, squash: Boolean(squash) });
        if (mr.state !== 'merged') throw new Error('GitLab did not confirm the merge');
      } catch (error) {
        if (error.httpStatus === 409) throw new Error('the MR head moved since it was tested');
        throw error;
      }
    },
    mergeCommit(n) {
      const mr = view(n);
      return mr.state === 'merged' ? mr.merge_commit_sha || mr.squash_commit_sha || mr.sha : null;
    },
    waitChecks(n, headSha) {
      const started = Date.now();
      for (;;) {
        const mr = view(n);
        if (mr.sha !== headSha) throw new Error('the MR head moved while waiting for GitLab CI');
        const pipeline = mr.head_pipeline;
        const status = pipeline?.sha === headSha ? pipeline.status : null;
        if (status === 'success') return;
        if (status && !['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'].includes(status)) {
          throw new Error('GitLab pipeline did not pass for MR ' + n + ' (' +
            (['failed', 'canceled', 'skipped', 'manual'].includes(status) ? status : 'unknown status') + ')');
        }
        if (!status && Date.now() - started >= 60000) throw new Error('no GitLab pipeline reported for the tested source SHA of MR ' + n);
        if (Date.now() - started >= 30 * 60 * 1000) throw new Error('GitLab pipeline did not finish in 30 minutes');
        common.sleepSync(status ? 10000 : 3000);
      }
    },
    listMerged(branch) { return list(branch, 'merged'); },
    pipelineRunsForCommit() { throw new Error('deploy.mode vps-actions is GitHub-only'); },
  };
}

function createForge(cfg, cwd) {
  return cfg.forge === 'gitlab' ? gitlab(cfg, cwd) : github(cfg, cwd);
}

module.exports = { createForge, detect };
