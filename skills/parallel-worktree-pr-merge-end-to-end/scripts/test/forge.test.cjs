'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createForge } = require('../forge.cjs');
const { parseRemote, detectForge, gitLabProject, glabClient } = require('../forge-host.cjs');
const common = require('../common.cjs');
const { resolveWorktreeDir, validateConfig, loadConfig, DEFAULTS } = require('../config.cjs');
const h = require('./_helpers.cjs');

test('forge detection parses HTTPS, SCP-style SSH and SSH URLs with subgroups', () => {
  const glab = { status(host) { assert.equal(host, 'code.example.com'); return { authed: true }; } };
  for (const [url, host, repo, forge] of [
    ['https://github.com/owner/repo.git', 'github.com', 'owner/repo', 'github'],
    ['git@github.com:owner/repo.git', 'github.com', 'owner/repo', 'github'],
    ['https://gitlab.com/group/subgroup/repo.git', 'gitlab.com', 'group/subgroup/repo', 'gitlab'],
    ['git@code.example.com:group/subgroup/repo.git', 'code.example.com', 'group/subgroup/repo', 'gitlab'],
    ['ssh://git@code.example.com:2222/group/subgroup/repo.git', 'code.example.com', 'group/subgroup/repo', 'gitlab'],
  ]) {
    const remote = parseRemote(url);
    assert.deepEqual(remote, { host, repo });
    assert.equal(detectForge(remote, undefined, glab).forge, forge);
  }
  const remote = parseRemote('https://code.example.com:8443/group/subgroup/repo.git');
  assert.deepEqual(remote, { host: 'code.example.com:8443', repo: 'group/subgroup/repo' });
  assert.equal(detectForge(remote, undefined, { status: () => ({ authed: false }) }).forge, 'github');
  assert.equal(detectForge(remote, 'gitlab', null).forge, 'gitlab');
  assert.equal(detectForge(parseRemote('git@gitlab.com:group/repo.git'), 'github', null).forge, 'github');
  assert.equal(parseRemote('C:\\local\\repo.git'), null);
  assert.equal(parseRemote('file:///tmp/local.git'), null);
});

test('GitLab config accepts full project namespaces and refuses the GitHub Actions deploy mode', () => {
  const cfg = { ...DEFAULTS, forge: 'gitlab', repo: 'group/subgroup/repo' };
  assert.deepEqual(validateConfig(cfg), []);
  assert.match(resolveWorktreeDir(process.cwd(), cfg), /repo-wt$/);
  assert.match(validateConfig({ ...cfg, forge: 'gitea' }).join('\n'), /forge must be/);
  assert.match(validateConfig({ ...cfg, forge: 'github' }).join('\n'), /owner\/name/);
  assert.match(validateConfig({ ...cfg, deploy: { ...cfg.deploy, mode: 'vps-actions' } }).join('\n'), /GitHub-only/);
});

test('GitLab alternate SSH uses gitlab.com for auth and API calls', () => {
  const remote = parseRemote('ssh://git@altssh.gitlab.com:443/group/subgroup/repo.git');
  const glab = { status(host) { assert.equal(host, 'gitlab.com'); return { authed: true }; } };
  assert.equal(detectForge(remote, undefined, glab, true).forge, 'gitlab');
  assert.deepEqual(gitLabProject(remote), { host: 'gitlab.com', endpoint: 'projects/group%2Fsubgroup%2Frepo/merge_requests' });
});

test('glab filters token keys before reading environment values', (t) => {
  const w = h.makeWorld({ forge: 'gitlab' });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  Object.defineProperty(w.env, 'GITLAB_TOKEN', { enumerable: true, get() { assert.fail('token value was read'); } });
  const env = process.env;
  process.env = w.env;
  try { assert.equal(glabClient('PARALLEL_PR_GLAB', w.repo).status('gitlab.example.invalid').authed, true); }
  finally { process.env = env; }
});

test('GitLab reuses a duplicate MR reported as a message list with or without HTTP 409', (t) => {
  const w = h.makeWorld({ forge: 'gitlab' });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const branch = 'pr/duplicate';
  const dir = h.newTask(w, 'duplicate');
  h.git(dir, ['push', 'origin', branch]);
  const env = process.env;
  process.env = w.env;
  try {
    const forge = createForge(loadConfig(dir), dir);
    const request = forge.createPr(branch, 'Title', 'Body');
    assert.deepEqual(forge.createPr(branch, 'Duplicate', 'Body'), request);
    w.env.FAKE_GLAB_NO_CONFLICT_STATUS = '1';
    assert.deepEqual(forge.createPr(branch, 'Duplicate', 'Body'), request);
    const glab = glabClient('PARALLEL_PR_GLAB', dir);
    const { host, endpoint } = gitLabProject(parseRemote('git@gitlab.example.invalid:acme/platform/widgets.git'));
    for (const missing of ['source_branch', 'target_branch']) {
      const query = new URLSearchParams({ scope: 'all', state: 'opened', source_branch: branch, target_branch: 'main' });
      query.delete(missing);
      assert.throws(() => glab.api(host, endpoint + '?' + query), /HTTP 400/);
    }
  } finally { process.env = env; }
  const { prs, calls } = h.ghState(w);
  assert.equal(prs.length, 1);
  assert.deepEqual(calls, ['mr create', 'mr list open', 'mr list open']);
});

test('GitLab waits for the exact pipeline SHA even when an older pipeline passed', (t) => {
  const w = h.makeWorld({ forge: 'gitlab' });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const branch = 'pr/pipeline';
  const dir = h.newTask(w, 'pipeline');
  h.git(dir, ['push', 'origin', branch]);
  w.env.FAKE_PIPELINE_SHA = h.mainSha(w);
  const env = process.env;
  const now = Date.now;
  const sleep = common.sleepSync;
  let elapsed = 0;
  process.env = w.env;
  try {
    const forge = createForge(loadConfig(dir), dir);
    const { number, headSha } = forge.createPr(branch, 'Title', 'Body');
    assert.notEqual(w.env.FAKE_PIPELINE_SHA, headSha);
    Date.now = () => elapsed;
    common.sleepSync = () => { elapsed += 60000; };
    assert.throws(() => forge.waitChecks(number, headSha), /no GitLab pipeline reported for the tested source SHA/);
    delete w.env.FAKE_PIPELINE_SHA;
    assert.doesNotThrow(() => forge.waitChecks(number, headSha));
  } finally {
    Date.now = now;
    common.sleepSync = sleep;
    process.env = env;
  }
});

test('GitLab merge refuses a moved source head and can merge the same MR once with the new SHA', (t) => {
  const w = h.makeWorld({ forge: 'gitlab' });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  for (const key of ['PARALLEL_PR_GLAB', 'FAKE_GH_STATE', 'FAKE_ORIGIN']) {
    const old = process.env[key];
    process.env[key] = w.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const dir = h.newTask(w, 'moved');
  const branch = 'pr/moved';
  h.git(dir, ['push', 'origin', branch]);
  const first = h.git(dir, ['rev-parse', 'HEAD']);
  const base = h.mainSha(w);
  const cfg = loadConfig(dir);
  assert.throws(() => createForge({ ...cfg, repo: 'acme/another/widgets' }, dir), /must match the origin project/);
  h.git(dir, ['config', 'remote.origin.pushurl', 'git@gitlab.example.invalid:acme/another/widgets.git']);
  assert.throws(() => createForge(cfg, dir), /push URLs must match/);
  h.git(dir, ['config', '--unset', 'remote.origin.pushurl']);
  const forge = createForge(cfg, dir);
  const { number } = forge.createPr(branch, 'Title', 'Body');
  h.git(dir, ['commit', '--allow-empty', '-m', 'a newer head']);
  h.git(dir, ['push', 'origin', branch]);
  const next = h.git(dir, ['rev-parse', 'HEAD']);

  assert.throws(() => forge.mergePr(number, { headSha: first, squash: true }), /head moved/);
  assert.equal(h.mainSha(w), base);
  assert.equal(forge.findOpenPr(branch).number, number);
  assert.throws(() => forge.waitChecks(number, first), /head moved/);
  forge.mergePr(number, { headSha: next, squash: true });
  assert.equal(forge.mergeCommit(number), h.mainSha(w));
  assert.notEqual(h.mainSha(w), next, 'the squash commit differs from the source head');
  assert.deepEqual(forge.listMerged(branch), [{ number, headSha: next }]);
  assert.equal(forge.findOpenPr(branch), undefined);
  const cleanup = h.node(w, 'cleanup.cjs', ['--dry-run']);
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.match(cleanup.stdout, /would remove pr\/moved \(merged\)/);
  const retried = h.deliver(w, dir);
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stderr, /MR 1 already merged/);
  assert.ok(!fs.existsSync(dir), 'delivery retry removes the worktree');
  const { prs, calls } = h.ghState(w);
  assert.equal(prs.length, 1);
  assert.equal(calls.filter((call) => call === 'mr merge').length, 2, 'one rejected call, one successful merge');
});
