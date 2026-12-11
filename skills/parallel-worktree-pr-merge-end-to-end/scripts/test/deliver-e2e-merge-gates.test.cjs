'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { deliver } = require('../deliver.cjs');
const h = require('./_helpers.cjs');

for (const forge of ['github', 'gitlab']) {
  test('e2e ' + forge + ': critical path, reviewer approves: review file travels with the merge', () => {
    const w = h.makeWorld(forge === 'gitlab' ? { forge } : undefined);
    const dir = h.newTask(w, 'crit-ok', { 'secure/key.js': 'x\n' });
    const r = h.deliver(w, dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(h.originFiles(w).includes('secure/key.js'));
    assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'), 'review record merged');
    const rec = h.git(w.origin, ['show', 'main:reviews/REVIEW-PR1.md']).split('\n');
    assert.strictEqual(rec[0], 'VERDICT: APPROVE');
    assert.match(rec[1], /^REVIEWED-HEAD: [0-9a-f]{40}$/);
    assert.strictEqual(h.runs(w), 1, 'a review file does not trigger a second suite run');
  });

  test('e2e ' + forge + ': squash delivery waits for green checks and resumes the open request', () => {
    const isGitLab = forge === 'gitlab';
    const kind = isGitLab ? 'mr' : 'pr';
    const w = h.makeWorld(isGitLab ? { forge } : undefined);
    const dir = h.newTask(w, 'checks');
    const flags = ['--wait-for-checks', '--squash'];
    w.env.FAKE_CHECKS_FAIL = '1';
    const failed = h.deliver(w, dir, flags);
    assert.equal(failed.status, 4, failed.stderr);
    const beforeRetry = h.ghState(w).calls;
    assert.ok(!beforeRetry.includes(kind + ' merge'));
    const head = isGitLab ? h.git(dir, ['rev-parse', 'HEAD']) : null;
    delete w.env.FAKE_CHECKS_FAIL;
    if (!isGitLab) flags.push('--author-email', 'ci@users.noreply.github.com');
    const done = h.deliver(w, dir, flags);
    assert.equal(done.status, 0, done.stderr);
    const { calls, prs } = h.ghState(w);
    if (isGitLab) {
      const merge = calls.indexOf('mr merge');
      // mergePr also fetches the MR to confirm it is open. The CI check must precede that fetch.
      const mergePreflight = calls.lastIndexOf('mr view', merge - 1);
      assert.ok(
        mergePreflight > beforeRetry.length &&
          calls.slice(beforeRetry.length, mergePreflight).includes('PIPELINE ' + head + ' success'),
        'retry checks a green pipeline for the exact head before merging',
      );
      assert.equal(calls[merge + 1], 'MATCH ' + head + ' HAVE ' + head);
    } else {
      const check = calls.lastIndexOf('pr checks');
      assert.ok(check !== -1 && check < calls.indexOf(kind + ' merge'));
    }
    assert.ok(calls.includes('SQUASH'));
    if (!isGitLab) assert.ok(calls.includes('AUTHOR ci@users.noreply.github.com'));
    assert.equal(prs.length, 1);
    assert.ok(calls.includes(kind + ' edit'));
    assert.equal(calls.filter((call) => call === kind + ' merge').length, 1);
  });
}

test('e2e gitlab: a review-only commit must pass its own pipeline before merge', (t) => {
  const w = h.makeWorld({ forge: 'gitlab' });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const dir = h.newTask(w, 'verdict-pipeline', { 'secure/key.js': 'x\n' });
  const base = h.mainSha(w);
  const initial = h.git(dir, ['rev-parse', 'HEAD']);
  w.env.FAKE_CHECKS_FAIL = '1';
  const failed = h.deliver(w, dir);
  assert.equal(failed.status, 4, failed.stderr);
  assert.match(failed.stderr, /GitLab pipeline did not pass/);
  const verdictHead = h.git(dir, ['rev-parse', 'HEAD']);
  assert.notEqual(verdictHead, initial);
  assert.equal(h.mainSha(w), base);
  assert.equal(h.runs(w), 1);
  assert.ok(!h.ghState(w).calls.includes('mr merge'));

  delete w.env.FAKE_CHECKS_FAIL;
  const done = h.deliver(w, dir, ['--wait-for-checks']);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(h.ghState(w).prs.map((mr) => mr.sha), [verdictHead]);
});

test('e2e gitlab: retry without a local suite requires green CI for the same SHA', (t) => {
  const w = h.makeWorld({ forge: 'gitlab', testCommand: null });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const dir = h.newTask(w, 'ci-only');
  const head = h.git(dir, ['rev-parse', 'HEAD']);
  const base = h.mainSha(w);
  w.env.FAKE_CHECKS_FAIL = '1';
  assert.equal(h.deliver(w, dir, ['--wait-for-checks']).status, 4);

  const retry = h.deliver(w, dir);
  assert.equal(retry.status, 4, retry.stderr);
  assert.match(retry.stderr, /GitLab pipeline did not pass/);
  assert.equal(h.mainSha(w), base);
  assert.ok(!h.ghState(w).calls.includes('mr merge'));

  delete w.env.FAKE_CHECKS_FAIL;
  const done = h.deliver(w, dir);
  assert.equal(done.status, 0, done.stderr);
  const { calls, prs } = h.ghState(w);
  assert.ok(calls.slice(0, calls.indexOf('mr merge')).includes('PIPELINE ' + head + ' success'));
  assert.deepEqual(prs.map((mr) => mr.sha), [head]);
  assert.equal(h.runs(w), 0);
});

test('e2e gitlab: a concurrent retry after a lost squash response is refused at once and the first finishes once', async (t) => {
  const url = 'https://health.example.invalid';
  const w = h.makeWorld({ forge: 'gitlab', deploy: { mode: 'command', healthUrl: url,
    command: 'node -e "require(\'fs\').appendFileSync(require(\'path\').join(process.env.PARALLEL_PR_HOME, \'deployed\'), \'ok\')"' } });
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  const dir = h.newTask(w, 'resume-deploy');
  const source = h.git(dir, ['rev-parse', 'HEAD']);
  const marker = path.join(w.home, 'deployed');
  w.env.FAKE_GLAB_DROP_MERGE_RESPONSE = '1';
  const interrupted = h.deliver(w, dir, ['--squash']);
  assert.equal(interrupted.status, 4, interrupted.stderr);
  assert.ok(!fs.existsSync(marker));
  assert.ok(fs.existsSync(dir));
  const landed = h.mainSha(w);
  assert.notEqual(landed, source);
  assert.equal(h.ghState(w).prs[0].mergeSha, landed);

  const originalFetch = globalThis.fetch;
  const env = process.env;
  const healthChecks = [];
  let signalHealth;
  const atHealth = new Promise((resolve) => { signalHealth = resolve; });
  let releaseHealth;
  const healthResponse = new Promise((resolve) => { releaseHealth = () => resolve({ status: 200 }); });
  const preload = path.join(w.tmp, 'retry-steps.cjs');
  fs.writeFileSync(preload, `
const cp = require('node:child_process');
const spawn = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (args[0]?.endsWith('worktree.cjs') && args[1] === 'remove') console.error('retry ran cleanup');
  return spawn(cmd, args, opts);
};
globalThis.fetch = async () => { console.error('retry ran health'); return { status: 200 }; };
`);
  const args = ['--dir', dir, '--body', path.join(w.tmp, 'body.md'), '--squash'];
  process.env = w.env;
  globalThis.fetch = (requested) => {
    healthChecks.push({ requested, hasWorktree: fs.existsSync(dir), deployed: fs.existsSync(marker) });
    signalHealth();
    return healthResponse;
  };
  try {
    const first = deliver(args);
    await Promise.race([atHealth, first.then(() => assert.fail('first retry did not reach health'))]);
    const second = spawn(process.execPath, ['--require', preload, path.join(h.SCRIPTS, 'deliver.cjs'), ...args, '--max-wait', '10'],
      { cwd: w.repo, env: w.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    second.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
      if (/another delivery of .* is running|retry ran health/.test(stderr)) releaseHealth();
    });
    const secondExit = new Promise((resolve, reject) => {
      second.on('error', reject);
      second.on('close', resolve);
    }).finally(releaseHealth);
    const [firstCode, secondCode] = await Promise.all([first, secondExit]);
    assert.equal(firstCode, 0);
    assert.equal(secondCode, 7, stderr);
    assert.match(stderr, /another delivery of .* is running \(pid \d+\); wait for it/);
    assert.doesNotMatch(stderr, /retry ran (health|cleanup)/);
  } finally {
    releaseHealth();
    globalThis.fetch = originalFetch;
    process.env = env;
  }
  assert.deepEqual(healthChecks, [{ requested: url, hasWorktree: true, deployed: true }]);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ok');
  assert.ok(!fs.existsSync(dir));
  const { prs, calls } = h.ghState(w);
  assert.equal(prs.length, 1);
  assert.equal(calls.filter((call) => call === 'mr merge').length, 1);
  assert.deepEqual(calls.slice(-2), ['mr list merged', 'mr view']);
  assert.equal(h.mainSha(w), landed);
});

test('e2e: reviewer fix commit means the suite runs again before merge', () => {
  const w = h.makeWorld();
  w.env.FAKE_ENGINE_FIX = '1';
  const dir = h.newTask(w, 'crit-fix', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('reviewer-fix.txt'), 'the fix was merged');
  assert.strictEqual(h.runs(w), 2, 'tests ran again after the reviewer changed code');
});
