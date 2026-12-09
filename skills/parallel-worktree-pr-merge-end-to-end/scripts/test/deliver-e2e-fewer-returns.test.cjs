'use strict';
// Deliveries that came back to the chat for no defect of the change (field report, 2026-12-09):
// the base moved while the suite ran, the push refusal hid the hook's reason, and a new worktree
// started with empty submodules.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

test('e2e: the base moves while the merge-step suite runs -> sync and test again, then merge (no gate refusal)', () => {
  const w = h.makeWorld();
  // another clone that lands commits on the base, as busy repositories do
  const other = path.join(w.tmp, 'other');
  h.git(w.tmp, ['clone', w.origin, other]);
  const counter = path.join(w.tmp, 'runs.txt');
  const moveOn = Number(process.env.FEWER_RETURNS_MOVE_ON || 0);
  // The suite: counts its runs; on the chosen runs another clone lands a commit on main and this
  // worktree fetches it (as suites that read the base do), so the local origin/main moves mid-delivery.
  const check = [
    "const fs=require('fs');const cp=require('child_process');",
    'const f=' + JSON.stringify(counter) + ';',
    "const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1;fs.writeFileSync(f,String(n));",
    'const moves=' + JSON.stringify(moveOn ? [moveOn] : [1, 2]) + ';',
    'if(moves.includes(n)){',
    '  const o=' + JSON.stringify(other) + ';',
    "  fs.writeFileSync(require('path').join(o,'base-'+n+'.txt'),'x\\n');",
    "  cp.execFileSync('git',['add','.'],{cwd:o});cp.execFileSync('git',['commit','-m','base moves '+n],{cwd:o});",
    "  cp.execFileSync('git',['push','origin','HEAD:main'],{cwd:o});",
    "  cp.execFileSync('git',['fetch','origin','main']);",
    '}',
    "process.exit(fs.existsSync('FAIL')?1:0);",
  ].join('\n');
  fs.writeFileSync(path.join(w.repo, 'check.cjs'), check + '\n');
  h.git(w.repo, ['add', 'check.cjs']);
  h.git(w.repo, ['commit', '-m', 'suite that sees the base move']);
  h.git(w.repo, ['push', 'origin', 'main']);
  h.git(other, ['pull', '-q', 'origin', 'main']);

  const dir = h.newTask(w, 'base-moves');
  const r = h.deliver(w, dir);
  assert.doesNotMatch(r.stderr, /does not contain the latest base/, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  const files = h.originFiles(w);
  assert.ok(files.includes('feature.txt'), 'the change merged');
});

test('e2e: a push refused by a pre-push hook shows the hook reason (stdout), not only "failed to push"', () => {
  const w = h.makeWorld();
  const hooks = path.join(w.tmp, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho "BLOCKED: portuguese text without accents in screen.jsx"\nexit 1\n', { mode: 0o755 });
  h.git(w.repo, ['config', 'core.hooksPath', hooks]);
  const dir = h.newTask(w, 'hook-refuses');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 4, r.stderr);
  assert.match(r.stderr, /BLOCKED: portuguese text without accents/);
});

test('worktree new: initializes submodules, so hooks and tests that read them work', () => {
  const w = h.makeWorld();
  const lib = path.join(w.tmp, 'lib.git');
  const libWork = path.join(w.tmp, 'lib-work');
  h.git(w.tmp, ['init', '--bare', '-b', 'main', lib]);
  h.git(w.tmp, ['-c', 'init.defaultBranch=main', 'clone', lib, libWork]);
  fs.writeFileSync(path.join(libWork, 'inside.txt'), 'from the submodule\n');
  h.git(libWork, ['add', 'inside.txt']);
  h.git(libWork, ['commit', '-m', 'lib']);
  h.git(libWork, ['push', 'origin', 'main']);
  h.git(w.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'lib']);
  h.git(w.repo, ['commit', '-m', 'add submodule']);
  h.git(w.repo, ['push', 'origin', 'main']);
  w.env.GIT_CONFIG_COUNT = '1';
  w.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
  w.env.GIT_CONFIG_VALUE_0 = 'always';

  const r = h.node(w, 'worktree.cjs', ['new', 'with-submodule']);
  assert.strictEqual(r.status, 0, r.stderr);
  const dir = r.stdout.trim();
  assert.strictEqual(fs.readFileSync(path.join(dir, 'lib', 'inside.txt'), 'utf8').replace(/\r/g, ''), 'from the submodule\n');

  const rm = h.node(w, 'worktree.cjs', ['remove', 'with-submodule', '--delete-branch']);
  assert.strictEqual(rm.status, 0, rm.stderr);
  assert.ok(!fs.existsSync(dir), 'a worktree with an initialized submodule is removed too');
});

test('e2e: mergeGate refuses -> no merge, exit 4 with the command output; passing gate sees the delivery env', () => {
  const refuse = h.makeWorld({ mergeGate: 'node -e "console.log(\'BODY: missing owner request line\');process.exit(3)"' });
  const d1 = h.newTask(refuse, 'gate-refuses');
  const r1 = h.deliver(refuse, d1);
  assert.strictEqual(r1.status, 4, r1.stderr);
  assert.match(r1.stderr, /merge gate refused/);
  assert.match(r1.stderr, /BODY: missing owner request line/);
  assert.ok(!h.originFiles(refuse).includes('feature.txt'), 'nothing merged');

  const seen = path.join(tmpOut(), 'gate-env.json');
  const pass = h.makeWorld({ mergeGate: 'node -e "require(\'fs\').writeFileSync(' + JSON.stringify(JSON.stringify(seen)).slice(1, -1) + ', JSON.stringify({pr:process.env.DELIVER_PR,branch:process.env.DELIVER_BRANCH,base:process.env.DELIVER_BASE,head:process.env.DELIVER_HEAD,repo:process.env.DELIVER_REPO}))"' });
  const d2 = h.newTask(pass, 'gate-passes');
  const r2 = h.deliver(pass, d2);
  assert.strictEqual(r2.status, 0, r2.stderr);
  const env = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.match(env.pr, /^\d+$/);
  assert.strictEqual(env.branch, 'pr/gate-passes');
  assert.strictEqual(env.base, 'main');
  assert.strictEqual(env.repo, 'acme/widgets');
  assert.match(env.head, /^[0-9a-f]{40}$/);
  assert.ok(h.originFiles(pass).includes('feature.txt'), 'merged');
});

test('e2e: deploy command runs from the repo root with the PR number and the merge commit', () => {
  const seen = path.join(tmpOut(), 'deploy-env.json');
  const w = h.makeWorld({ deploy: { mode: 'command', command: 'node -e "require(\'fs\').writeFileSync(' + JSON.stringify(JSON.stringify(seen)).slice(1, -1) + ', JSON.stringify({pr:process.env.DELIVER_PR,sha:process.env.DELIVER_MERGE_SHA,cwd:process.cwd()}))"' } });
  const dir = h.newTask(w, 'deploy-env');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.match(env.pr, /^\d+$/);
  assert.match(env.sha || '', /^[0-9a-f]{40}$/);
  assert.strictEqual(fs.realpathSync.native(env.cwd), fs.realpathSync.native(w.repo));
});

function tmpOut() { return h.tmpDir('ppr-out-'); }
