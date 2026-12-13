'use strict';
// A review stays valid when the base is merged in cleanly, but not when the merge resolved a conflict
// by hand in a file of the PR: the PR's own change in that file is then not what was reviewed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { reviewGate } = require('../deliver.cjs');
const h = require('./_helpers.cjs');

// Git commands in these tests must not inherit a GIT_DIR from an outer hook or test run.
for (const k of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/i.test(k)) delete process.env[k];
}

const CFG = { baseBranch: 'main' };

function setup(slug, prFile) {
  const w = h.makeWorld();
  const dir = h.newTask(w, slug, prFile);
  const head = h.git(dir, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reviews', 'REVIEW-PR7.md'), 'VERDICT: APPROVE\nREVIEWED-HEAD: ' + head + '\n\nlooks fine\n');
  h.git(dir, ['add', 'reviews/REVIEW-PR7.md']);
  h.git(dir, ['commit', '-m', 'review record']);
  return { w, dir };
}

function moveBase(w, name, content) {
  fs.writeFileSync(path.join(w.repo, name), content);
  h.git(w.repo, ['add', name]);
  h.git(w.repo, ['commit', '-m', 'base moves ' + name]);
  h.git(w.repo, ['push', 'origin', 'main']);
}

test('review gate: base merged cleanly into a file the PR also changed keeps the review valid', () => {
  const { w, dir } = setup('clean', { 'a.txt': 'one\nfrom the PR\n' });
  assert.strictEqual(reviewGate(dir, CFG, 7).ok, true, 'before any merge');
  moveBase(w, 'a.txt', 'from the base\none\n');
  h.git(dir, ['fetch', 'origin']);
  h.git(dir, ['merge', '--no-edit', 'origin/main']);
  assert.match(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), /from the base[\s\S]*from the PR/);
  const g = reviewGate(dir, CFG, 7);
  assert.strictEqual(g.ok, true, g.reason);
});

test('review gate: a conflict resolved by hand in a PR file asks for a new review', () => {
  const { w, dir } = setup('conflict', { 'a.txt': 'from the PR\n' });
  moveBase(w, 'a.txt', 'from the base\n');
  h.git(dir, ['fetch', 'origin']);
  assert.throws(() => h.git(dir, ['merge', '--no-edit', 'origin/main']), /CONFLICT|merge/);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'from the PR and the base, by hand\n');
  h.git(dir, ['add', 'a.txt']);
  h.git(dir, ['commit', '--no-edit']);
  const g = reviewGate(dir, CFG, 7);
  assert.strictEqual(g.ok, false);
  assert.match(g.reason, /code changed after the review: a\.txt/);
  assert.strictEqual(g.verdict, 'APPROVE');
});

test('review gate: a new code commit after the review asks for a new review', () => {
  const { dir } = setup('newcode', { 'a.txt': 'one\nfrom the PR\n' });
  fs.writeFileSync(path.join(dir, 'b.txt'), 'late change\n');
  h.git(dir, ['add', 'b.txt']);
  h.git(dir, ['commit', '-m', 'late']);
  const g = reviewGate(dir, CFG, 7);
  assert.strictEqual(g.ok, false);
  assert.match(g.reason, /b\.txt/);
});

// A conflict that ANOTHER pull request resolved inside its own branch, before it merged into the base, is not a
// resolution in this PR: only the merges on this branch's own line (first parent) count. Field report 2026-12-13:
// a PR that never touched two files lost its review because another PR had resolved a conflict in them.
test('review gate: a conflict another PR resolved in its own branch keeps this review valid', () => {
  const { w, dir } = setup('other-resolved', { 'a.txt': 'from the PR\n' });
  const write = (name, text) => fs.writeFileSync(path.join(w.repo, name), text);
  write('c.txt', 'base v1\n');
  h.git(w.repo, ['add', 'c.txt']);
  h.git(w.repo, ['commit', '-m', 'add c']);
  h.git(w.repo, ['checkout', '-b', 'other']);
  write('c.txt', 'from the other PR\n');
  h.git(w.repo, ['commit', '-am', 'other changes c']);
  h.git(w.repo, ['checkout', 'main']);
  write('c.txt', 'base v2\n');
  h.git(w.repo, ['commit', '-am', 'base changes c']);
  h.git(w.repo, ['checkout', 'other']);
  assert.throws(() => h.git(w.repo, ['merge', '--no-edit', 'main']), /CONFLICT|merge/);
  write('c.txt', 'other and base, by hand\n');
  h.git(w.repo, ['add', 'c.txt']);
  h.git(w.repo, ['commit', '--no-edit']);
  h.git(w.repo, ['checkout', 'main']);
  h.git(w.repo, ['merge', '--no-ff', '--no-edit', 'other']);
  h.git(w.repo, ['push', 'origin', 'main']);
  h.git(dir, ['fetch', 'origin']);
  h.git(dir, ['merge', '--no-edit', 'origin/main']);
  const g = reviewGate(dir, CFG, 7);
  assert.strictEqual(g.ok, true, g.reason);
});
