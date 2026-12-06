'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { fork, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { FAKE_GH, FAKE_GLAB } = require('./forge-fixtures.cjs');

const scripts = path.resolve(__dirname, '..');
const sweep = path.join(scripts, 'sweep.cjs');
const config = path.join(scripts, 'config.cjs');
const old = new Date('2020-01-01T00:00:00Z');
const identity = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() };
const fixtureEnv = {};
for (const key of Object.keys(process.env)) {
  if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR)$/i.test(key)) {
    fixtureEnv[key] = process.env[key];
  }
}

function gitResult(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env: { ...fixtureEnv, ...identity },
  });
  if (result.error) throw result.error;
  return result;
}

function git(cwd, ...args) {
  const result = gitResult(cwd, ...args);
  assert.equal(result.status, 0, args[0] + ' failed in fixture: ' + result.stderr);
  return result.stdout.trim();
}

function world(t, forge = 'github') {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-cleanup-test-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(tmp, 'repo');
  const origin = path.join(tmp, 'origin.git');
  const trees = path.join(tmp, 'trees');
  const state = path.join(tmp, 'forge.json');
  const launcher = path.join(tmp, 'launch.cjs');
  fs.mkdirSync(trees);
  git(tmp, 'init', '--bare', '--initial-branch=main', origin);
  git(tmp, 'init', '--initial-branch=main', repo);
  fs.writeFileSync(path.join(repo, 'tracked'), 'base\n');
  git(repo, 'add', 'tracked');
  git(repo, 'commit', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(origin, 'fetch', '--update-head-ok', repo, 'main:main');
  const url = forge === 'gitlab' ? 'git@gitlab.example.invalid:acme/platform/widgets.git' :
    forge === 'local' ? origin : 'https://github.com/acme/widgets.git';
  git(repo, 'remote', 'add', 'origin', url);
  if (forge !== 'local') git(repo, 'config', 'url.' + origin + '.insteadOf', url);
  fs.writeFileSync(path.join(tmp, 'gh.cjs'), FAKE_GH);
  fs.writeFileSync(path.join(tmp, 'glab.cjs'), FAKE_GLAB);
  fs.writeFileSync(state, JSON.stringify({ prs: [], calls: [] }));
  // Intercept forge executables and inject races just before the real Git call.
  fs.writeFileSync(launcher, `
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const extra = JSON.parse(process.argv[2]);
const actual = cp.spawnSync;
const origin = ${JSON.stringify(origin)};
const setRef = (dir, ref, sha, env) => {
  const result = actual('git', ['update-ref', ref, sha], { cwd: dir, env });
  if (result.status !== 0) throw new Error('Cannot move race fixture branch.');
};
cp.spawnSync = (command, args, options) => {
  if (command === 'gh' || command === 'glab') {
    if (extra.missing) return { status: null, error: { code: 'ENOENT' } };
    if (extra.loggedOut && args[0] === 'auth') return { status: 1 };
    const env = { ...options.env, FAKE_ORIGIN: origin, FAKE_GH_STATE: ${JSON.stringify(state)} };
    return actual(process.execPath, [path.join(__dirname, command + '.cjs'), ...args], { ...options, env });
  }
  if (command === 'git' && extra.moveLocal &&
      ((args.includes('update-ref') && args.includes(extra.moveLocal.ref)) ||
       (args.includes('branch') && args.includes('-d') && args.includes(extra.moveLocal.ref.slice(11))))) {
    setRef(options.cwd, extra.moveLocal.ref, extra.moveLocal.sha, options.env);
  }
  if (command === 'git' && extra.checkout && args.includes('rev-parse') &&
      args.includes('refs/heads/' + extra.checkout.branch + '^{commit}')) {
    const checkout = actual('git', ['switch', extra.checkout.branch], { cwd: extra.checkout.folder, env: options.env });
    if (checkout.status !== 0) throw new Error('Cannot check out the race fixture branch.');
  }
  if (command === 'git' && args.includes('push') && args.includes(':' + extra.moveRemote?.ref)) {
    if (!args.includes('--force-with-lease=' + extra.moveRemote.ref + ':' + extra.moveRemote.old)) {
      throw new Error('Missing the expected remote lease.');
    }
    setRef(origin, extra.moveRemote.ref, extra.moveRemote.sha, options.env);
  }
  if (command === 'git' && args.includes('worktree') && args.includes('lock')) {
    const result = actual(command, args, options);
    if (result.status === 0 && extra.dirtyTree && path.relative(args.at(-1), extra.dirtyTree) === '') {
      fs.writeFileSync(path.join(extra.dirtyTree, 'new-work'), 'keep this');
    }
    if (result.status === 0 && extra.commitTree && path.relative(args.at(-1), extra.commitTree) === '') {
      const commit = actual('git', ['-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'concurrent commit'],
        { cwd: extra.commitTree, env: { ...options.env, ...${JSON.stringify(identity)} } });
      if (commit.status !== 0) throw new Error('Cannot commit in the locked worktree fixture.');
    }
    return result;
  }
  if (command === 'git' && args.includes('fetch') && extra.pause) {
    process.send('locked');
    const timer = new Int32Array(new SharedArrayBuffer(4));
    const until = Date.now() + 6000;
    while (!fs.existsSync(extra.pause) && Date.now() < until) Atomics.wait(timer, 0, 0, 20);
  }
  return actual(command, args, options);
};
process.exitCode = require(${JSON.stringify(sweep)}).main(process.argv.slice(3));
`);
  return { tmp, repo, origin, trees, state, launcher, base };
}

function run(w, args = [], extra = {}, cwd = w.repo) {
  const result = spawnSync(process.execPath, [w.launcher, JSON.stringify(extra), '--json', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env: fixtureEnv,
  });
  if (result.error) throw result.error;
  assert.ok(result.stdout, result.stderr);
  return { status: result.status, ...JSON.parse(result.stdout) };
}

function writeConfig(w, cfg) {
  fs.writeFileSync(path.join(w.repo, '.stale-cleanup.json'), JSON.stringify(cfg));
}

function forgeState(w, ...prs) {
  fs.writeFileSync(w.state, JSON.stringify({ prs, calls: [] }));
}

function wt(w, branch) {
  const folder = path.join(w.trees, branch);
  git(w.repo, 'worktree', 'add', '-b', branch, folder, 'main');
  ageIndex(folder);
  return folder;
}

function ageIndex(dir, when = old) {
  const index = git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  fs.utimesSync(index, when, when);
}

function branchExists(w, branch) {
  return gitResult(w.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch).status === 0;
}

function item(report, kind, name) {
  const resolved = (file) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  const key = kind === 'worktree' || kind === 'orphan' ? resolved : (value) => value;
  const entry = report.items.find((row) => row.kind === kind && key(row.name) === key(name));
  assert.ok(entry, 'Missing ' + kind + ' ' + name + ' in report: ' +
    JSON.stringify(report.items.filter((row) => row.kind === kind)));
  return entry;
}

test('dry run previews, apply removes merged worktree and branch, and retry is harmless', (t) => {
  const w = world(t);
  const folder = wt(w, 'landed');
  git(w.origin, 'update-ref', 'refs/heads/landed', w.base);
  const orphan = path.join(w.trees, 'leftover');
  fs.mkdirSync(orphan);
  const gone = wt(w, 'missing-folder');
  const gitdir = git(gone, 'rev-parse', '--absolute-git-dir');
  fs.utimesSync(path.join(gitdir, 'gitdir'), old, old);
  fs.rmSync(gone, { recursive: true });
  const dry = run(w);
  assert.equal(dry.status, 0);
  assert.equal(item(dry, 'worktree', folder).action, 'wouldRemove');
  assert.equal(item(dry, 'local branch', 'landed').action, 'wouldRemove');
  assert.equal(item(dry, 'remote branch', 'landed').action, 'reportOnly');
  assert.equal(item(dry, 'prune', 'missing-folder').action, 'wouldRemove');
  assert.ok(fs.existsSync(folder) && branchExists(w, 'landed'));
  assert.match(git(w.repo, 'worktree', 'list'), /missing-folder/);
  const apply = run(w, ['--apply']);
  assert.equal(apply.status, 0);
  assert.equal(item(apply, 'worktree', folder).action, 'removed');
  assert.equal(item(apply, 'local branch', 'landed').action, 'removed');
  assert.equal(item(apply, 'prune', 'missing-folder').action, 'removed');
  assert.equal(item(apply, 'orphan', orphan).action, 'reportOnly');
  assert.ok(fs.existsSync(orphan) && !fs.existsSync(folder) && !branchExists(w, 'landed'));
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/landed'), w.base);
  const retry = run(w, ['--apply']);
  assert.equal(retry.status, 0);
  assert.ok(!retry.items.some((row) => row.action === 'removed' && row.name === 'landed'));
});

test('preview preserves every ref and lists live branches, apply prunes only tracking refs', (t) => {
  const w = world(t);
  git(w.repo, 'config', 'fetch.prune', 'true');
  git(w.repo, 'config', 'fetch.pruneTags', 'true');
  git(w.repo, 'config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*');
  git(w.repo, 'tag', 'local-only', w.base);
  git(w.repo, 'update-ref', 'refs/remotes/origin/gone', w.base);
  git(w.repo, 'update-ref', 'refs/remotes/origin/main', w.base);
  const newBase = git(w.origin, 'commit-tree', w.base + '^{tree}', '-p', w.base, '-m', 'remote-only commit');
  git(w.origin, 'update-ref', 'refs/heads/main', newBase);
  git(w.origin, 'update-ref', 'refs/heads/live', newBase);
  git(w.origin, 'tag', 'remote-only', newBase);
  const before = git(w.repo, 'show-ref');
  const preview = run(w);
  assert.equal(preview.status, 0);
  assert.equal(item(preview, 'remote branch', 'live').action, 'reportOnly');
  assert.ok(!preview.items.some((row) => row.kind === 'remote branch' && row.name === 'gone'));
  assert.equal(git(w.repo, 'show-ref'), before);
  assert.equal(run(w, ['--apply']).status, 0);
  assert.notEqual(gitResult(w.repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/gone').status, 0);
  assert.equal(git(w.repo, 'rev-parse', 'refs/remotes/origin/main'), newBase);
  assert.equal(git(w.repo, 'tag', '--list'), 'local-only');
});

test('apply prunes only the refs that origin maps', (t) => {
  const w = world(t);
  git(w.repo, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  git(w.repo, 'update-ref', 'refs/remotes/origin/rescue', w.base);
  assert.equal(run(w, ['--apply']).status, 0);
  assert.equal(gitResult(w.repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/rescue').status, 0);
});

test('apply never prunes local branches mapped by origin and always refreshes the base', (t) => {
  const w = world(t);
  git(w.repo, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/release:refs/remotes/origin/release');
  git(w.origin, 'update-ref', 'refs/heads/release', w.base);
  git(w.repo, 'config', '--add', 'remote.origin.fetch', '+refs/heads/rescue/*:refs/heads/rescue/*');
  const unmerged = git(w.repo, 'commit-tree', w.base + '^{tree}', '-p', w.base, '-m', 'local only work');
  git(w.repo, 'update-ref', 'refs/heads/rescue/local', unmerged);
  const newBase = git(w.origin, 'commit-tree', w.base + '^{tree}', '-p', w.base, '-m', 'base moved');
  git(w.origin, 'update-ref', 'refs/heads/main', newBase);
  assert.equal(run(w, ['--apply']).status, 0);
  assert.equal(git(w.repo, 'rev-parse', 'refs/heads/rescue/local'), unmerged);
  assert.equal(git(w.repo, 'rev-parse', 'refs/remotes/origin/main'), newBase);
});

test('holds dirty, untracked, locked, recent, ahead, rebasing, protected and current worktrees', (t) => {
  const w = world(t);
  const dirty = wt(w, 'dirty');
  fs.appendFileSync(path.join(dirty, 'tracked'), 'local edit\n');
  const untracked = wt(w, 'untracked');
  fs.writeFileSync(path.join(untracked, 'new'), 'untracked');
  git(untracked, 'config', 'status.showUntrackedFiles', 'no');
  const locked = wt(w, 'locked');
  git(w.repo, 'worktree', 'lock', locked);
  const recent = wt(w, 'recent');
  ageIndex(recent, new Date());
  const ahead = wt(w, 'ahead');
  git(ahead, 'commit', '--allow-empty', '-m', 'not merged');
  ageIndex(ahead);
  const rebasing = wt(w, 'rebasing');
  git(rebasing, 'commit', '--allow-empty', '-m', 'rebase fixture');
  assert.notEqual(gitResult(rebasing, 'rebase', '--exec', 'false', '--force-rebase', 'HEAD~1').status, 0);
  const protectedTree = wt(w, 'develop');
  const current = wt(w, 'here');
  const inside = path.join(current, 'nested');
  fs.mkdirSync(inside);
  const result = run(w, ['--apply'], {}, inside);
  assert.equal(result.status, 0);
  for (const [name, reason] of [[dirty, 'has uncommitted changes'], [untracked, 'has uncommitted changes'],
    [locked, 'locked'], [recent, 'recent activity'], [ahead, 'has commits not in the base'],
    [rebasing, 'Git operation in progress'], [protectedTree, 'protected branch'], [current, 'current worktree']]) {
    assert.equal(item(result, 'worktree', name).reason, reason);
    assert.ok(fs.existsSync(name));
  }
  assert.equal(item(result, 'local branch', 'here').reason, 'current branch');
  assert.equal(item(result, 'local branch', 'develop').reason, 'protected branch');
  assert.equal(item(result, 'local branch', 'rebasing').reason, 'checked out');
});

test('a worktree changed before the apply re-check stays on disk', (t) => {
  const w = world(t);
  const folder = wt(w, 'activity');
  const result = run(w, ['--apply'], { dirtyTree: folder });
  assert.equal(item(result, 'worktree', folder).reason, 'has uncommitted changes');
  assert.equal(fs.readFileSync(path.join(folder, 'new-work'), 'utf8'), 'keep this');
  assert.ok(branchExists(w, 'activity'));
  assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
});

test('keeps ignored files but removes a worktree with only an ignored link', (t) => {
  const w = world(t);
  fs.appendFileSync(path.join(w.repo, '.git', 'info', 'exclude'), '\n/.env\n/local-*\n/node_modules\n');
  const ignored = wt(w, 'ignored');
  for (const name of ['.env', 'local-a', 'local-b', 'local-c']) fs.writeFileSync(path.join(ignored, name), 'fixture');
  const linked = wt(w, 'linked');
  const target = path.join(w.tmp, 'dependencies');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'one'), 'fixture');
  fs.symlinkSync(target, path.join(linked, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = run(w, ['--apply']);
  assert.equal(result.status, 0);
  assert.equal(item(result, 'worktree', ignored).reason, 'has ignored files: .env, local-a, local-b');
  assert.ok(fs.existsSync(path.join(ignored, '.env')));
  assert.equal(item(result, 'worktree', linked).action, 'removed');
  assert.ok(fs.existsSync(path.join(target, 'one')));
});

test('removes a worktree whose only ignored content is build output', (t) => {
  const w = world(t);
  fs.appendFileSync(path.join(w.repo, '.git', 'info', 'exclude'), '\nnode_modules/\n/target\n/dist\n/.env\n*.log\n');
  const fill = (folder, ...files) => {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), 'fixture');
    }
  };
  const junk = wt(w, 'junk');
  fill(junk, 'node_modules/pkg/index.js', 'node_modules/pkg/test/cert.pem', 'node_modules/pkg/.env.example',
    'packages/app/node_modules/dep/a.js', 'target/debug/app');
  const secret = wt(w, 'secret');
  fill(secret, 'node_modules/pkg/index.js', '.env');
  const looseFile = wt(w, 'loose');
  fill(looseFile, 'build/run.log');
  const buriedEnv = wt(w, 'buried-env');
  fill(buriedEnv, 'dist/assets/app.js', 'dist/config/.env.local');
  const buriedKey = wt(w, 'buried-key');
  fill(buriedKey, 'target/debug/app', 'target/server.key');
  const packageEnv = wt(w, 'package-env');
  fill(packageEnv, 'node_modules/pkg/.env');
  const envrc = wt(w, 'envrc');
  fill(envrc, 'dist/.envrc');
  // Git lists the nested build folder itself when the package folder is not ignored.
  fs.appendFileSync(path.join(w.repo, '.git', 'info', 'exclude'),
    '\n!/vendored/node_modules/\n/vendored/node_modules/pkg/dist/\n');
  const nested = wt(w, 'nested');
  fill(nested, 'vendored/node_modules/pkg/dist/test.pem');
  const preview = run(w);
  assert.equal(item(preview, 'worktree', junk).action, 'wouldRemove');
  const listed = item(preview, 'worktree', junk).reason.split('with build output ')[1].split(', ').sort();
  assert.deepEqual(listed, ['node_modules/', 'packages/app/node_modules/', 'target/']);
  assert.ok(fs.existsSync(path.join(junk, 'node_modules', 'pkg', 'index.js')));
  const result = run(w, ['--apply']);
  assert.equal(result.status, 0);
  assert.equal(item(result, 'worktree', junk).action, 'removed');
  assert.ok(!fs.existsSync(junk));
  assert.equal(item(result, 'worktree', nested).action, 'removed');
  const kept = [[secret, '.env'], [looseFile, 'build/run.log'], [buriedEnv, 'dist/config/.env.local'],
    [buriedKey, 'target/server.key'], [packageEnv, 'node_modules/pkg/.env'], [envrc, 'dist/.envrc']];
  for (const [folder, file] of kept) {
    assert.equal(item(result, 'worktree', folder).reason, 'has ignored files: ' + file);
    assert.ok(fs.existsSync(path.join(folder, ...file.split('/'))));
  }
});

test('a clean commit made while the worktree is locked prevents removal', (t) => {
  const w = world(t);
  const folder = wt(w, 'committed');
  const result = run(w, ['--apply'], { commitTree: folder });
  assert.equal(result.status, 0);
  assert.equal(item(result, 'worktree', folder).reason, 'worktree or base changed');
  assert.equal(git(folder, 'log', '-1', '--format=%s'), 'concurrent commit');
  assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
});

test('ancestry deletion keeps a tip that moves to another merged commit', (t) => {
  const w = world(t);
  git(w.repo, 'branch', 'moving', w.base);
  git(w.repo, 'branch', '--set-upstream-to=main', 'moving');
  git(w.repo, 'commit', '--allow-empty', '-m', 'another merged commit');
  const moved = git(w.repo, 'rev-parse', 'HEAD');
  git(w.origin, 'fetch', '--update-head-ok', w.repo, 'main:main');
  const result = run(w, ['--apply'], { moveLocal: { ref: 'refs/heads/moving', sha: moved } });
  assert.equal(result.status, 0);
  assert.equal(item(result, 'local branch', 'moving').reason, 'branch tip changed');
  assert.equal(git(w.repo, 'rev-parse', 'moving'), moved);
});

test('squash deletion keeps a branch checked out after the initial eligibility check', (t) => {
  const w = world(t);
  git(w.repo, 'commit', '--allow-empty', '-m', 'squashed change');
  const sha = git(w.repo, 'rev-parse', 'HEAD');
  git(w.repo, 'branch', 'checking', sha);
  git(w.repo, 'reset', '--hard', w.base);
  const folder = path.join(w.trees, 'detached');
  git(w.repo, 'worktree', 'add', '--detach', folder, w.base);
  forgeState(w, { number: 1, state: 'merged', head: 'checking', base: 'main', sha });
  const result = run(w, ['--apply'], { checkout: { branch: 'checking', folder } });
  assert.equal(result.status, 0);
  assert.equal(item(result, 'local branch', 'checking').reason, 'checked out');
  assert.equal(git(folder, 'symbolic-ref', 'HEAD'), 'refs/heads/checking');
  assert.equal(git(folder, 'rev-parse', 'HEAD'), sha);
});

test('GitHub squash proof requires the same project, branch and tip, with atomic deletion', (t) => {
  const w = world(t);
  git(w.repo, 'commit', '--allow-empty', '-m', 'old head');
  const tip = git(w.repo, 'rev-parse', 'HEAD');
  for (const branch of ['exact', 'mismatch', 'moving', 'fork-head']) git(w.repo, 'branch', branch, tip);
  git(w.repo, 'commit', '--allow-empty', '-m', 'next head');
  const moved = git(w.repo, 'rev-parse', 'HEAD');
  git(w.repo, 'reset', '--hard', w.base);
  forgeState(w, ...['exact', 'mismatch', 'moving', 'fork-head'].map((head, index) => ({
    number: index + 1, state: 'merged', head, base: 'main', sha: head === 'mismatch' ? moved : tip,
    ...(head === 'fork-head' && { repo: 'someone/widgets' }),
  })));
  const result = run(w, ['--apply'], { moveLocal: { ref: 'refs/heads/moving', sha: moved } });
  assert.equal(result.status, 0);
  assert.equal(item(result, 'local branch', 'exact').reason, 'merged PR/MR matches tip');
  assert.equal(item(result, 'local branch', 'moving').reason, 'branch tip changed');
  assert.ok(!branchExists(w, 'exact') && branchExists(w, 'mismatch') && branchExists(w, 'fork-head'));
  assert.equal(git(w.repo, 'rev-parse', 'moving'), moved);
});

test('fetch failure leaves all candidate worktrees and branches in place', (t) => {
  const w = world(t);
  const folder = wt(w, 'landed');
  git(w.repo, 'remote', 'set-url', 'origin', path.join(w.tmp, 'missing.git'));
  const result = run(w, ['--apply']);
  assert.equal(result.status, 4);
  assert.equal(result.totals.removed, 0);
  assert.ok(fs.existsSync(folder) && branchExists(w, 'landed'));
});

test('concurrent sweep from a linked worktree reports busy', async (t) => {
  const w = world(t, 'local');
  const folder = wt(w, 'other');
  const pause = path.join(w.tmp, 'proceed');
  const child = fork(w.launcher, [JSON.stringify({ pause }), '--json'], { cwd: w.repo, silent: true, env: fixtureEnv });
  const closed = once(child, 'exit');
  try {
    const locked = new Promise((resolve) => child.once('message', (message) => resolve(message)));
    const message = await Promise.race([locked, closed.then(() => 'exited before locking')]);
    assert.equal(message, 'locked');
    const second = run(w, [], {}, folder);
    assert.equal(second.status, 3);
    assert.equal(item(second, 'sweep', 'lock').reason, 'busy');
  } finally {
    fs.writeFileSync(pause, '');
    await closed;
  }
  assert.equal(fs.existsSync(path.join(w.repo, '.git', 'stale-cleanup.lock')), false);
});

test('remote deletion needs apply and opt-in, and a lease preserves a moved branch', (t) => {
  const w = world(t);
  writeConfig(w, { remoteBranches: 'delete' });
  git(w.repo, 'commit', '--allow-empty', '-m', 'new remote head');
  const moved = git(w.repo, 'rev-parse', 'HEAD');
  git(w.origin, 'fetch', '--update-head-ok', w.repo, 'main:main');
  git(w.origin, 'update-ref', 'refs/heads/drop', w.base);
  git(w.origin, 'update-ref', 'refs/heads/moving', w.base);
  const dry = run(w, ['--remote']);
  assert.equal(item(dry, 'remote branch', 'drop').action, 'wouldRemove');
  assert.equal(git(w.origin, 'rev-parse', 'drop'), w.base);
  const local = run(w, ['--apply']);
  assert.equal(local.status, 0);
  assert.equal(item(local, 'remote branch', 'drop').action, 'reportOnly');
  assert.equal(git(w.origin, 'rev-parse', 'drop'), w.base);
  const result = run(w, ['--apply', '--remote'], { moveRemote: { ref: 'refs/heads/moving', old: w.base, sha: moved } });
  assert.equal(result.status, 0);
  assert.equal(item(result, 'remote branch', 'drop').action, 'removed');
  assert.equal(item(result, 'remote branch', 'moving').action, 'kept');
  assert.equal(git(w.origin, 'rev-parse', 'moving'), moved);
  assert.notEqual(gitResult(w.origin, 'show-ref', '--verify', '--quiet', 'refs/heads/drop').status, 0);
  assert.equal(item(result, 'remote branch', 'main').reason, 'protected branch');
});

test('GitLab confirms squash merges and reports stale draft conflicts through glab', (t) => {
  const w = world(t, 'gitlab');
  git(w.repo, 'commit', '--allow-empty', '-m', 'squashed change');
  const tip = git(w.repo, 'rev-parse', 'HEAD');
  git(w.repo, 'branch', 'squashed', tip);
  git(w.repo, 'reset', '--hard', w.base);
  forgeState(w, { number: 7, state: 'merged', head: 'squashed', base: 'main', sha: tip },
    { number: 8, state: 'open', head: 'old', base: 'main', sha: tip, updatedAt: old.toISOString(), draft: true, mergeable: false },
    { number: 9, state: 'open', head: 'fresh', base: 'main', sha: tip, updatedAt: new Date().toISOString() });
  const result = run(w, ['--apply']);
  assert.equal(result.status, 0);
  assert.ok(!branchExists(w, 'squashed'));
  assert.equal(item(result, 'MR', '#8').conflicts, true);
  assert.equal(item(result, 'MR', '#8').draft, true);
  assert.ok(!result.items.some((row) => row.kind === 'MR' && row.number === 9));
  const state = JSON.parse(fs.readFileSync(w.state, 'utf8'));
  assert.deepEqual(state.calls, ['mr list merged', 'mr list open']);
  assert.equal(state.prs[1].state, 'open');
});

test('missing or logged-out forge exits 4 after ancestry-only cleanup', (t) => {
  const w = world(t);
  git(w.repo, 'branch', 'ancestry');
  git(w.repo, 'commit', '--allow-empty', '-m', 'squash candidate');
  const sha = git(w.repo, 'rev-parse', 'HEAD');
  git(w.repo, 'branch', 'squash');
  git(w.repo, 'reset', '--hard', w.base);
  forgeState(w, { number: 1, state: 'merged', head: 'squash', sha, base: 'main' });
  for (const reason of ['missing', 'loggedOut']) {
    const result = run(w, ['--apply'], { [reason]: true });
    assert.equal(result.status, 4);
    assert.match(item(result, 'forge', 'github').reason, /cannot confirm squash merges: gh .*https:\/\/cli.github.com/);
    assert.ok(!branchExists(w, 'ancestry') && branchExists(w, 'squash'));
  }
});

test('stale GitHub PR, submodule and deployment drift are report-only', (t) => {
  const w = world(t);
  const origin = path.join(w.tmp, 'sub.git');
  const seed = path.join(w.tmp, 'sub-seed');
  git(w.tmp, 'init', '--bare', '--initial-branch=module-default', origin);
  git(w.tmp, 'init', '--initial-branch=module-default', seed);
  git(seed, 'commit', '--allow-empty', '-m', 'original submodule');
  git(origin, 'fetch', '--update-head-ok', seed, 'module-default:module-default');
  git(w.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'nested module');
  git(w.repo, 'commit', '-am', 'add submodule');
  const child = path.join(w.repo, 'nested module');
  const pinned = git(child, 'rev-parse', 'HEAD');
  const before = git(child, 'rev-parse', 'origin/module-default');
  git(seed, 'commit', '--allow-empty', '-m', 'advance submodule');
  git(origin, 'fetch', '--update-head-ok', seed, 'module-default:module-default');
  git(w.origin, 'fetch', '--update-head-ok', w.repo, 'main:main');
  forgeState(w, { number: 3, state: 'open', base: 'main', updatedAt: old.toISOString(), draft: true, mergeable: false });
  writeConfig(w, { deployCheck: { command: 'echo ' + w.base } });
  const result = run(w, ['--apply']);
  assert.equal(result.status, 0);
  assert.equal(item(result, 'PR', '#3').conflicts, true);
  assert.equal(item(result, 'submodule', 'nested module').commits, 1);
  assert.equal(item(result, 'deploy', 'main').commits, 1);
  assert.equal(git(child, 'rev-parse', 'HEAD'), pinned);
  assert.equal(git(child, 'rev-parse', 'origin/module-default'), before);
  const preview = run(w);
  assert.equal(item(preview, 'deploy', 'main').action, 'reportOnly');
  assert.equal(item(preview, 'deploy', 'main').sha, w.base);
  writeConfig(w, { deployCheck: { command: 'echo fixture-output-that-is-not-a-sha' } });
  const invalid = run(w, ['--days', '100000']);
  assert.equal(item(invalid, 'deploy', 'main').state, 'unknown');
  assert.ok(!JSON.stringify(invalid).includes('fixture-output-that-is-not-a-sha'));
  assert.ok(!invalid.items.some((row) => row.kind === 'PR'));
});

test('recommended config detects origin HEAD, merges settings, and validates errors', (t) => {
  const w = world(t, 'local');
  const runConfig = (...args) => spawnSync(process.execPath, [config, ...args], { cwd: w.repo, encoding: 'utf8', env: fixtureEnv });
  const preview = runConfig('--recommended');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).baseBranch, 'main');
  const settings = path.join(w.repo, '.stale-cleanup.json');
  assert.equal(fs.existsSync(settings), false);
  writeConfig(w, { staleHours: 5, deployCheck: { command: 'echo fixture-command' } });
  const overrides = path.join(w.tmp, 'answers.json');
  fs.writeFileSync(overrides, '{"stalePrDays": 7, "protectedBranches": ["production"]}');
  assert.equal(runConfig('--recommended', '--input', overrides, '--write').status, 0);
  const saved = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(saved.staleHours, 5);
  assert.equal(saved.stalePrDays, 7);
  assert.ok(saved.protectedBranches.includes('production'));
  assert.equal(runConfig('--validate').status, 0);
  assert.ok(!runConfig('--recommended').stdout.includes('fixture-command'));
  fs.writeFileSync(settings + '.lock', '');
  assert.equal(runConfig('--recommended', '--write').status, 2);
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).staleHours, 5);
  assert.equal(run(w, ['--hours', 'nope']).status, 2);
});
