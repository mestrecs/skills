'use strict';
// Worktrees that delivery finds half-filled (field report, 2026-12-09): one made with a plain
// "git worktree add" (empty submodule, no dependency link), and one whose submodule pointer the base
// moved, so the submodule checkout stayed behind and the suite saw it as an uncommitted change.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

// The suite fails when the submodule or the dependency folder is missing, or when the tree is not clean.
const CHECK = [
  "const fs=require('fs');const cp=require('child_process');",
  "if(!fs.existsSync('lib/inside.txt')){console.log('lib is empty');process.exit(1);}",
  "if(!fs.existsSync('node_modules/dep.txt')){console.log('node_modules is missing');process.exit(1);}",
  "const st=cp.execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim();",
  "if(st){console.log('not committed: '+st);process.exit(1);}",
].join('\n') + '\n';

function worldWithSubmodule() {
  const w = h.makeWorld();
  const lib = path.join(w.tmp, 'lib.git');
  const libWork = path.join(w.tmp, 'lib-work');
  h.git(w.tmp, ['init', '--bare', '-b', 'main', lib]);
  h.git(w.tmp, ['-c', 'init.defaultBranch=main', 'clone', lib, libWork]);
  fs.writeFileSync(path.join(libWork, 'inside.txt'), 'v1\n');
  h.git(libWork, ['add', 'inside.txt']);
  h.git(libWork, ['commit', '-m', 'lib v1']);
  h.git(libWork, ['push', 'origin', 'main']);
  h.git(w.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'lib']);
  fs.writeFileSync(path.join(w.repo, 'check.cjs'), CHECK);
  h.git(w.repo, ['add', 'check.cjs']);
  h.git(w.repo, ['commit', '-m', 'add submodule and a suite that reads it']);
  h.git(w.repo, ['push', 'origin', 'main']);
  w.env.GIT_CONFIG_COUNT = '1';
  w.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
  w.env.GIT_CONFIG_VALUE_0 = 'always';
  return Object.assign(w, { lib, libWork });
}

// Another clone lands a newer submodule commit and moves the pointer on the base.
function baseMovesPointer(w) {
  fs.writeFileSync(path.join(w.libWork, 'inside.txt'), 'v2\n');
  h.git(w.libWork, ['commit', '-am', 'lib v2']);
  h.git(w.libWork, ['push', 'origin', 'main']);
  const other = path.join(w.tmp, 'other');
  h.git(w.tmp, ['clone', w.origin, other]);
  h.git(other, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);
  h.git(path.join(other, 'lib'), ['pull', '-q', 'origin', 'main']);
  h.git(other, ['add', 'lib']);
  h.git(other, ['commit', '-m', 'point lib to v2']);
  h.git(other, ['push', 'origin', 'HEAD:main']);
}

function commitFeature(dir) {
  fs.writeFileSync(path.join(dir, 'feature.txt'), 'hello\n');
  h.git(dir, ['add', 'feature.txt']);
  h.git(dir, ['commit', '-m', 'feature']);
}

const insideOf = (dir) => fs.readFileSync(path.join(dir, 'lib', 'inside.txt'), 'utf8').replace(/\r/g, '');

test('e2e: a worktree made with plain git worktree add gets its submodule and dependency link, and merges', () => {
  const w = worldWithSubmodule();
  const dir = path.join(w.tmp, 'plain-wt');
  h.git(w.repo, ['worktree', 'add', '-b', 'pr/plain', dir, 'origin/main']);
  commitFeature(dir);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /linked node_modules from the main checkout/);
  assert.match(r.stderr, /submodules checked out at the recorded commit: lib/);
  assert.ok(h.originFiles(w).includes('feature.txt'), 'the change merged');
});

test('e2e: the base moves the submodule pointer -> the checkout follows it, the suite stays green, merge', () => {
  const w = worldWithSubmodule();
  const dir = h.newTask(w, 'pointer-moves');
  assert.strictEqual(insideOf(dir), 'v1\n');
  baseMovesPointer(w);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  // the worktree is gone after the merge: the log and the green suite (clean tree) are the proof
  assert.match(r.stderr, /submodules checked out at the recorded commit: lib/);
});

test('e2e: a run that left the submodule behind does not stop as "uncommitted changes" next time', () => {
  const w = worldWithSubmodule();
  const dir = h.newTask(w, 'left-behind');
  baseMovesPointer(w);
  // what an earlier delivery left: the base merged in, the submodule checkout still on v1
  h.git(dir, ['fetch', 'origin', 'main']);
  h.git(dir, ['merge', '--no-edit', 'origin/main']);
  assert.match(h.git(dir, ['status', '--porcelain']), /lib/);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /uncommitted changes/);
  assert.match(r.stderr, /submodules checked out at the recorded commit: lib/);
});

test('e2e: unpushed work inside the submodule is never moved away', () => {
  const w = worldWithSubmodule();
  const dir = h.newTask(w, 'local-work');
  const sub = path.join(dir, 'lib');
  h.git(sub, ['checkout', '-q', '-b', 'mine']);
  fs.writeFileSync(path.join(sub, 'inside.txt'), 'mine\n');
  h.git(sub, ['commit', '-am', 'local only']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /lib is not at the recorded commit and has local work: left as it is/);
  assert.match(r.stderr, /uncommitted changes/);
  assert.strictEqual(insideOf(dir), 'mine\n', 'the local commit stays checked out');
});
