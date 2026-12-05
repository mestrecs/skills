'use strict';

const { spawnCliSync } = require('./cli-process.cjs');
const { originRemote, detectForge, glabClient, ghError, gitLabProject, gitLabPr } = require('./forge-host.cjs');

function gh(args, opts) {
  return spawnCliSync(process.env.ENGINE_SWITCH_GH || 'gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts });
}

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR)$/i.test(k)));
  return spawnCliSync('git', args, { cwd, env, encoding: 'utf8', timeout: 10000 });
}

function detect(cwd, configured) {
  const remote = originRemote(git, cwd);
  const result = detectForge(remote, configured, glabClient('ENGINE_SWITCH_GLAB', cwd), true);
  if (result.forge === 'gitlab') return { ...result, repo: remote?.repo || null, host: remote?.host || null };
  const version = gh(['--version'], { timeout: 10000 });
  const installed = version.status === 0;
  const authed = installed && gh(['auth', 'status'], { timeout: 10000 }).status === 0;
  return { ...result, repo: remote?.host === 'github.com' ? remote.repo : null,
    gh: { installed, authed, version: installed ? /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/.exec(version.stdout + '\n' + version.stderr)?.[0] || null : null,
      ...(!authed && { error: installed ? 'Run gh auth login. See https://cli.github.com' : ghError(version, 'Could not start gh. See https://cli.github.com') }) } };
}

function createForge(cwd, configured, repo, githubOptions) {
  const remote = originRemote(git, cwd);
  const glab = glabClient('ENGINE_SWITCH_GLAB', cwd);
  const forge = configured || detectForge(remote, undefined, glab).forge;
  if (forge === 'gitlab') {
    const { host, endpoint } = gitLabProject(remote, repo || undefined);
    return { viewPr: (n) => gitLabPr(glab.api(host, endpoint + '/' + n)) };
  }
  return {
    viewPr(n) {
      const args = ['pr', 'view', String(n)];
      if (repo) args.push('--repo', repo);
      args.push('--json', 'headRefOid,headRefName,baseRefName,title,body');
      const r = gh(args, { cwd, ...githubOptions });
      if (r.status !== 0) throw new Error(ghError(r, (r.stderr || r.stdout || '').trim()));
      let pr;
      try { pr = JSON.parse(r.stdout); } catch (_) { throw new Error('invalid JSON from gh pr view'); }
      return { headSha: pr.headRefOid, headBranch: pr.headRefName, baseBranch: pr.baseRefName, title: pr.title, body: pr.body };
    },
  };
}

module.exports = { createForge, detect };
