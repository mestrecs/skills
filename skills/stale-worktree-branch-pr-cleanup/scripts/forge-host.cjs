// GENERATED from shared/forge-host.cjs by scripts/sync-shared.cjs - edit shared/forge-host.cjs, then run: node scripts/sync-shared.cjs
'use strict';

const { spawnSync } = require('node:child_process');

const GITLAB_URL = 'https://gitlab.com/gitlab-org/cli';
const GITHUB_URL = 'https://cli.github.com';

function validGitLabRepo(repo) {
  return typeof repo === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(repo) &&
    repo.split('/').every((part) => part !== '.' && part !== '..');
}

// Parse the configured remote without retaining user info (HTTPS credentials or SSH user).
function parseRemote(value) {
  const url = String(value || '').trim();
  let host;
  let repo;
  if (/^(https?|ssh|git):\/\//i.test(url)) {
    const parsed = parseUrl(url);
    if (!parsed || parsed.search || parsed.hash) return null;
    host = parsed.protocol === 'ssh:' ? parsed.hostname : parsed.host;
    repo = parsed.pathname.replace(/^\//, '');
  } else {
    const match = /^(?:[\w.-]+@)?([\w.-]+):([^/\\].*)$/.exec(url);
    if (!match) return null;
    [, host, repo] = match;
  }
  repo = repo.replace(/\/$/, '').replace(/\.git$/, '');
  if (!/^[a-z\d][a-z\d.-]*(?::\d+)?$/i.test(host) || !validGitLabRepo(repo)) return null;
  host = host.toLowerCase();
  return { host: host === 'altssh.gitlab.com' ? 'gitlab.com' : host, repo };
}

function parseUrl(value) {
  try { return new URL(value); } catch (_) { return null; }
}

function originRemote(git, cwd) {
  const effective = git(cwd, ['remote', 'get-url', 'origin']);
  if (effective.status !== 0) return null;
  const remote = parseRemote(effective.stdout);
  if (remote) return remote;
  const configured = git(cwd, ['config', '--get', 'remote.origin.url']);
  return configured.status === 0 ? parseRemote(configured.stdout) : null;
}

function ghError(result, fallback) {
  if (result.status === 127 || result.error?.code === 'ENOENT') return 'gh is missing. Install it from ' + GITHUB_URL;
  if (/auth login|not logged in|authentication required|HTTP 401/i.test(result.stderr || result.stdout)) {
    return 'gh is not logged in. Run gh auth login. See ' + GITHUB_URL;
  }
  return fallback;
}

// Let glab use its saved login for the selected host. Inherited credentials, host
// overrides and HTTP debugging can bypass that selection or expose auth headers.
const GLAB_OVERRIDES = /^(GITLAB_(?:HOST|API_HOST|SSH_HOST|URI|URL|REPO|TOKEN|ACCESS_TOKEN|CI)|GLAB_(?:TOKEN|API_PROTOCOL|DEBUG.*)|GIT_(?:DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR)|API_PROTOCOL|OAUTH_TOKEN|CI_JOB_TOKEN|DEBUG|FORCE_COLOR|CLICOLOR_FORCE)$/i;

function glabClient(stubKey, cwd, runCommand) {
  function run(args, host, input) {
    if (runCommand) return runCommand(args, host, input);
    const env = Object.create(null);
    for (const key of Object.keys(process.env)) {
      if (!GLAB_OVERRIDES.test(key)) env[key] = process.env[key];
    }
    // glab 1.58 initializes its HTTP client before using api's --hostname.
    if (host) env.GITLAB_HOST = host;
    env.NO_COLOR = '1';
    const stub = process.env[stubKey];
    return spawnSync(stub ? process.execPath : 'glab', stub ? [stub, ...args] : args,
      { cwd, input, env, encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  }

  function loginMessage(host) {
    return 'glab is not logged in for ' + host + '. Run glab auth login --hostname ' + host + '. See ' + GITLAB_URL;
  }

  function authenticated(host) {
    return run(['auth', 'status', '--hostname', host], host).status === 0;
  }

  return {
    status(host) {
      const ver = run(['--version']);
      if (ver.status !== 0) return { installed: false, authed: false, version: null, error: 'glab is missing or could not start. Install it from ' + GITLAB_URL };
      const authed = authenticated(host);
      return { installed: true, authed,
        version: /\b\d+\.\d+\.\d+\b/.exec(ver.stdout || '')?.[0] || null,
        ...(!authed && { error: loginMessage(host) }) };
    },
    api(host, endpoint, method = 'GET', body) {
      const args = ['api', endpoint, '--hostname', host, '--method', method];
      if (body !== undefined) args.push('--header', 'Content-Type: application/json', '--input', '-');
      const r = run(args, host, body === undefined ? undefined : JSON.stringify(body));
      if (r.status !== 0) {
        const output = (r.stderr || '') + '\n' + (r.stdout || '');
        const code = /\b(?:HTTP |glab: )([45]\d\d)\b/i.exec(output)?.[1];
        if (r.error?.code === 'ENOENT') throw new Error('glab is missing. Install it from ' + GITLAB_URL);
        if (/auth login|not logged in|no token (?:found|configured)/i.test(output) ||
          ((code === '401' || /401 Unauthorized/i.test(output)) && !authenticated(host))) throw new Error(loginMessage(host));
        // Server and CLI output can include credentials, request payloads, or URLs.
        const error = new Error('glab API request failed on ' + host + (code ? ' (HTTP ' + code + ')' : ''));
        error.httpStatus = Number(code);
        error.alreadyExists = /\balready exists\b/i.test(output);
        throw error;
      }
      try { return JSON.parse(r.stdout); } catch (_) { throw new Error('invalid JSON from glab API'); }
    },
  };
}

function detectForge(remote, configured, glab, reportStatus = false) {
  const host = remote?.host;
  if (configured === 'gitlab' || (!configured && host === 'gitlab.com')) {
    return { forge: 'gitlab', ...(reportStatus && { glab: glab.status(host || 'gitlab.com') }) };
  }
  if (!configured && host && host !== 'github.com') {
    const status = glab.status(host);
    if (status.authed) return { forge: 'gitlab', ...(reportStatus && { glab: status }) };
  }
  return { forge: 'github' };
}

function gitLabProject(remote, repo = remote?.repo) {
  if (!remote || remote.host === 'github.com') throw new Error('GitLab needs an origin remote pointing at its project');
  if (!validGitLabRepo(repo)) throw new Error('GitLab repo must be a namespace/project path');
  return { host: remote.host, endpoint: 'projects/' + encodeURIComponent(repo) + '/merge_requests' };
}

function gitLabPr(mr) {
  return { headSha: mr.sha, headBranch: mr.source_branch, baseBranch: mr.target_branch,
    title: mr.title, body: mr.description };
}

module.exports = { parseRemote, originRemote, validGitLabRepo, detectForge, glabClient, ghError, gitLabProject, gitLabPr };
