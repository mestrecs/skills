'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const wt = require('../worktree.cjs');

test('slugify', () => {
  assert.strictEqual(wt.slugify('Fix: Login  defect #12!'), 'fix-login-defect-12');
  assert.strictEqual(wt.slugify('../../etc'), 'etc');
  assert.strictEqual(wt.slugify('***'), '');
  assert.ok(wt.slugify('x'.repeat(200)).length <= 50);
});

test('parseWorktreeList', () => {
  const out = 'worktree /a\nHEAD abc\nbranch refs/heads/main\n\nworktree /b\nHEAD def\nbranch refs/heads/pr/x\n\nworktree /c\nHEAD 123\ndetached\n';
  const l = wt.parseWorktreeList(out);
  assert.deepStrictEqual(l.map((x) => x.branch), ['main', 'pr/x', null]);
  assert.strictEqual(l[1].path, '/b');
});

test('new: worktree outside the repo, branch pr/<slug>, dependencies linked', () => {
  const w = h.makeWorld();
  const r = h.node(w, 'worktree.cjs', ['new', 'My First Task']);
  assert.strictEqual(r.status, 0, r.stderr);
  const dir = r.stdout.trim();
  assert.strictEqual(path.basename(dir), 'my-first-task');
  assert.ok(!dir.startsWith(w.repo + path.sep), 'worktree must be outside the main checkout');
  assert.strictEqual(h.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'pr/my-first-task');
  assert.ok(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), 'node_modules is a link');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'node_modules', 'dep.txt'), 'utf8'), 'dependency\n');
  assert.notStrictEqual(h.node(w, 'worktree.cjs', ['new', 'My First Task']).status, 0, 'same slug twice is refused');
  assert.notStrictEqual(h.node(w, 'worktree.cjs', ['new', '***']).status, 0, 'empty slug is refused');
});

test('remove: unlinks the dependency WITHOUT following it, the main checkout keeps its files', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'to-remove');
  fs.mkdirSync(path.join(dir, 'pkg'));
  // a second, nested link made by some tool inside the worktree
  fs.symlinkSync(path.join(w.repo, 'node_modules'), path.join(dir, 'pkg', 'nested'), process.platform === 'win32' ? 'junction' : 'dir');
  const list = h.node(w, 'worktree.cjs', ['list']);
  assert.match(list.stdout, /pr\/to-remove/);
  const r = h.node(w, 'worktree.cjs', ['remove', 'to-remove', '--delete-branch']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(dir), 'worktree folder is gone');
  assert.strictEqual(fs.readFileSync(path.join(w.repo, 'node_modules', 'dep.txt'), 'utf8'), 'dependency\n', 'target of the links is untouched');
  assert.notStrictEqual(h.git(w.repo, ['branch', '--list', 'pr/to-remove']).length > 0, true, 'branch deleted');
});

test('own-deps: drops the shared link in a task worktree and leaves the shared folder alone', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'new-deps');
  const r = h.node(w, 'worktree.cjs', ['own-deps'], dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /node_modules: shared link removed/);
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'the worktree has no dependency link left');
  assert.strictEqual(fs.readFileSync(path.join(w.repo, 'node_modules', 'dep.txt'), 'utf8'), 'dependency\n', 'shared folder intact');
  const again = h.node(w, 'worktree.cjs', ['own-deps'], dir);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stderr, /node_modules: absent/);
  assert.notStrictEqual(h.node(w, 'worktree.cjs', ['own-deps']).status, 0, 'refused in the main checkout');
});

test('dependency links are removed shallowest first and never through another link', () => {
  const w = h.makeWorld();
  const shared = path.join(w.repo, 'node_modules');
  fs.mkdirSync(path.join(shared, 'pkg'));
  fs.symlinkSync(path.join(shared, 'pkg'), path.join(shared, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const dir = h.newTask(w, 'nested-deps');
  const wt = require('../worktree.cjs');
  assert.deepStrictEqual(wt.removeDependencyLinks(dir, ['node_modules/alias']), [{ dep: 'node_modules/alias', result: 'inside-a-link' }]);
  assert.ok(fs.lstatSync(path.join(shared, 'alias')).isSymbolicLink(), 'shared link untouched');
  assert.deepStrictEqual(wt.removeDependencyLinks(dir, ['node_modules/alias', 'node_modules']).map((r) => r.result), ['absent', 'removed']);
  assert.ok(fs.lstatSync(path.join(shared, 'alias')).isSymbolicLink(), 'shared link still untouched');
});

test('removeLink never deletes a real folder', () => {
  const d = h.tmpDir('ppr-link-');
  fs.mkdirSync(path.join(d, 'real'));
  fs.writeFileSync(path.join(d, 'real', 'f.txt'), 'x');
  assert.strictEqual(wt.removeLink(path.join(d, 'real')), 'not-a-link');
  assert.ok(fs.existsSync(path.join(d, 'real', 'f.txt')));
  assert.strictEqual(wt.removeLink(path.join(d, 'missing')), 'absent');
});
