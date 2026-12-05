'use strict';

const { run, git, shaPattern } = require('./git.cjs');
const { originRemote, detectForge, glabClient, gitLabProject } = require('./forge-host.cjs');

const links = { gh: 'https://cli.github.com/', glab: 'https://gitlab.com/gitlab-org/cli' };

function forgeContext(root, configured) {
  const remote = originRemote(git, root);
  const glab = glabClient(null, root, (args, host, input) => run(root, 'glab', args, {
    input, env: host ? { GITLAB_HOST: host } : {},
    ...(args[0] === 'auth' && { stdio: 'ignore' }),
  }));
  const { forge: name } = detectForge(remote, configured, glab);
  const cli = name === 'gitlab' ? 'glab' : 'gh';
  return { name, remote, cli, root, glab };
}

class ForgeError extends Error {}

function diagnostic(cli, reason, host) {
  const login = host ? ' --hostname ' + host : '';
  const detail = reason === 'logged out' ? '. Run ' + cli + ' auth login' + login : '';
  return 'cannot confirm squash merges: ' + cli + ' ' + reason + detail + '. ' + links[cli];
}

function pages(api, endpoint, query) {
  const result = [];
  for (let page = 1; ; page++) {
    const rows = api(endpoint + '?' + new URLSearchParams({ ...query, per_page: '100', page: String(page) }));
    if (!Array.isArray(rows)) throw new Error('Invalid forge response.');
    result.push(...rows);
    if (rows.length < 100) return result;
  }
}

function github({ root, remote }) {
  const { host, repo } = remote;
  if (repo.split('/').length !== 2) throw new ForgeError(diagnostic('gh', 'needs an origin owner/repo', host));
  const quiet = { stdio: 'ignore' };
  if (run(root, 'gh', ['--version'], quiet).status !== 0) throw new ForgeError(diagnostic('gh', 'missing or could not start', host));
  if (run(root, 'gh', ['auth', 'status', '--hostname', host], quiet).status !== 0) {
    throw new ForgeError(diagnostic('gh', 'logged out', host));
  }
  const endpoint = 'repos/' + repo + '/pulls';
  const api = (url) => {
    const r = run(root, 'gh', ['api', url, '--hostname', host]);
    if (r.status !== 0) throw new ForgeError(diagnostic('gh', 'API request failed', host));
    return JSON.parse(r.stdout);
  };
  return {
    merged(base) {
      return pages(api, endpoint, { state: 'closed', base })
        .filter((pr) => pr.merged_at && pr.base?.ref === base &&
          pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase())
        .map((pr) => [pr.head.ref, pr.head.sha]);
    },
    open(cutoff) {
      return pages(api, endpoint, { state: 'open' })
        .filter((pr) => Number.isSafeInteger(pr.number) && Date.parse(pr.updated_at) < cutoff)
        .map((pr) => {
          const detail = api(endpoint + '/' + pr.number);
          return { number: pr.number, updatedAt: pr.updated_at, draft: pr.draft === true,
            conflicts: typeof detail.mergeable === 'boolean' ? !detail.mergeable : null };
        });
    },
  };
}

function gitlab({ remote, glab }) {
  const { host, endpoint } = gitLabProject(remote);
  const status = glab.status(host);
  if (!status.installed) throw new ForgeError(diagnostic('glab', 'missing or could not start', host));
  if (!status.authed) throw new ForgeError(diagnostic('glab', 'logged out', host));
  const api = (url) => glab.api(host, url);
  return {
    merged(base) {
      return pages(api, endpoint, { scope: 'all', state: 'merged', target_branch: base })
        .filter((mr) => mr.state === 'merged' && mr.target_branch === base &&
          Number.isInteger(mr.source_project_id) && mr.source_project_id === mr.target_project_id)
        .map((mr) => [mr.source_branch, mr.sha]);
    },
    open(cutoff) {
      return pages(api, endpoint, { scope: 'all', state: 'opened' })
        .filter((mr) => Number.isSafeInteger(mr.iid) && Date.parse(mr.updated_at) < cutoff)
        .map((mr) => ({ number: mr.iid, updatedAt: mr.updated_at, draft: mr.draft === true || mr.work_in_progress === true,
          conflicts: typeof mr.has_conflicts === 'boolean' ? mr.has_conflicts : null }));
    },
  };
}

function inspectForge(context, base, cutoff) {
  const { remote, name, cli } = context;
  if (!remote) return { skipped: diagnostic(cli, 'has no supported origin project') };
  try {
    const api = name === 'gitlab' ? gitlab(context) : github(context);
    const merged = new Map();
    for (const [branch, sha] of api.merged(base)) {
      if (typeof branch !== 'string' || !shaPattern.test(sha)) continue;
      if (!merged.has(branch)) merged.set(branch, new Set());
      merged.get(branch).add(sha);
    }
    return { merged, open: api.open(cutoff) };
  } catch (error) {
    return { error: error instanceof ForgeError ? error.message : diagnostic(cli, 'API request failed', remote.host) };
  }
}

module.exports = { forgeContext, inspectForge };
