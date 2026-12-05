'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

test('e2e: red tests stop everything (exit 6), nothing merged', () => {
  const w = h.makeWorld();
  const before = h.mainSha(w);
  const dir = h.newTask(w, 'red', { FAIL: 'x\n', 'feature.txt': 'y\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 6, r.stderr);
  assert.strictEqual(h.mainSha(w), before);
  assert.strictEqual(h.ghState(w).prs.length, 0, 'no PR for red code');
});

test('e2e: the whole suite runs in one slot and reports all failing commands and cases', () => {
  const w = h.makeWorld({ testCommand: [
    'node -e "console.log(\'not ok 1 - first case\'); process.exit(1)"',
    'node -e "console.log(\'FAIL second case\'); process.exit(2)"',
    'node -e "console.log(\'third command ran\')"',
  ] });
  const dir = h.newTask(w, 'batch-red');
  const r = h.deliver(w, dir);
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /Test command 1 \(exit 1\)[\s\S]+Test command 2 \(exit 2\)/);
  assert.match(r.stderr, /not ok 1 - first case/);
  assert.match(r.stderr, /FAIL second case/);
  assert.equal(h.runs(w), 1);
  const logs = path.join(w.home, 'suite-logs');
  const [log] = fs.readdirSync(logs);
  assert.match(fs.readFileSync(path.join(logs, log), 'utf8'), /third command ran/);
  assert.equal(h.ghState(w).prs.length, 0);
});

test('e2e: conflict with base (exit 5)', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'conf', { 'a.txt': 'mine\n' });
  // someone else changes the same line on base
  const other = path.join(w.tmp, 'other');
  h.git(w.tmp, ['clone', w.origin, other]);
  fs.writeFileSync(path.join(other, 'a.txt'), 'theirs\n');
  h.git(other, ['commit', '-am', 'other change']);
  h.git(other, ['push', 'origin', 'HEAD:main']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.strictEqual(h.git(dir, ['status', '--porcelain']).replace(/\?\? node_modules/, '').trim(), '', 'merge aborted, worktree left clean');
});

test('e2e: uncommitted work is refused (exit 2)', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'dirty');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  assert.strictEqual(h.deliver(w, dir).status, 2);
});
